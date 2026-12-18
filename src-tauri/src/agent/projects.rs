//! Projects: named sets of folders linked from anywhere on this Mac. The
//! folders stay where they are; `projects.json` in app data holds only their
//! paths, so projects apply in every notes folder and are never synced with
//! one. The sidebar browses them, and the agent reads their markdown through
//! `list_projects`, `search_projects`, `read_notes` and `find_in_note`.
//! The sidebar can create a note or add markdown files in a linked folder;
//! nothing else here writes to one.

use super::{tools::ToolOutput, workspace};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};

pub mod repository;

const FILE: &str = "projects.json";
/// Starts every project file ID: `project:<name>/<folder label>/<path>`.
pub const ID_PREFIX: &str = "project:";
const MAX_NAME_CHARS: usize = 60;
const MAX_FILES_PER_FOLDER: usize = 5_000;
const MAX_DEPTH: usize = 12;
const MAX_SEARCHED_BYTES: u64 = 1_000_000;
const SEARCH_RESULT_LIMIT: usize = 8;
/// Matches shown to the writer browsing; more than the agent gets, since they skim.
const BROWSE_RESULT_LIMIT: usize = 20;
const MAX_LISTED_NOTES: usize = 100;
const MAX_OUTLINE_FOLDERS: usize = 80;
const MAX_OUTLINE_DEPTH: usize = 3;
const SNIPPET_CHARS: usize = 160;

static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A folder linked into a project. `label` names it in file IDs and stays
/// fixed for as long as the folder is linked.
#[derive(Clone, Serialize, Deserialize)]
pub struct Folder {
    pub label: String,
    pub path: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub folders: Vec<Folder>,
}

#[derive(Clone, Serialize)]
pub struct FolderView {
    label: String,
    path: String,
    /// The folder was moved, deleted, or is on a disconnected drive.
    missing: bool,
    repository: bool,
}

#[derive(Clone, Serialize)]
pub struct ProjectView {
    id: String,
    name: String,
    folders: Vec<FolderView>,
}

fn views(projects: &[Project]) -> Vec<ProjectView> {
    projects
        .iter()
        .map(|project| ProjectView {
            id: project.id.clone(),
            name: project.name.clone(),
            folders: project
                .folders
                .iter()
                .map(|folder| FolderView {
                    label: folder.label.clone(),
                    path: folder.path.clone(),
                    missing: !Path::new(&folder.path).is_dir(),
                    repository: crate::git::is_git_repo(Path::new(&folder.path)),
                })
                .collect(),
        })
        .collect()
}

fn store_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|error| error.to_string())?.join(FILE))
}

async fn load(path: &Path) -> Result<Vec<Project>, String> {
    match tokio::fs::read(path).await {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| format!("Couldn't read the saved projects: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("Couldn't read the saved projects: {error}")),
    }
}

/// Writes beside the file and renames over it.
async fn save(path: &Path, projects: &[Project]) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("Couldn't save the projects: {error}");
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(failed)?;
    }
    let bytes = serde_json::to_vec_pretty(projects).map_err(|error| error.to_string())?;
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    tokio::fs::write(&temporary, bytes).await.map_err(failed)?;
    tokio::fs::rename(&temporary, path).await.map_err(failed)
}

pub(crate) async fn read(app: &tauri::AppHandle) -> Result<Vec<Project>, String> {
    let path = store_path(app)?;
    let _guard = LOCK.lock().await;
    load(&path).await
}

/// Loads the projects, applies `change`, saves them and tells the sidebar, as
/// one step. A change that fails saves nothing.
async fn update<T>(
    app: &tauri::AppHandle,
    change: impl FnOnce(&mut Vec<Project>) -> Result<T, String>,
) -> Result<T, String> {
    let path = store_path(app)?;
    let (projects, result) = {
        let _guard = LOCK.lock().await;
        let mut projects = load(&path).await?;
        let result = change(&mut projects)?;
        save(&path, &projects).await?;
        (projects, result)
    };
    announce(app, &projects);
    Ok(result)
}

/// Tells the sidebar, and has the next search look at the folders again.
fn announce(app: &tauri::AppHandle, projects: &[Project]) {
    let _ = app.emit("projects:changed", views(projects));
    if let Some(state) = app.try_state::<crate::AppState>() {
        state.semantic.invalidate();
    }
}

/// A trimmed name that fits in a file ID and that no other project has.
fn valid_name(projects: &[Project], name: &str, renaming: Option<&str>) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Give the project a name".into());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("Keep the name under {MAX_NAME_CHARS} characters"));
    }
    if name.chars().any(|c| c == '/' || c == '\\' || c.is_control()) {
        return Err("A project name can't contain slashes".into());
    }
    let taken = projects
        .iter()
        .any(|project| Some(project.id.as_str()) != renaming && project.name.to_lowercase() == name.to_lowercase());
    if taken {
        return Err(format!("There is already a project called {name:?}"));
    }
    Ok(name.to_owned())
}

/// The folder's own name, numbered when the project already has one like it.
fn unique_label(folders: &[Folder], path: &Path) -> String {
    let base = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "folder".to_owned());
    let taken = |label: &str| folders.iter().any(|folder| folder.label.to_lowercase() == label.to_lowercase());
    if !taken(&base) {
        return base;
    }
    (2..)
        .map(|number| format!("{base}-{number}"))
        .find(|label| !taken(label))
        .expect("an unused number exists")
}

fn project_mut<'a>(projects: &'a mut [Project], id: &str) -> Result<&'a mut Project, String> {
    projects
        .iter_mut()
        .find(|project| project.id == id)
        .ok_or_else(|| "This project was removed".to_owned())
}

#[tauri::command]
pub async fn projects_list(app: tauri::AppHandle) -> Result<Vec<ProjectView>, String> {
    Ok(views(&read(&app).await?))
}

