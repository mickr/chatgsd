//! Git for a linked working tree. Notes' whole-folder commit and sync
//! operations must never run on a project.
use crate::agent::projects::markdown_id;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

mod checkout;
mod commit;
mod push;
pub use push::PushPlan;
#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, String>;

fn command(root: &Path) -> Command {
    let mut cmd = super::git_cmd();
    cmd.current_dir(root)
        .args(["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs"])
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_HTTP_LOW_SPEED_LIMIT", "1")
        .env("GIT_HTTP_LOW_SPEED_TIME", "60");
    // A development build may itself have been launched by a Git hook.
    for var in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
        "GIT_GRAFT_FILE",
    ] {
        cmd.env_remove(var);
    }
    cmd
}

fn output(cmd: &mut Command) -> Result<Output> {
    cmd.output().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "Git or the repository folder is missing. Check both and retry.".into()
        } else {
            format!("Couldn’t run Git. {error}")
        }
    })
}

fn run(cmd: &mut Command, failure: &str) -> Result<Vec<u8>> {
    let result = output(cmd)?;
    if result.status.success() {
        return Ok(result.stdout);
    }
    // Git diagnostics can include URLs with credentials. Never relay raw stderr.
    let error = String::from_utf8_lossy(&result.stderr);
    if error.contains("Author identity unknown") || error.contains("auto-detect email") {
        return Err("Set your name and email in Git before committing.".into());
    }
    if error.contains("Authentication failed")
        || error.contains("could not read Username")
        || error.contains("Permission denied (publickey)")
        || error.contains("Host key verification failed")
    {
        return Err("Git couldn’t authenticate. Check your Git credentials or SSH access and retry.".into());
    }
    if error.contains("index.lock") {
        return Err("Another Git operation is using the index. Let it finish, then refresh.".into());
    }
    Err(failure.into())
}

fn line(cmd: &mut Command, failure: &str) -> Result<String> {
    let bytes = run(cmd, failure)?;
    String::from_utf8(bytes).map(|s| s.trim_end_matches('\n').to_owned()).map_err(|_| failure.into())
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Only repository URLs. A pasted URL must never supply Git options, embedded
/// credentials, a custom host or a destination outside the chosen directory.
fn github_source(url: &str) -> Result<(String, &str)> {
    let invalid = "Paste a GitHub repository URL such as https://github.com/owner/repo.";
    let url = url.trim().trim_end_matches('/');
    let (prefix, rest) = ["https://github.com/", "git@github.com:", "ssh://git@github.com/"]
        .into_iter()
        .find_map(|prefix| url.strip_prefix(prefix).map(|rest| (prefix, rest)))
        .ok_or(invalid)?;
    let (owner, repo) = rest.split_once('/').ok_or(invalid)?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    if owner.is_empty()
        || !owner.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        || repo.is_empty()
        || matches!(repo, "." | "..")
        || repo.eq_ignore_ascii_case(".git")
        || !repo.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    {
        return Err(invalid.into());
    }
    Ok((format!("{prefix}{owner}/{repo}.git"), repo))
}

pub fn clone_github(parent: &Path, url: &str) -> Result<PathBuf> {
    let (source, name) = github_source(url)?;
    let target = parent.join(name);
    fs::create_dir(&target).map_err(|err| {
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            format!("{name} already exists here. Open it as a local repository or choose another folder.")
        } else {
            format!("Couldn’t create the folder for {name}. {err}")
        }
    })?;
    let result = run(
        command(parent).args(["clone", "--no-recurse-submodules", "--", &source]).arg(&target),
        "Couldn’t clone the repository. Check the GitHub URL, your access and your connection.",
    );
    if let Err(error) = result {
        // Only remove the empty directory we reserved. Never remove user files.
        let _ = fs::remove_dir(&target);
        return Err(error);
    }
    Ok(target)
}

