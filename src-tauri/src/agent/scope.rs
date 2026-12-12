use super::{AgentState, RunContext};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{AppHandle, Emitter, Manager};

static GENERATION: AtomicU64 = AtomicU64::new(0);
static SAVE: Mutex<()> = Mutex::new(());
type Profiles = HashMap<String, HashMap<String, WorkspaceProfile>>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceProfile {
    pub token: String,
    pub identity: Option<String>,
    pub isolated: bool,
    pub projects: bool,
    pub skills: bool,
    pub mcp: bool,
    pub computer: bool,
    pub research: bool,
}

impl Default for WorkspaceProfile {
    fn default() -> Self {
        Self::new(false)
    }
}

impl WorkspaceProfile {
    fn new(isolated: bool) -> Self {
        Self {
            token: String::new(),
            identity: None,
            isolated,
            projects: !isolated,
            skills: !isolated,
            mcp: !isolated,
            computer: !isolated,
            research: !isolated,
        }
    }
}

fn digest(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}

fn resolve(
    profiles: &Profiles,
    root: &str,
    key: &str,
    identity: Option<String>,
) -> WorkspaceProfile {
    let mut profile = match profiles.get(root) {
        None => WorkspaceProfile::default(),
        Some(accounts) => accounts
            .get(key)
            .cloned()
            .unwrap_or_else(|| WorkspaceProfile::new(true)),
    };
    profile.identity = identity;
    profile.token = digest(
        format!(
            "{root}:{key}:{}:{}",
            profile.token,
            GENERATION.load(Ordering::SeqCst)
        )
        .as_bytes(),
    );
    profile
}

struct Snapshot {
    path: std::path::PathBuf,
    profiles: Profiles,
    root: String,
    key: String,
    profile: WorkspaceProfile,
}

fn snapshot(app: &AppHandle, expected: Option<&Path>) -> Result<Snapshot, String> {
    let folder = app
        .state::<crate::AppState>()
        .app_config
        .read()
        .expect("app config lock")
        .notes_folder
        .clone()
        .ok_or("Choose a notes folder first")?;
    let active = fs::canonicalize(folder).map_err(|error| error.to_string())?;
    if let Some(expected) = expected {
        if active != fs::canonicalize(expected).map_err(|error| error.to_string())? {
            return Err("The notes folder changed.".into());
        }
    }
    let root = digest(active.as_os_str().as_encoded_bytes());
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("workspace-profiles.json");
    let profiles = match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| format!("Invalid workspace profiles: {error}"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Profiles::new(),
        Err(error) => return Err(error.to_string()),
    };
    let codex = super::codex::account::workspace_identity(app)?;
    let gateway = super::engineroom::auth::workspace_identity(app)?;
    let key =
        digest(&serde_json::to_vec(&(&root, &codex, &gateway)).map_err(|error| error.to_string())?);
    let names = [
        codex.map(|(_, email)| email),
        gateway.map(|(_, email)| email),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    let profile = resolve(
        &profiles,
        &root,
        &key,
        (!names.is_empty()).then(|| names.join(", ")),
    );
    Ok(Snapshot {
        path,
        profiles,
        root,
        key,
        profile,
    })
}

pub(super) fn check_document(root: &Path, path: &Path) -> Result<(), String> {
    let target = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            path.parent().ok_or("Invalid note path")?
        }
        _ => path,
    };
    if !target
        .canonicalize()
        .map_err(|error| error.to_string())?
        .starts_with(root)
    {
        return Err("Note outside workspace.".into());
    }
    Ok(())
}

pub fn partition(app: &AppHandle, root: &Path) -> Result<Option<String>, String> {
    let current = snapshot(app, Some(root))?;
    Ok(current.profile.isolated.then_some(current.key))
}

/// Context browsing happens before a run exists. Bind it to the same profile.
pub(crate) fn current(app: &AppHandle) -> Result<WorkspaceProfile, String> {
    Ok(snapshot(app, None)?.profile)
}

pub(super) fn idea_owner(app: &AppHandle, root: &Path, token: &str) -> Result<(String, WorkspaceProfile), String> {
    let active = snapshot(app, Some(root))?;
    if active.profile.token != token {
        return Err("Workspace or account changed.".into());
    }
    Ok((active.key, active.profile))
}

pub(crate) fn search_scope(app: &AppHandle, root: &Path) -> Result<(bool, Option<String>), String> {
    let current = snapshot(app, Some(root))?;
    let projects = current.profile.projects;
    // Cache partitions must survive restarts and repeated folder switches.
    let partition = current.profile.isolated.then(|| format!("{}-{projects}", current.key));
    Ok((projects, partition))
}