#[tauri::command]
pub async fn projects_create(app: tauri::AppHandle, name: String) -> Result<(), String> {
    update(&app, |projects| {
        let name = valid_name(projects, &name, None)?;
        projects.push(Project {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            folders: Vec::new(),
        });
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn projects_rename(app: tauri::AppHandle, id: String, name: String) -> Result<(), String> {
    update(&app, |projects| {
        let name = valid_name(projects, &name, Some(&id))?;
        project_mut(projects, &id)?.name = name;
        Ok(())
    })
    .await
}

/// Forgets the project. Its folders and their files are left as they are.
#[tauri::command]
pub async fn projects_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    update(&app, |projects| {
        projects.retain(|project| project.id != id);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn projects_add_folder(app: tauri::AppHandle, id: String, path: String) -> Result<(), String> {
    let canonical = tokio::fs::canonicalize(&path)
        .await
        .map_err(|_| "This folder can't be found".to_owned())?;
    if !canonical.is_dir() {
        return Err("Choose a folder, not a file".into());
    }
    update(&app, |projects| link_folder(project_mut(projects, &id)?, &canonical)).await
}

fn link_folder(project: &mut Project, canonical: &Path) -> Result<(), String> {
    let path = canonical.to_str().ok_or("This folder's name can't be read.")?.to_owned();
    if project.folders.iter().any(|folder| folder.path == path) {
        return Err("This folder is already in the project".into());
    }
    let label = unique_label(&project.folders, canonical);
    project.folders.push(Folder { label, path });
    Ok(())
}

/// Unlinks the folder. The folder and its files are left as they are.
#[tauri::command]
pub async fn projects_remove_folder(app: tauri::AppHandle, id: String, label: String) -> Result<(), String> {
    update(&app, |projects| {
        let project = project_mut(projects, &id)?;
        project.folders.retain(|folder| folder.label != label);
        Ok(())
    })
    .await
}

#[derive(Serialize)]
pub struct FileView {
    /// Relative file ID. Ordinary .md files omit their extension.
    id: String,
    /// Seconds since the Unix epoch.
    modified: i64,
}

#[derive(Serialize)]
pub struct ContentsView {
    files: Vec<FileView>,
    /// Subfolder paths relative to the linked folder, empty ones included.
    folders: Vec<String>,
}

/// The markdown files and subfolders in one linked folder, for the sidebar's
/// tree and the folder's details.
#[tauri::command]
pub async fn projects_folder_contents(app: tauri::AppHandle, id: String, label: String) -> Result<ContentsView, String> {
    let projects = read(&app).await?;
    let folder = projects
        .iter()
        .find(|project| project.id == id)
        .and_then(|project| project.folders.iter().find(|folder| folder.label == label))
        .cloned()
        .ok_or_else(|| "This folder was removed from the project".to_owned())?;
    let ignored = ignored_dirs(&app);
    blocking(move || {
        let root = root_of(&folder)?;
        // The sidebar builds repository folders from the matching files.
        // Avoid sending thousands of empty source directories to the webview.
        let scanned = scan(&root, &ignored, !crate::git::is_git_repo(&root));
        Ok(ContentsView {
            files: scanned.files.into_iter().map(|file| FileView { id: file.id, modified: file.modified }).collect(),
            folders: scanned.folders,
        })
    })
    .await
}

/// A project file's text, by its `project:` ID, for the writer previewing it.
#[tauri::command]
pub async fn projects_read_file(app: tauri::AppHandle, id: String) -> Result<String, String> {
    if !super::scope::current(&app)?.projects {
        return Err("Linked projects are disabled for this workspace.".into());
    }
    let path = note_path(&app, &id).await?;
    blocking(move || std::fs::read_to_string(&path).map_err(|error| format!("Couldn't read {id}: {error}"))).await
}

/// Opens a project file, by its `project:` ID, in the main editor, where the
/// agent co-edits it under that ID.
#[tauri::command]
pub async fn projects_open_file(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let path = note_path(&app, &id).await?;
    crate::open_resolved_markdown(&app, &path, Some(id)).await
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("Cannot read the project: {error}"))?
}

/// Where the sidebar writes in a linked folder: the canonical directory
/// `folder` (relative, "" for the linked folder itself) names under `root`,
/// which must be canonical. Refuses anything `walk` wouldn't show, so the new
/// file appears in the tree, and anything that leaves the folder.
fn target_dir(root: &Path, folder: &str, ignored: &[String]) -> Result<PathBuf, String> {
    use std::path::Component;
    if folder.contains('\\') {
        return Err("Folder paths can't contain backslashes.".into());
    }
    let mut depth = 0;
    for component in Path::new(folder).components() {
        let Component::Normal(name) = component else {
            return Err("That folder isn't inside the linked folder.".into());
        };
        let name = name.to_str().ok_or("That folder's name can't be read.")?;
        if name.starts_with('.') || crate::EXCLUDED_DIRS.contains(&name) || ignored.iter().any(|dir| dir == name) {
            return Err(format!("The folder {name:?} is hidden from projects, so notes can't be added there."));
        }
        depth += 1;
    }
    if depth >= MAX_DEPTH {
        return Err("That folder is nested too deeply to show in the project.".into());
    }
    let dir = std::fs::canonicalize(root.join(folder))
        .ok()
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| format!("The folder {folder:?} can't be found in the linked folder."))?;
    if dir.starts_with(root) {
        Ok(dir)
    } else {
        Err("That folder is outside the linked folder.".into())
    }
}

/// Creates `<stem>.md` in `dir`, or `<stem>-2.md`, `<stem>-3.md`… if taken,
/// never overwriting a file. `contents` gets the stem actually used.
fn write_unique<B: AsRef<[u8]>>(dir: &Path, stem: &str, contents: impl Fn(&str) -> B) -> Result<PathBuf, String> {
    use std::io::Write;
    let mut name = stem.to_owned();
    let mut counter = 2;
    loop {
        let path = dir.join(format!("{name}.md"));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                if let Err(error) = file.write_all(contents(&name).as_ref()) {
                    drop(file);
                    let _ = std::fs::remove_file(&path);
                    return Err(format!("Couldn't write {name}.md: {error}"));
                }
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                name = format!("{stem}-{counter}");
                counter += 1;
            }
            Err(error) => return Err(format!("Couldn't create {name}.md: {error}")),
        }
    }
}

/// The `project:` address of a linked folder and the folder itself.
async fn addressed_folder(app: &tauri::AppHandle, id: &str, label: &str) -> Result<(String, Folder), String> {
    let projects = read(app).await?;
    projects
        .iter()
        .find(|project| project.id == id)
        .and_then(|project| {
            let folder = project.folders.iter().find(|folder| folder.label == label)?;
            Some((address(project, folder), folder.clone()))
        })
        .ok_or_else(|| "This folder is no longer in the project".to_owned())
}

/// Has the next search look at the folders again.
fn written(app: &tauri::AppHandle) {
    app.state::<crate::AppState>().semantic.invalidate();
}

/// `folder`: path relative to the linked folder, "" for the linked folder itself.
/// Returns the new file's `project:` ID.
#[tauri::command]
pub async fn projects_create_note(
    app: tauri::AppHandle,
    id: String,
    label: String,
    folder: String,
) -> Result<String, String> {
    let (address, linked) = addressed_folder(&app, &id, &label).await?;
    let ignored = ignored_dirs(&app);
    let template = {
        let state = app.state::<crate::AppState>();
        let settings = state.settings.read().expect("settings read lock");
        settings.default_note_name.clone().unwrap_or_else(|| "Untitled".into())
    };
    let stem = crate::sanitize_filename(&crate::expand_note_name_template(&template)).replace("{counter}", "1");
    let rel = blocking(move || {
        let root = root_of(&linked)?;
        let dir = target_dir(&root, &folder, &ignored)?;
        let path = write_unique(&dir, &stem, |name| format!("# {}\n\n", crate::extract_title_from_id(name)))?;
        file_id(&root, &path, &ignored).ok_or_else(|| "The new note isn't visible in the project.".to_owned())
    })
    .await?;
    written(&app);
    Ok(format!("{address}/{rel}"))
}

/// Copies each .md/.markdown source into the folder; returns the new
/// `project:` IDs in input order. Stops at the first failure; files already
/// copied stay.
#[tauri::command]
pub async fn projects_add_files(
    app: tauri::AppHandle,
    id: String,
    label: String,
    folder: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    let (address, linked) = addressed_folder(&app, &id, &label).await?;
    let ignored = ignored_dirs(&app);
    let (copied, result) = blocking(move || {
        let mut rels = Vec::with_capacity(paths.len());
        let result = copy_into(&linked, &folder, &paths, &ignored, &mut rels);
        let copied = !rels.is_empty();
        Ok((copied, result.map(|()| rels.into_iter().map(|rel| format!("{address}/{rel}")).collect())))
    })
    .await?;
    if copied {
        written(&app);
    }
    result
}

/// Copies `paths` into `folder` of the linked folder, adding each new file's
/// ID relative to the linked folder to `rels` as it lands.
fn copy_into(linked: &Folder, folder: &str, paths: &[String], ignored: &[String], rels: &mut Vec<String>) -> Result<(), String> {
    let root = root_of(linked)?;
    let dir = target_dir(&root, folder, ignored)?;
    for source in paths {
        let canonical = crate::validate_preview_path(source, false)?;
        if !canonical.is_file() {
            return Err(format!("{source} is not a file."));
        }
        let bytes = std::fs::read(&canonical).map_err(|error| format!("Couldn't read {source}: {error}"))?;
        let stem = crate::sanitize_filename(canonical.file_stem().and_then(|stem| stem.to_str()).unwrap_or("Untitled"));
        let path = write_unique(&dir, &stem, |_| &bytes[..])?;
        rels.push(file_id(&root, &path, ignored).ok_or("The copied file isn't visible in the project.")?);
    }
    Ok(())
}

fn ignored_dirs(app: &tauri::AppHandle) -> Vec<String> {
    let state = app.state::<crate::AppState>();
    let settings = state.settings.read().expect("settings read lock");
    crate::get_effective_ignored_dirs(&settings)
}

fn root_of(folder: &Folder) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(&folder.path).map_err(|_| {
        format!(
            "The folder {} can't be found. It may have been moved or deleted, or its drive is disconnected.",
            folder.path
        )
    })?;
    if root != Path::new(&folder.path) {
        return Err("The linked folder changed location. Link it again.".into());
    }
    Ok(root)
}