pub struct Repo {
    root: PathBuf,
    git_dir: PathBuf,
    common: PathBuf,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    branch: String,
    head: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
enum ChangeKind {
    New,
    Modified,
    Deleted,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    path: String,
    kind: ChangeKind,
    /// Binds the selection to the file on disk when the writer reviewed it.
    fingerprint: String,
    blocked: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FilePreview {
    before: String,
    after: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    revision: Revision,
    changes: Vec<Change>,
    remote: Option<String>,
    push_error: Option<String>,
}

impl Repo {
    pub fn open(root: PathBuf) -> Result<Self> {
        let invalid = "Choose the root folder of a local Git repository.";
        if !super::is_git_repo(&root) {
            return Err(invalid.into());
        }
        let paths = line(
            command(&root).args([
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-common-dir",
            ]),
            invalid,
        )?;
        let mut parts = paths.lines();
        let top = Path::new(parts.next().ok_or(invalid)?);
        let git_dir = PathBuf::from(parts.next().ok_or(invalid)?);
        let common = PathBuf::from(parts.next().ok_or(invalid)?);
        if parts.next().is_some()
            || top.canonicalize().as_ref().ok() != Some(&root)
            || !git_dir.is_dir()
            || !common.is_dir()
        {
            return Err(invalid.into());
        }
        Ok(Self { root, git_dir, common })
    }

    fn git(&self, args: &[&str]) -> Command {
        let mut cmd = command(&self.root);
        cmd.args(args);
        cmd
    }

    fn revision(&self) -> Result<Revision> {
        if [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
            "BISECT_START",
        ]
        .iter()
        .any(|state| self.git_dir.join(state).exists())
        {
            return Err("Finish the current Git operation, then refresh.".into());
        }
        let branch = line(
            &mut self.git(&["symbolic-ref", "--quiet", "HEAD"]),
            "Check out a branch in Git, then refresh.",
        )?;
        let branch = branch.strip_prefix("refs/heads/").ok_or("Check out a local branch first.")?.to_owned();
        let oid = output(&mut self.git(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))?;
        let head = match oid.status.code() {
            Some(0) => Some(String::from_utf8_lossy(&oid.stdout).trim().to_owned()),
            Some(1) => None,
            _ => return Err("Couldn’t read the current Git commit.".into()),
        };
        Ok(Revision { branch, head })
    }

    pub fn status(&self, ignored: &[String]) -> Result<Status> {
        let revision = self.revision()?;
        let changes = self.changes(ignored)?;
        let (remote, push_error) = match self.remote(&revision.branch) {
            Ok(remote) => (Some(remote.name), None),
            Err(error) => (None, Some(error)),
        };
        Ok(Status { revision, changes, remote, push_error })
    }

    fn changes(&self, ignored: &[String]) -> Result<Vec<Change>> {
        let raw = run(
            &mut self.git(&[
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ]),
            "Couldn’t read changes in the repository.",
        )?;
        let mut files = BTreeMap::new();
        for record in raw.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let [index, work, b' ', name @ ..] = record else {
                return Err("Couldn’t read Git status.".into());
            };
            if matches!([*index, *work], [b'U', _] | [_, b'U'] | [b'A', b'A'] | [b'D', b'D']) {
                return Err("Resolve the Git conflicts, then refresh.".into());
            }
            let Ok(path) = std::str::from_utf8(name) else { continue };
            if markdown_id(Path::new(path), ignored).is_none() {
                continue;
            }
            let file = self.root.join(path);
            let kind = if *index == b'D' || *work == b'D' {
                ChangeKind::Deleted
            } else if matches!(index, b'?' | b'A') || *work == b'A' {
                ChangeKind::New
            } else {
                ChangeKind::Modified
            };
            let mut blocked = None;
            let mut fingerprint = String::new();
            if files.contains_key(path) || (*index != b' ' && *work != b' ' && *index != b'?') {
                blocked = Some("Partially staged. Finish staging or unstage this file in Git first.".into());
            } else if *index == b'T' || *work == b'T' {
                blocked = Some("The file type changed. Review this path in Git.".into());
            } else if kind == ChangeKind::Deleted {
                if file.symlink_metadata().is_ok() {
                    blocked = Some("This path was replaced. Review it in Git.".into());
                }
            } else if !file.is_file() || file.canonicalize().as_ref().ok() != Some(&file) {
                blocked = Some("Only regular Markdown files can be committed.".into());
            } else {
                match fs::read(&file) {
                    Ok(bytes) if !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok() => {
                        fingerprint = digest(&bytes);
                    }
                    _ => blocked = Some("Couldn’t read this file as Markdown text.".into()),
                }
            }
            files.insert(path.to_owned(), Change { path: path.to_owned(), kind, fingerprint, blocked });
        }
        Ok(files.into_values().collect())
    }
}
