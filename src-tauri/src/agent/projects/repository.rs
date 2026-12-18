//! User-initiated Git actions. Only linking accepts a filesystem path. Later
//! requests address a saved project folder, never an arbitrary working tree.
use super::{
    addressed_folder, blocking, ignored_dirs, link_folder, project_mut, root_of, update, valid_name, Project,
    MAX_NAME_CHARS,
};
use crate::git::project::{clone_github, Change, FilePreview, PushPlan, Repo, Revision, Status};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Linked {
    project_id: String,
    path: String,
}

fn link(projects: &mut Vec<Project>, id: Option<&str>, root: &Path) -> Result<Linked, String> {
    let path = root.to_str().ok_or("This folder’s name can’t be read.")?.to_owned();
    let project = if let Some(id) = id {
        project_mut(projects, id)?
    } else {
        if let Some(project) = projects.iter().find(|p| p.folders.iter().any(|f| f.path == path)) {
            return Ok(Linked { project_id: project.id.clone(), path });
        }
        let name = root.file_name().and_then(|n| n.to_str()).ok_or("Choose a repository folder.")?;
        let mut candidate = name.chars().take(MAX_NAME_CHARS).collect::<String>();
        for n in 2.. {
            if !projects.iter().any(|p| p.name.to_lowercase() == candidate.trim().to_lowercase()) {
                break;
            }
            let suffix = format!("-{n}");
            candidate = name.chars().take(MAX_NAME_CHARS - suffix.len()).collect::<String>() + &suffix;
        }
        let name = valid_name(projects, &candidate, None)?;
        projects.push(Project { id: uuid::Uuid::new_v4().to_string(), name, folders: vec![] });
        projects.last_mut().unwrap()
    };
    link_folder(project, root)?;
    Ok(Linked { project_id: project.id.clone(), path })
}

/// Without a URL, path is an existing checkout. With a URL, it is the
/// parent the writer chose for a new clone. A failed clone never gets linked.
#[tauri::command]
pub async fn projects_add_repository(
    app: tauri::AppHandle,
    id: Option<String>,
    path: String,
    url: Option<String>,
) -> Result<Linked, String> {
    let root = blocking(move || {
        let folder = std::fs::canonicalize(path).map_err(|_| "Choose an existing folder.")?;
        if !folder.is_dir() {
            return Err("Choose a folder.".into());
        }
        let root = match url {
            Some(url) => clone_github(&folder, &url)?,
            None => folder,
        };
        Repo::open(root.clone())?;
        Ok(root)
    })
    .await?;
    update(&app, |projects| link(projects, id.as_deref(), &root)).await
}

async fn with_repo<T: Send + 'static>(
    app: tauri::AppHandle,
    id: String,
    label: String,
    work: impl FnOnce(Repo, &[String]) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (_, folder) = addressed_folder(&app, &id, &label).await?;
    let ignored = ignored_dirs(&app);
    blocking(move || work(Repo::open(root_of(&folder)?)?, &ignored)).await
}

#[tauri::command]
pub async fn projects_git_status(app: tauri::AppHandle, id: String, label: String) -> Result<Status, String> {
    with_repo(app, id, label, |repo, ignored| repo.status(ignored)).await
}

#[tauri::command]
pub async fn projects_git_preview(
    app: tauri::AppHandle,
    id: String,
    label: String,
    revision: Revision,
    file: Change,
) -> Result<FilePreview, String> {
    with_repo(app, id, label, move |repo, ignored| repo.preview(&revision, &file, ignored)).await
}

#[tauri::command]
pub async fn projects_git_commit(
    app: tauri::AppHandle,
    id: String,
    label: String,
    revision: Revision,
    selected: Vec<Change>,
    message: String,
) -> Result<String, String> {
    with_repo(app, id, label, move |repo, ignored| repo.commit(revision, selected, &message, ignored)).await
}

#[tauri::command]
pub async fn projects_git_review_push(
    app: tauri::AppHandle,
    id: String,
    label: String,
    revision: Revision,
) -> Result<PushPlan, String> {
    with_repo(app, id, label, move |repo, ignored| repo.review_push(&revision, ignored)).await
}

#[tauri::command]
pub async fn projects_git_push(
    app: tauri::AppHandle,
    id: String,
    label: String,
    revision: Revision,
    proof: String,
) -> Result<(), String> {
    with_repo(app, id, label, move |repo, ignored| repo.push(&revision, &proof, ignored)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linking_creates_or_reveals_a_project_and_keeps_colliding_names_distinct() {
        let mut projects = vec![];
        let first = link(&mut projects, None, Path::new("/one/docs")).unwrap();
        let repeat = link(&mut projects, None, Path::new("/one/docs")).unwrap();
        assert_eq!(first.project_id, repeat.project_id);
        link(&mut projects, None, Path::new("/two/docs")).unwrap();
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].name, "docs");
        assert_eq!(projects[1].name, "docs-2");
        link(&mut projects, Some(&first.project_id), Path::new("/three/docs")).unwrap();
        assert_eq!(projects[0].folders[1].label, "docs-2");
        assert!(link(&mut projects, Some(&first.project_id), Path::new("/three/docs")).is_err());
        assert!(link(&mut projects, Some("removed"), Path::new("/elsewhere")).is_err());
    }
}