struct Found {
    /// Relative file ID. Ordinary .md files omit their extension.
    id: String,
    path: PathBuf,
    modified: i64,
}

fn file_id(root: &Path, file: &Path, ignored: &[String]) -> Option<String> {
    markdown_id(file.strip_prefix(root).ok()?, ignored)
}

/// The editor, sidebar and Git review share one set of eligible paths. Keep
/// existing extensionless IDs for ordinary .md files. Other extensions and
/// double extensions stay explicit so "guide.markdown" and "guide.markdown.md"
/// are distinct even on case-sensitive filesystems.
pub(crate) fn markdown_id(relative: &Path, ignored: &[String]) -> Option<String> {
    if !crate::is_markdown_extension(relative) || relative.components().count() > MAX_DEPTH {
        return None;
    }
    let path = relative.to_str()?.replace(std::path::MAIN_SEPARATOR, "/");
    if path.contains('\\') || path.chars().any(char::is_control) || relative.is_absolute() {
        return None;
    }
    for part in relative.parent()?.components() {
        let std::path::Component::Normal(dir) = part else { return None };
        let dir = dir.to_str()?;
        if dir.starts_with('.') || crate::EXCLUDED_DIRS.contains(&dir) || ignored.iter().any(|name| dir == name) {
            return None;
        }
    }
    if let Some(stem) = path.strip_suffix(".md") {
        if stem.trim_end() == stem && Path::new(stem).file_name().is_some() && !crate::is_markdown_extension(Path::new(stem)) {
            return Some(stem.to_owned());
        }
    }
    Some(path)
}

/// A linked folder can be a whole code repository, so hidden directories are
/// skipped along with the ones notes folders already ignore.
fn visible(entry: &walkdir::DirEntry, ignored: &[String]) -> bool {
    let hidden = entry.depth() > 0
        && entry.file_type().is_dir()
        && entry.file_name().to_str().is_some_and(|name| name.starts_with('.'));
    !hidden && crate::is_visible_notes_entry(entry, ignored)
}

/// The markdown files under `root`, which must be canonical, ordered by ID.
fn walk(root: &Path, ignored: &[String]) -> Vec<Found> {
    scan(root, ignored, false).files
}

/// What the sidebar shows of a linked folder.
struct Scanned {
    files: Vec<Found>,
    /// Visible subfolders that can hold a note, relative with `/`, sorted;
    /// empty ones included so a first note can go in them.
    folders: Vec<String>,
}

/// One pass over `root`, which must be canonical: its markdown files ordered
/// by ID and, when `with_folders`, the subfolders `target_dir` accepts.
fn scan(root: &Path, ignored: &[String], with_folders: bool) -> Scanned {
    let mut scanned = Scanned { files: Vec::new(), folders: Vec::new() };
    let entries = walkdir::WalkDir::new(root)
        .follow_root_links(false)
        .max_depth(MAX_DEPTH)
        .into_iter()
        .filter_entry(|entry| visible(entry, ignored))
        .flatten();
    for entry in entries {
        if entry.file_type().is_file() {
            if scanned.files.len() == MAX_FILES_PER_FOLDER {
                break;
            }
            let Some(id) = file_id(root, entry.path(), ignored) else { continue };
            let modified = entry.metadata().map(|metadata| workspace::modified_secs(&metadata)).unwrap_or(0);
            scanned.files.push(Found { id, path: entry.into_path(), modified });
        } else if with_folders
            && entry.file_type().is_dir()
            && (1..MAX_DEPTH).contains(&entry.depth())
            && scanned.folders.len() < MAX_FILES_PER_FOLDER
        {
            let parts: Option<Vec<&str>> = entry
                .path()
                .strip_prefix(root)
                .ok()
                .and_then(|rel| rel.components().map(|part| part.as_os_str().to_str()).collect());
            if let Some(parts) = parts {
                scanned.folders.push(parts.join("/"));
            }
        }
    }
    scanned.files.sort_by(|a, b| a.id.cmp(&b.id));
    scanned.folders.sort();
    scanned
}

/// A markdown file in a linked folder, for the semantic index.
pub(crate) struct LinkedFile {
    pub path: PathBuf,
    /// Its `project:` ID.
    pub id: String,
    pub project: String,
    pub folder: String,
}

/// Every markdown file in every reachable linked folder.
pub(crate) fn linked_files(projects: &[Project], ignored: &[String]) -> Vec<LinkedFile> {
    projects
        .iter()
        .flat_map(|project| project.folders.iter().map(move |folder| (project, folder)))
        .filter_map(|(project, folder)| root_of(folder).ok().map(|root| (project, folder, root)))
        .flat_map(|(project, folder, root)| {
            walk(&root, ignored).into_iter().map(move |file| LinkedFile {
                path: file.path,
                id: format!("{}/{}", address(project, folder), file.id),
                project: project.name.clone(),
                folder: folder.label.clone(),
            })
        })
        .collect()
}

/// A project, one of its folders, or something inside that folder.
#[derive(Debug, PartialEq)]
struct Address<'a> {
    project: &'a str,
    label: Option<&'a str>,
    /// Path inside the folder; empty for the folder itself.
    rest: &'a str,
}