pub fn check(app: &AppHandle, ctx: &RunContext) -> Result<(), String> {
    if snapshot(app, Some(&ctx.notes_folder))?.profile.token != ctx.scope.token {
        return Err("Workspace or account changed.".into());
    }
    Ok(())
}

pub fn invalidate(app: &AppHandle) {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    // Preview windows share grants and credentials, including accounts with the same email.
    let _ = app.emit("agent:workspace-changed", ());
    if let Some(state) = app.try_state::<AgentState>() {
        let ids = state
            .runs
            .lock()
            .expect("agent runs mutex")
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        for id in ids {
            super::agent_cancel_run(app.clone(), id, app.state());
        }
    }
}

#[tauri::command]
pub fn agent_workspace_profile(app: AppHandle, folder: String) -> Result<WorkspaceProfile, String> {
    Ok(snapshot(&app, Some(Path::new(&folder)))?.profile)
}

#[tauri::command]
pub fn agent_set_workspace_profile(
    app: AppHandle,
    folder: String,
    mut profile: WorkspaceProfile,
) -> Result<WorkspaceProfile, String> {
    let _guard = SAVE.lock().expect("workspace profile lock");
    let mut current = snapshot(&app, Some(Path::new(&folder)))?;
    if profile.token != current.profile.token {
        return Err("Workspace or account changed.".into());
    }
    if !profile.isolated || !current.profile.isolated {
        profile = WorkspaceProfile::new(profile.isolated);
    }
    profile.token = uuid::Uuid::new_v4().to_string();
    profile.identity = None;
    current
        .profiles
        .entry(current.root)
        .or_default()
        .insert(current.key, profile);
    let bytes = serde_json::to_vec(&current.profiles).map_err(|error| error.to_string())?;
    let temp = current
        .path
        .with_extension(uuid::Uuid::new_v4().to_string());
    fs::write(&temp, bytes)
        .and_then(|_| fs::rename(&temp, &current.path))
        .map_err(|error| error.to_string())?;
    invalidate(&app);
    agent_workspace_profile(app, folder)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grants_survive_reload_only_for_the_selected_root_and_identity() {
        let mut saved = WorkspaceProfile::new(true);
        saved.projects = true;
        saved.token = "first".into();
        let profiles = Profiles::from([("alpha".into(), HashMap::from([("owner".into(), saved)]))]);
        let bytes = serde_json::to_vec(&profiles).unwrap();
        let mut restored: Profiles = serde_json::from_slice(&bytes).unwrap();
        let owner = resolve(&restored, "alpha", "owner", None);
        assert!(owner.isolated && owner.projects && !owner.skills);
        let other = resolve(&restored, "alpha", "other", None);
        assert!(
            other.isolated
                && !other.projects
                && !other.skills
                && !other.mcp
                && !other.computer
                && !other.research
        );
        assert_ne!(owner.token, other.token);
        let legacy = resolve(&restored, "beta", "owner", None);
        assert!(
            !legacy.isolated
                && legacy.projects
                && legacy.skills
                && legacy.mcp
                && legacy.computer
                && legacy.research
        );
        assert_ne!(owner.token, legacy.token);
        restored
            .get_mut("alpha")
            .unwrap()
            .get_mut("owner")
            .unwrap()
            .token = "second".into();
        assert_ne!(
            owner.token,
            resolve(&restored, "alpha", "owner", None).token
        );
    }

    #[cfg(unix)]
    #[test]
    fn document_checks_reject_existing_and_future_notes_through_external_links() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(uuid::Uuid::new_v4().to_string());
        let alpha = base.join("alpha");
        let beta = base.join("beta");
        for folder in [&alpha, &beta] {
            fs::create_dir_all(folder).unwrap();
            fs::write(
                folder.join("note.md"),
                folder.as_os_str().as_encoded_bytes(),
            )
            .unwrap();
        }
        symlink(&beta, alpha.join("other")).unwrap();
        symlink(beta.join("future.md"), alpha.join("dangling.md")).unwrap();
        for name in ["note.md", "future.md"] {
            check_document(&alpha, &alpha.join(name)).unwrap();
            assert!(check_document(&alpha, &beta.join(name)).is_err());
            assert!(check_document(&alpha, &alpha.join("other").join(name)).is_err());
        }
        assert!(check_document(&alpha, &alpha.join("dangling.md")).is_err());
        fs::remove_dir_all(base).unwrap();
    }
}