/// `None` for an empty address, which means every project.
fn parse(text: &str) -> Option<Address<'_>> {
    let text = text.trim();
    let text = text.strip_prefix(ID_PREFIX).unwrap_or(text).trim_matches('/');
    if text.is_empty() {
        return None;
    }
    let mut parts = text.splitn(3, '/');
    Some(Address {
        project: parts.next()?,
        label: parts.next(),
        rest: parts.next().unwrap_or("").trim_matches('/'),
    })
}

fn address(project: &Project, folder: &Folder) -> String {
    format!("{ID_PREFIX}{}/{}", project.name, folder.label)
}

fn find_project<'a>(projects: &'a [Project], name: &str) -> Result<&'a Project, String> {
    projects
        .iter()
        .find(|project| project.name.to_lowercase() == name.to_lowercase())
        .ok_or_else(|| {
            let names: Vec<String> = projects.iter().map(|project| format!("{:?}", project.name)).collect();
            format!("There is no project called {name:?}. Projects: {}.", names.join(", "))
        })
}

fn find_folder<'a>(project: &'a Project, label: &str) -> Result<&'a Folder, String> {
    project
        .folders
        .iter()
        .find(|folder| folder.label.to_lowercase() == label.to_lowercase())
        .ok_or_else(|| {
            let labels: Vec<&str> = project.folders.iter().map(|folder| folder.label.as_str()).collect();
            format!("The project {:?} has no folder {label:?}. Its folders: {}.", project.name, labels.join(", "))
        })
}

/// Resolves a project file ID to its file, refusing anything outside the
/// linked folder (including through symlinks).
fn resolve(projects: &[Project], id: &str) -> Result<PathBuf, String> {
    let not_a_file = || "This is not a project file ID. Use list_projects or search_projects to find IDs.".to_owned();
    let target = parse(id).ok_or_else(not_a_file)?;
    let label = target.label.filter(|_| !target.rest.is_empty()).ok_or_else(not_a_file)?;
    let folder = find_folder(find_project(projects, target.project)?, label)?;
    let root = root_of(folder)?;
    let path = if crate::is_markdown_extension(Path::new(target.rest)) {
        root.join(target.rest)
    } else {
        crate::abs_path_from_id(&root, target.rest)?
    };
    file_id(&root, &path, &[]).ok_or_else(not_a_file)?;
    let canonical = std::fs::canonicalize(&path)
        .map_err(|_| "No project file has this ID. Use list_projects or search_projects to find IDs.".to_owned())?;
    if !canonical.starts_with(&root) {
        return Err("This file is outside the project's folder".into());
    }
    if canonical != path || !canonical.is_file() {
        return Err("Open a regular Markdown file inside the project.".into());
    }
    Ok(canonical)
}

/// The file behind a `project:` ID, for `read_notes` and `find_in_note`.
pub async fn note_path(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    let projects = read(app).await?;
    let id = id.to_owned();
    blocking(move || resolve(&projects, &id)).await
}

fn project_id_for_path(projects: &[Project], canonical: &Path, ignored: &[String]) -> Option<String> {
    for project in projects {
        for folder in &project.folders {
            let Ok(root) = root_of(folder) else { continue };
            if !canonical.starts_with(&root) {
                continue;
            }
            if let Some(rel) = file_id(&root, canonical, ignored) {
                return Some(format!("{ID_PREFIX}{}/{}/{rel}", project.name, folder.label));
            }
        }
    }
    None
}

/// The `project:` ID for an already-canonical markdown file if it sits inside a
/// linked project folder.
pub async fn id_for_path(app: &tauri::AppHandle, canonical: &Path) -> Option<String> {
    let projects = read(app).await.ok()?;
    let ignored = ignored_dirs(app);
    let canonical = canonical.to_path_buf();
    blocking(move || Ok(project_id_for_path(&projects, &canonical, &ignored)))
        .await
        .ok()
        .flatten()
}

/// Canonical root paths of every reachable linked project folder.
pub async fn folder_roots(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let Ok(projects) = read(app).await else { return Vec::new() };
    blocking(move || {
        Ok(projects
            .iter()
            .flat_map(|project| project.folders.iter())
            .filter_map(|folder| root_of(folder).ok())
            .collect())
    })
    .await
    .unwrap_or_default()
}

/// The projects available for one message, or `None` when no project has a folder.
pub async fn overview(app: &tauri::AppHandle) -> Option<String> {
    let projects = read(app).await.ok()?;
    let lines: Vec<String> = projects
        .iter()
        .filter(|project| !project.folders.is_empty())
        .map(|project| {
            let folders: Vec<String> = project.folders.iter().map(|folder| address(project, folder)).collect();
            format!("- {}: {}", project.name, folders.join(", "))
        })
        .collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn count_label(count: usize) -> String {
    if count == 1 {
        "1 markdown file".to_owned()
    } else {
        format!("{count} markdown files")
    }
}

/// How many files sit under each folder, counting its subfolders.
fn folder_counts<'a>(ids: impl Iterator<Item = &'a str>) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for id in ids {
        for (index, _) in id.match_indices('/') {
            *counts.entry(id[..index].to_owned()).or_insert(0) += 1;
        }
    }
    counts
}

/// One project's folders, each with its subfolder structure.
fn outline(project: &Project, ignored: &[String]) -> String {
    let mut lines = vec![format!("Project {:?}", project.name)];
    if project.folders.is_empty() {
        lines.push("- no folders linked yet".to_owned());
    }
    for folder in &project.folders {
        let place = address(project, folder);
        let files = match root_of(folder) {
            Ok(root) => walk(&root, ignored),
            Err(error) => {
                lines.push(format!("- {place}: {error}"));
                continue;
            }
        };
        let changed = files
            .iter()
            .map(|file| file.modified)
            .max()
            .map(|latest| format!(", last changed {}", workspace::modified_label(latest)))
            .unwrap_or_default();
        lines.push(format!("- {place} — {}{changed} (linked from {})", count_label(files.len()), folder.path));
        let counts = folder_counts(files.iter().map(|file| file.id.as_str()));
        let shown: Vec<(&String, &usize)> = counts
            .iter()
            .filter(|(path, _)| path.matches('/').count() < MAX_OUTLINE_DEPTH)
            .collect();
        for (path, count) in shown.iter().take(MAX_OUTLINE_FOLDERS) {
            let indent = "  ".repeat(path.matches('/').count() + 1);
            lines.push(format!("{indent}- {path}/ — {count}"));
        }
        let hidden = counts.len() - shown.len().min(MAX_OUTLINE_FOLDERS);
        if hidden > 0 {
            lines.push(format!("  - and {hidden} more folders further down"));
        }
    }
    lines.join("\n")
}

/// What sits directly inside a linked folder or one of its subfolders.
fn listing(project: &Project, label: &str, rest: &str, ignored: &[String]) -> Result<String, String> {
    let folder = find_folder(project, label)?;
    let files = walk(&root_of(folder)?, ignored);
    let place = if rest.is_empty() {
        address(project, folder)
    } else {
        format!("{}/{rest}", address(project, folder))
    };
    let prefix = if rest.is_empty() { String::new() } else { format!("{rest}/") };
    let inside: Vec<&Found> = files.iter().filter(|file| file.id.starts_with(&prefix)).collect();
    if inside.is_empty() {
        return Ok(format!("No markdown files in {place}."));
    }
    let mut lines = vec![format!("{place} — {}", count_label(inside.len()))];
    let counts = folder_counts(inside.iter().map(|file| &file.id[prefix.len()..]));
    let subfolders: Vec<String> = counts
        .iter()
        .filter(|(path, _)| !path.contains('/'))
        .map(|(path, count)| format!("- {place}/{path} — {count}"))
        .collect();
    if !subfolders.is_empty() {
        lines.push("Folders:".to_owned());
        lines.extend(subfolders);
    }
    let direct: Vec<&&Found> = inside.iter().filter(|file| !file.id[prefix.len()..].contains('/')).collect();
    if !direct.is_empty() {
        lines.push(format!("Files ({} of {}):", direct.len().min(MAX_LISTED_NOTES), direct.len()));
        for file in direct.iter().take(MAX_LISTED_NOTES) {
            let title = std::fs::read_to_string(&file.path)
                .map(|content| crate::extract_title(&content))
                .unwrap_or_else(|_| "unreadable".to_owned());
            lines.push(format!(
                "- {}/{} — {title} (modified {})",
                address(project, folder),
                file.id,
                workspace::modified_label(file.modified)
            ));
        }
    }
    Ok(lines.join("\n"))
}

const NO_PROJECTS: &str = "The user has no projects. They can add one in the sidebar under Projects.";

fn describe(projects: &[Project], path: &str, ignored: &[String]) -> Result<String, String> {
    if projects.is_empty() {
        return Ok(NO_PROJECTS.to_owned());
    }
    let Some(target) = parse(path) else {
        let outlines: Vec<String> = projects.iter().map(|project| outline(project, ignored)).collect();
        return Ok(format!(
            "{}\n\nCounts are markdown files, subfolders included. Pass a folder's address as path to list what is inside it, adding a subfolder as needed (project:Name/folder/sub).",
            outlines.join("\n\n")
        ));
    };
    let project = find_project(projects, target.project)?;
    match target.label {
        Some(label) => listing(project, label, target.rest, ignored),
        None => Ok(outline(project, ignored)),
    }
}

fn output(result: Result<String, String>) -> ToolOutput {
    match result {
        Ok(text) => ToolOutput::ok(text),
        Err(error) => ToolOutput::error(error),
    }
}

/// `list_projects`: every project's structure, or what one folder holds.
pub async fn list(app: &tauri::AppHandle, args: &Value) -> ToolOutput {
    let path = args.get("path").and_then(Value::as_str).unwrap_or("").to_owned();
    let ignored = ignored_dirs(app);
    output(match read(app).await {
        Ok(projects) => blocking(move || describe(&projects, &path, &ignored)).await,
        Err(error) => Err(error),
    })
}

/// Every word must appear in the file; the title and path count for more than the body.
fn score(terms: &[String], phrase: &str, id: &str, title: &str, content: &str) -> Option<u32> {
    let (id, title) = (id.to_lowercase(), title.to_lowercase());
    let mut total = 0;
    for term in terms {
        let mentions = content.matches(term.as_str()).count().min(10) as u32;
        let named = if title.contains(term.as_str()) { 8 } else { 0 } + if id.contains(term.as_str()) { 4 } else { 0 };
        if mentions + named == 0 {
            return None;
        }
        total += mentions + named;
    }
    if terms.len() > 1 && content.contains(phrase) {
        total += 10;
    }
    Some(total)
}

/// The first line that holds the whole query, or failing that one of its words, with its 1-based number.
fn snippet(content: &str, terms: &[String], phrase: &str) -> (Option<usize>, String) {
    let holds = |line: &str, needle: &str| line.to_lowercase().contains(needle);
    let found = content
        .lines()
        .enumerate()
        .find(|(_, line)| holds(line, phrase))
        .or_else(|| content.lines().enumerate().find(|(_, line)| terms.iter().any(|term| holds(line, term))));
    match found {
        Some((index, line)) => (Some(index + 1), line.trim().chars().take(SNIPPET_CHARS).collect()),
        None => (None, String::new()),
    }
}

/// A project file that matches a search, best first.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    #[serde(skip)]
    score: u32,
    /// Its `project:` ID, which the agent reads it by.
    id: String,
    title: String,
    /// Seconds since the Unix epoch.
    modified: i64,
    /// The first line that holds the query, or the passage that matched by meaning.
    snippet: String,
    /// The headings above the match, for a match by meaning.
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<String>,
    /// The match's 1-based lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    start_line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end_line: Option<usize>,
    /// The file is a meeting, transcript and all.
    meeting: bool,
}

impl Hit {
    /// Where in the file the match is, for the agent.
    fn place(&self) -> String {
        let lines = match (self.start_line, self.end_line) {
            (Some(start), Some(end)) if end > start => format!("lines {start}-{end}"),
            (Some(start), _) => format!("line {start}"),
            _ => return String::new(),
        };
        match &self.section {
            Some(section) => format!(", § {section}, {lines}"),
            None => format!(", {lines}"),
        }
    }
}

/// Keyword hits first, since every word of the query is in them, then the
/// files only a search by meaning found, one passage each.
fn with_meaning(mut hits: Vec<Hit>, passages: &[crate::semantic::SemanticMatch]) -> Vec<Hit> {
    for passage in passages {
        if hits.iter().any(|hit| hit.id == passage.doc_id) {
            continue;
        }
        hits.push(Hit {
            score: 0,
            id: passage.doc_id.clone(),
            title: passage.title.clone(),
            modified: passage.modified,
            snippet: passage.snippet.clone(),
            section: passage.section.clone(),
            start_line: Some(passage.start_line),
            end_line: Some(passage.end_line),
            // Only the passage was read; the preview tells a meeting once it reads the file.
            meeting: false,
        });
    }
    hits
}

fn search_text(
    projects: &[Project],
    query: &str,
    only: Option<&str>,
    ignored: &[String],
    passages: &[crate::semantic::SemanticMatch],
) -> Result<String, String> {
    if projects.is_empty() {
        return Ok(NO_PROJECTS.to_owned());
    }
    let hits = with_meaning(search_hits(projects, query, only, ignored)?, passages);
    if hits.is_empty() {
        return Ok(format!("No project files match {query:?}."));
    }
    let lines: Vec<String> = hits.iter().take(SEARCH_RESULT_LIMIT).map(|hit| format!(
        "- {} — {} (modified {}{}): {}", hit.id, hit.title, workspace::modified_label(hit.modified), hit.place(), hit.snippet
    )).collect();
    Ok(format!("Showing {} of {} matches.\n{}", lines.len(), hits.len(), lines.join("\n")))
}

fn search_hits(projects: &[Project], query: &str, only: Option<&str>, ignored: &[String]) -> Result<Vec<Hit>, String> {
    let phrase = query.trim().to_lowercase();
    let terms: Vec<String> = phrase.split_whitespace().map(str::to_owned).collect();
    if terms.is_empty() {
        return Err("query must not be empty".into());
    }
    let searched: Vec<&Project> = match only {
        Some(name) => vec![find_project(projects, name)?],
        None => projects.iter().collect(),
    };
    let mut hits = Vec::new();
    for project in searched {
        for folder in &project.folders {
            let Ok(root) = root_of(folder) else { continue };
            for file in walk(&root, ignored) {
                let small = std::fs::metadata(&file.path).is_ok_and(|metadata| metadata.len() <= MAX_SEARCHED_BYTES);
                let Some(content) = small.then(|| std::fs::read_to_string(&file.path).ok()).flatten() else {
                    continue;
                };
                let title = crate::extract_title(&content);
                let Some(score) = score(&terms, &phrase, &file.id, &title, &content.to_lowercase()) else {
                    continue;
                };
                let (line, snippet) = snippet(&content, &terms, &phrase);
                hits.push(Hit {
                    score,
                    id: format!("{}/{}", address(project, folder), file.id),
                    title,
                    modified: file.modified,
                    snippet,
                    section: None,
                    start_line: line,
                    end_line: line,
                    meeting: is_meeting(&content),
                });
            }
        }
    }
    hits.sort_by(|a, b| b.score.cmp(&a.score).then(b.modified.cmp(&a.modified)));
    Ok(hits)
}

/// The `limit` most recently changed linked files, for browsing before a search.
fn recent_files(projects: &[Project], ignored: &[String], limit: usize) -> Vec<Hit> {
    let mut found: Vec<(String, Found)> = projects.iter().flat_map(|project| project.folders.iter().map(move |folder| (project, folder)))
        .filter_map(|(project, folder)| root_of(folder).ok().map(|root| (project, folder, root)))
        .flat_map(|(project, folder, root)| walk(&root, ignored).into_iter().map(move |file| (format!("{}/{}", address(project, folder), file.id), file)))
        .collect();
    found.sort_by_key(|(_, file)| std::cmp::Reverse(file.modified));
    found.into_iter().take(limit).map(|(id, file)| {
        let content = std::fs::metadata(&file.path).ok().filter(|metadata| metadata.len() <= MAX_SEARCHED_BYTES)
            .and_then(|_| std::fs::read_to_string(&file.path).ok()).unwrap_or_default();
        let title = crate::extract_title(&content);
        Hit {
            score: 0,
            title: if title.trim().is_empty() { file.id.rsplit('/').next().unwrap_or(&file.id).to_owned() } else { title },
            meeting: is_meeting(&content),
            id,
            modified: file.modified,
            snippet: String::new(),
            section: None,
            start_line: None,
            end_line: None,
        }
    }).collect()
}

/// Whether a file reads as a meeting: a Transcript heading, or three lines that
/// each start a timed speaker turn ("**Ana** · 04:40", "[04:40] Ana: …"). The
/// panel's reader (`src/lib/agent/transcript.ts`) reads the turns themselves.
fn is_meeting(content: &str) -> bool {
    static TIMED_TURN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(
        r"(?m)^(?:\*{0,2}[^*\n:]{1,60}\*{0,2}\s*[·•—–|-]\s*\[?\d{1,2}(?::\d{2}){1,2}\]?\s*$|\[?\d{1,2}(?::\d{2}){1,2}\]?\s+\*{0,2}[A-Za-z][^:\n]{0,40}:\s|\*{0,2}[A-Za-z][^:*\n()]{0,40}\*{0,2}\s*\(\d{1,2}(?::\d{2}){1,2}\):\s)",
    ).expect("valid pattern"));
    content.lines().any(|line| line.trim_start_matches('#').trim().eq_ignore_ascii_case("transcript"))
        || TIMED_TURN.find_iter(content).take(3).count() == 3
}

/// Project passages that match `query` by meaning, for fusing with keyword hits.
async fn by_meaning(app: &tauri::AppHandle, query: &str, only: Option<&str>, limit: usize) -> Vec<crate::semantic::SemanticMatch> {
    if query.trim().is_empty() {
        return Vec::new();
    }
    let request = crate::semantic::SemanticSearchRequest {
        query: query.to_owned(),
        limit: Some(limit),
        scope: Some(crate::semantic::Scope::Projects),
        project: only.map(str::to_owned),
        exclude_doc_id: None,
    };
    crate::semantic::search(app, request).await.unwrap_or_default()
}

/// Project files matching `query`, best first, or the latest changed without one, for the writer browsing their context.
#[tauri::command]
pub async fn projects_search(app: tauri::AppHandle, query: String) -> Result<Vec<Hit>, String> {
    if !super::scope::current(&app)?.projects {
        return Ok(Vec::new());
    }
    let ignored = ignored_dirs(&app);
    let projects = read(&app).await?;
    let passages = by_meaning(&app, &query, None, BROWSE_RESULT_LIMIT).await;
    blocking(move || {
        let mut hits = if query.trim().is_empty() {
            recent_files(&projects, &ignored, BROWSE_RESULT_LIMIT)
        } else {
            with_meaning(search_hits(&projects, &query, None, &ignored)?, &passages)
        };
        hits.truncate(BROWSE_RESULT_LIMIT);
        Ok(hits)
    }).await
}

/// `search_projects`: full-text search across linked folders, read fresh each time.
pub async fn search(app: &tauri::AppHandle, args: &Value) -> ToolOutput {
    let Some(query) = args.get("query").and_then(Value::as_str).map(str::to_owned) else {
        return ToolOutput::error("query must be a string");
    };
    let only = args
        .get("project")
        .and_then(Value::as_str)
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty());
    let ignored = ignored_dirs(app);
    let passages = by_meaning(app, &query, only.as_deref(), SEARCH_RESULT_LIMIT).await;
    output(match read(app).await {
        Ok(projects) => blocking(move || search_text(&projects, &query, only.as_deref(), &ignored, &passages)).await,
        Err(error) => Err(error),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(label: &str, path: &Path) -> Folder {
        Folder {
            label: label.into(),
            path: path.to_string_lossy().into_owned(),
        }
    }

    fn project(name: &str, folders: Vec<Folder>) -> Project {
        Project {
            id: name.to_lowercase(),
            name: name.into(),
            folders,
        }
    }

    /// A linked folder with notes at two levels, plus places that must be skipped.
    fn linked_folder() -> PathBuf {
        let base = std::env::temp_dir().join(format!("chatgsd-projects-{}", uuid::Uuid::new_v4()));
        let root = base.join("handbook");
        for dir in ["guides/setup", ".hidden", "node_modules/pkg"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        for (file, content) in [
            ("readme.md", "# Handbook\n\nStart here for the release checklist."),
            ("guides/style.md", "# Style guide\n\nWrite plainly."),
            ("guides/setup/install.md", "# Install\n\nRun the release script, then the checklist."),
            ("guides/notes.txt", "release checklist"),
            (".hidden/secret.md", "# Secret\n\nrelease checklist"),
            ("node_modules/pkg/readme.md", "# Package\n\nrelease checklist"),
        ] {
            std::fs::write(root.join(file), content).unwrap();
        }
        std::fs::write(base.join("outside.md"), "# Outside").unwrap();
        std::fs::canonicalize(root).unwrap()
    }

    fn ignored() -> Vec<String> {
        vec!["node_modules".into()]
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_project_root_cannot_redirect_reads() {
        let root = linked_folder();
        let other = linked_folder();
        let linked = folder("handbook", &root);
        assert_eq!(root_of(&linked).unwrap(), root);
        std::fs::rename(&root, root.with_file_name("previous")).unwrap();
        std::os::unix::fs::symlink(&other, &root).unwrap();
        assert!(root_of(&linked).is_err());
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
        std::fs::remove_dir_all(other.parent().unwrap()).unwrap();
    }

    #[test]
    fn browsing_without_a_search_lists_the_latest_changed_files_first() {
        let root = linked_folder();
        let older = root.join("guides/style.md");
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        std::fs::File::options().write(true).open(&older).unwrap().set_modified(past).unwrap();
        let projects = vec![project("Handbook", vec![folder("handbook", &root)])];
        let hits = recent_files(&projects, &ignored(), 20);
        let ids: Vec<&str> = hits.iter().map(|hit| hit.id.as_str()).collect();
        assert!(ids.contains(&"project:Handbook/handbook/readme"), "{ids:?}");
        assert_eq!(ids.last(), Some(&"project:Handbook/handbook/guides/style"), "{ids:?}");
        assert!(!ids.iter().any(|id| id.contains("secret") || id.contains("node_modules")));
    }

    #[test]
    fn a_meeting_is_told_from_a_note_by_its_transcript() {
        assert!(is_meeting("# Sync\n\n## Summary\nCards first.\n\n## Transcript\n\n**Them** · 00:00\nHello."));
        assert!(is_meeting("[00:01] Ana: hi\n[00:04] Ravi: hello\n[00:09] Ana: so"));
        assert!(is_meeting("Ana (0:01): hi\nRavi (0:04): hello\nAna (0:09): so"));
        assert!(!is_meeting("# Plan\n\nNote: ship cards first.\nRisk: freeze on the 12th.\nOwner: Ana"));
        assert!(!is_meeting("Meeting at 10:30 with Ana.\nThen lunch at 12:00."));
    }

    #[test]
    fn addresses_split_into_project_folder_and_path() {
        assert_eq!(parse("  "), None);
        assert_eq!(parse("project:"), None);
        assert_eq!(parse("project:Client Work"), Some(Address { project: "Client Work", label: None, rest: "" }));
        assert_eq!(parse("Client Work/docs/"), Some(Address { project: "Client Work", label: Some("docs"), rest: "" }));
        assert_eq!(
            parse("project:Client Work/docs/api/v2/auth"),
            Some(Address { project: "Client Work", label: Some("docs"), rest: "api/v2/auth" })
        );
    }

    #[test]
    fn names_are_trimmed_unique_and_fit_in_an_id() {
        let projects = vec![project("Research", vec![])];
        assert_eq!(valid_name(&projects, "  Client Work ", None).unwrap(), "Client Work");
        assert!(valid_name(&projects, "   ", None).is_err());
        assert!(valid_name(&projects, "a/b", None).is_err());
        assert!(valid_name(&projects, "research", None).is_err(), "names differ by more than case");
        assert!(valid_name(&projects, "research", Some("research")).is_ok(), "a project may keep its own name");
        assert!(valid_name(&projects, &"x".repeat(MAX_NAME_CHARS + 1), None).is_err());
    }

    #[test]
    fn folder_labels_are_numbered_when_the_name_repeats() {
        let folders = vec![folder("docs", Path::new("/a/docs")), folder("Docs-2", Path::new("/b/docs"))];
        assert_eq!(unique_label(&folders, Path::new("/c/notes")), "notes");
        assert_eq!(unique_label(&folders, Path::new("/c/docs")), "docs-3");
        assert_eq!(unique_label(&folders, Path::new("/")), "folder");
    }

    #[test]
    fn folder_counts_include_subfolders() {
        let counts = folder_counts(["top", "a/one", "a/b/two", "a/b/three"].into_iter());
        assert_eq!(counts.get("a"), Some(&3));
        assert_eq!(counts.get("a/b"), Some(&2));
        assert_eq!(counts.len(), 2);
    }

    #[test]
    fn an_empty_subfolder_is_listed_and_takes_its_first_note() {
        let root = linked_folder();
        std::fs::create_dir_all(root.join("guides/drafts")).unwrap();
        let before = scan(&root, &ignored(), true);
        let dir = target_dir(&root, "guides/drafts", &ignored()).unwrap();
        let note = write_unique(&dir, "Untitled", |_| "# Untitled\n\n").unwrap();
        let id = crate::id_from_abs_path(&root, &note, &ignored());
        let after: Vec<String> = walk(&root, &ignored()).into_iter().map(|file| file.id).collect();
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        assert_eq!(before.folders, ["guides", "guides/drafts", "guides/setup"]);
        assert_eq!(before.files.len(), 3);
        assert_eq!(id.as_deref(), Some("guides/drafts/Untitled"));
        assert!(after.contains(&"guides/drafts/Untitled".to_owned()));
    }

    #[test]
    fn scoring_needs_every_word_and_favours_titles() {
        let terms = vec!["release".to_owned(), "checklist".to_owned()];
        let phrase = "release checklist";
        let body = score(&terms, phrase, "notes/misc", "Misc", "the release has a checklist").unwrap();
        let titled = score(&terms, phrase, "notes/misc", "Release checklist", "steps").unwrap();
        let exact = score(&terms, phrase, "notes/misc", "Misc", "the release checklist").unwrap();
        assert!(titled > body);
        assert!(exact > body);
        assert_eq!(score(&terms, phrase, "notes/misc", "Misc", "only the release"), None);
    }

    #[test]
    fn walks_markdown_and_skips_hidden_and_ignored_folders() {
        let root = linked_folder();
        let ids: Vec<String> = walk(&root, &ignored()).into_iter().map(|file| file.id).collect();
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
        assert_eq!(ids, ["guides/setup/install", "guides/style", "readme"]);
    }

    #[test]
    fn outlines_the_structure_and_lists_a_folder() {
        let root = linked_folder();
        let projects = vec![project("Docs", vec![folder("handbook", &root)]), project("Empty", vec![])];
        let all = describe(&projects, "", &ignored()).unwrap();
        let guides = describe(&projects, "project:docs/Handbook/guides", &ignored()).unwrap();
        let missing = describe(&projects, "project:Nope", &ignored());
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        assert!(all.contains("- project:Docs/handbook — 3 markdown files"), "{all}");
        assert!(all.contains("  - guides/ — 2"), "{all}");
        assert!(all.contains("    - guides/setup/ — 1"), "{all}");
        assert!(all.contains("Project \"Empty\"\n- no folders linked yet"), "{all}");
        assert!(guides.contains("- project:Docs/handbook/guides/setup — 1"), "{guides}");
        assert!(guides.contains("- project:Docs/handbook/guides/style — Style guide (modified "), "{guides}");
        assert!(!guides.contains("install —"), "files in subfolders are not listed: {guides}");
        assert!(missing.unwrap_err().contains("\"Docs\""));
    }

    #[test]
    fn project_markdown_extensions_round_trip_without_renaming_or_aliasing() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let projects = [project("Docs", vec![folder("repo", &root)])];
        for (name, relative_id) in [
            ("README.md", "README"),
            ("Intro.MD", "Intro.MD"),
            ("guide.markdown", "guide.markdown"),
            ("guide.markdown.md", "guide.markdown.md"),
            ("guide.md.md", "guide.md.md"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, "text").unwrap();
            let id = project_id_for_path(&projects, &path, &ignored()).unwrap();
            assert_eq!(id, format!("project:Docs/repo/{relative_id}"));
            assert_eq!(resolve(&projects, &id).unwrap(), path);
        }
        assert_eq!(walk(&root, &ignored()).len(), 5);
        for path in [".git/README.md", "../secret.markdown", "src/code.rs", "node_modules/pkg/README.md"] {
            assert!(markdown_id(Path::new(path), &ignored()).is_none(), "{path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("README.md"), root.join("alias.md")).unwrap();
            assert!(resolve(&projects, "project:Docs/repo/alias").is_err());
        }
    }

    #[test]
    fn resolves_ids_inside_the_folder_only() {
        let root = linked_folder();
        let projects = vec![project("Docs", vec![folder("handbook", &root)])];
        let found = resolve(&projects, "project:Docs/handbook/guides/style");
        let escaped = resolve(&projects, "project:Docs/handbook/../outside");
        let folder_only = resolve(&projects, "project:Docs/handbook");
        let absent = resolve(&projects, "project:Docs/handbook/guides/nope");
        #[cfg(unix)]
        let linked_out = {
            std::os::unix::fs::symlink(root.parent().unwrap().join("outside.md"), root.join("link.md")).unwrap();
            resolve(&projects, "project:Docs/handbook/link")
        };
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        assert_eq!(found.unwrap(), root.join("guides/style.md"));
        assert!(escaped.is_err());
        assert!(folder_only.is_err());
        assert!(absent.is_err());
        #[cfg(unix)]
        assert!(linked_out.unwrap_err().contains("outside"));
    }

    #[test]
    fn searches_across_projects_or_within_one() {
        let root = linked_folder();
        let projects = vec![project("Docs", vec![folder("handbook", &root)]), project("Empty", vec![])];
        let all = search_text(&projects, "Release Checklist", None, &ignored(), &[]).unwrap();
        let elsewhere = search_text(&projects, "release checklist", Some("empty"), &ignored(), &[]).unwrap();
        let none = search_text(&projects, "kubernetes", None, &ignored(), &[]).unwrap();
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        let lines: Vec<&str> = all.lines().collect();
        assert_eq!(lines[0], "Showing 2 of 2 matches.");
        assert!(lines[1].starts_with("- project:Docs/handbook/readme — Handbook"), "the exact phrase ranks first: {all}");
        assert!(lines[1].ends_with("Start here for the release checklist."), "{all}");
        assert!(lines[2].starts_with("- project:Docs/handbook/guides/setup/install — Install"), "{all}");
        assert!(elsewhere.starts_with("No project files match"));
        assert!(none.starts_with("No project files match"));
    }

    #[test]
    fn matches_by_meaning_follow_keyword_matches_with_their_section_and_lines() {
        let root = linked_folder();
        let projects = vec![project("Docs", vec![folder("handbook", &root)])];
        let passage = |id: &str, title: &str, section: Option<&str>, lines: (usize, usize)| crate::semantic::SemanticMatch {
            doc_id: id.into(),
            source: crate::semantic::Source::Project,
            project_name: Some("Docs".into()),
            folder_label: Some("handbook".into()),
            title: title.into(),
            section: section.map(str::to_owned),
            start_line: lines.0,
            end_line: lines.1,
            snippet: "Write plainly.".into(),
            anchor: "# Style guide".into(),
            modified: 0,
            score: 0.5,
        };
        let passages = [
            passage("project:Docs/handbook/readme", "Handbook", None, (1, 3)),
            passage("project:Docs/handbook/guides/style", "Style guide", Some("Tone"), (1, 3)),
        ];
        let text = search_text(&projects, "release checklist", None, &ignored(), &passages).unwrap();
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[0], "Showing 3 of 3 matches.", "{text}");
        assert!(lines[1].starts_with("- project:Docs/handbook/readme — Handbook (modified "), "{text}");
        assert!(lines[1].contains(", line 3): Start here"), "a keyword match names its line: {text}");
        assert!(lines[3].starts_with("- project:Docs/handbook/guides/style — Style guide (modified "), "{text}");
        assert!(lines[3].ends_with(", § Tone, lines 1-3): Write plainly."), "{text}");
    }

    #[test]
    fn maps_canonical_project_file_paths_back_to_project_ids() {
        let root = linked_folder();
        let projects = vec![project("Docs", vec![folder("handbook", &root)])];
        let style = root.join("guides/style.md").canonicalize().unwrap();
        let outside = root.parent().unwrap().join("outside.md").canonicalize().unwrap();

        let id = project_id_for_path(&projects, &style, &ignored());
        let missing = project_id_for_path(&projects, &outside, &ignored());
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        assert_eq!(id.as_deref(), Some("project:Docs/handbook/guides/style"));
        assert_eq!(missing, None);
    }

    #[test]
    fn writes_only_into_visible_folders_inside_the_linked_folder() {
        let root = linked_folder();
        let base = root.parent().unwrap().to_path_buf();
        let top = target_dir(&root, "", &ignored());
        let nested = target_dir(&root, "guides/setup", &ignored());
        let parent = target_dir(&root, "..", &ignored());
        let climbing = target_dir(&root, "guides/../..", &ignored());
        let current = target_dir(&root, "./guides", &ignored());
        let absolute = target_dir(&root, base.to_str().unwrap(), &ignored());
        let hidden = target_dir(&root, ".hidden", &ignored());
        let ignored_dir = target_dir(&root, "node_modules/pkg", &ignored());
        let absent = target_dir(&root, "guides/nope", &ignored());
        #[cfg(unix)]
        let linked_out = {
            std::fs::create_dir(base.join("elsewhere")).unwrap();
            std::os::unix::fs::symlink(base.join("elsewhere"), root.join("guides/away")).unwrap();
            target_dir(&root, "guides/away", &ignored())
        };
        std::fs::remove_dir_all(&base).unwrap();

        assert_eq!(top.unwrap(), root);
        assert_eq!(nested.unwrap(), root.join("guides/setup"));
        for refused in [parent, climbing, current, absolute, hidden, ignored_dir, absent] {
            assert!(refused.is_err());
        }
        #[cfg(unix)]
        assert!(linked_out.unwrap_err().contains("outside"));
    }

    #[test]
    fn new_files_take_the_next_free_name_without_overwriting() {
        let root = linked_folder();
        let title = |name: &str| format!("# {}\n\n", crate::extract_title_from_id(name));
        let first = write_unique(&root, "Plan", title).unwrap();
        let second = write_unique(&root, "Plan", title).unwrap();
        let first_text = std::fs::read_to_string(&first).unwrap();
        let second_text = std::fs::read_to_string(&second).unwrap();
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();

        assert_eq!(first, root.join("Plan.md"));
        assert_eq!(second, root.join("Plan-2.md"));
        assert_eq!(first_text, "# Plan\n\n");
        assert_eq!(second_text, "# Plan 2\n\n");
    }
}
