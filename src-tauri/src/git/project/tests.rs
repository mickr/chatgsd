use super::*;
use tempfile::TempDir;

/// Every push in this suite goes to a new, local bare repository.
struct Fixture {
    _dir: TempDir,
    repo: Repo,
    remote: PathBuf,
}

fn git(root: &Path, args: &[&str]) -> String {
    let result = command(root).args(args).output().unwrap();
    assert!(result.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&result.stderr));
    String::from_utf8(result.stdout).unwrap()
}

impl Fixture {
    fn empty() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().join("work");
        let remote = root.with_file_name("server.git");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&remote).unwrap();
        git(&remote, &["init", "--bare", "-b", "main"]);
        git(&root, &["init", "-b", "main"]);
        git(&root, &["config", "user.email", "tests@example.invalid"]);
        git(&root, &["config", "user.name", "Tests"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        git(&root, &["config", "core.hooksPath", ".git/hooks"]);
        git(&root, &["remote", "add", "origin", remote.to_str().unwrap()]);
        let repo = Repo::open(root).unwrap();
        Self { _dir: dir, repo, remote }
    }

    fn synced() -> Self {
        let f = Self::empty();
        f.write("code.rs", "base code");
        f.write("docs/Read me.md", "base text");
        f.write("draft.md", "base draft");
        f.git(&["add", "--", "code.rs", "docs/Read me.md", "draft.md"]);
        f.git(&["commit", "-m", "base"]);
        f.git(&["push", "-u", "origin", "main"]);
        f
    }

    fn write(&self, path: &str, body: &str) {
        let path = self.repo.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    fn git(&self, args: &[&str]) -> String {
        git(&self.repo.root, args)
    }

    fn commit(&self, files: &[&str]) -> Result<String> {
        let status = self.repo.status(&[])?;
        let selected: Vec<_> = status.changes.into_iter().filter(|c| files.contains(&c.path.as_str())).collect();
        assert_eq!(selected.len(), files.len(), "{selected:?}");
        self.repo.commit(status.revision, selected, "Write release notes", &[])
    }

    fn push(&self) -> Result<PushPlan> {
        let revision = self.repo.revision()?;
        let plan = self.repo.review_push(&revision, &[])?;
        self.repo.push(&revision, &plan.proof, &[])?;
        Ok(plan)
    }
}

#[test]
fn selected_files_reach_the_remote_without_touching_other_staged_or_unstaged_work() {
    let f = Fixture::synced();
    f.write("code.rs", "staged code");
    f.write("draft.md", "staged draft");
    f.git(&["add", "--", "code.rs", "draft.md"]);
    f.write("code.rs", "unstaged code");
    f.write("draft.md", "unstaged draft");
    f.write("local.ts", "untracked code");
    f.write(".gitignore", "ignore.md\n");
    f.write("ignore.md", "ignored");
    f.write("docs/Read me.md", "new text");
    f.write("docs/你好.markdown", "new guide");
    f.write("other.MD", "another draft");
    let staged = f.git(&["diff", "--cached", "--binary"]);
    let unstaged = f.git(&["diff", "--binary", "--", "code.rs", "draft.md"]);
    let status = f.repo.status(&[]).unwrap();
    assert_eq!(status.remote.as_deref(), Some("origin"));
    assert_eq!(
        status.changes.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(),
        ["docs/Read me.md", "docs/你好.markdown", "draft.md", "other.MD"]
    );
    assert!(status.changes[2].blocked.is_some());
    let id = f.commit(&["docs/Read me.md", "docs/你好.markdown"]).unwrap();
    assert_eq!(f.git(&["rev-parse", "HEAD"]).trim(), id);
    assert_ne!(git(&f.remote, &["rev-parse", "main"]).trim(), id);
    let plan = f.push().unwrap();
    assert_eq!(plan.commits.len(), 1);
    assert_eq!(plan.commits[0].paths, ["docs/Read me.md", "docs/你好.markdown"]);
    assert_eq!(git(&f.remote, &["rev-parse", "main"]).trim(), id);
    assert_eq!(git(&f.remote, &["show", "main:code.rs"]), "base code");
    assert_eq!(git(&f.remote, &["show", "main:draft.md"]), "base draft");
    assert_eq!(git(&f.remote, &["show", "main:docs/Read me.md"]), "new text");
    assert_eq!(git(&f.remote, &["show", "main:docs/你好.markdown"]), "new guide");
    assert_eq!(f.git(&["diff", "--cached", "--binary"]), staged);
    assert_eq!(f.git(&["diff", "--binary", "--", "code.rs", "draft.md"]), unstaged);
    assert_eq!(fs::read_to_string(f.repo.root.join("local.ts")).unwrap(), "untracked code");
    assert!(f.git(&["status", "--porcelain", "--", "docs"]).is_empty());
}

#[test]
fn new_branch_can_publish_an_initial_markdown_commit_with_code_already_staged() {
    let f = Fixture::empty();
    f.write("code.rs", "private");
    f.git(&["add", "code.rs"]);
    f.write("README.md", "hello");
    f.commit(&["README.md"]).unwrap();
    f.push().unwrap();
    assert_eq!(git(&f.remote, &["ls-tree", "-r", "--name-only", "main"]), "README.md\n");
    assert_eq!(f.git(&["status", "--porcelain"]), "A  code.rs\n");
}

#[test]
fn partially_staged_and_stale_selections_are_rejected_without_changing_the_index() {
    let f = Fixture::synced();
    f.write("draft.md", "index");
    f.git(&["add", "draft.md"]);
    f.write("draft.md", "working copy");
    let index = fs::read(f.repo.git_dir.join("index")).unwrap();
    assert!(f.commit(&["draft.md"]).is_err());
    f.write("docs/Read me.md", "first");
    let status = f.repo.status(&[]).unwrap();
    f.write("docs/Read me.md", "second");
    let selected = status.changes.into_iter().filter(|c| c.path.starts_with("docs/")).collect();
    assert!(f.repo.commit(status.revision, selected, "stale", &[]).is_err());
    assert_eq!(fs::read(f.repo.git_dir.join("index")).unwrap(), index);
    assert_eq!(f.git(&["rev-parse", "HEAD"]), git(&f.remote, &["rev-parse", "main"]));
}

#[test]
fn push_checks_each_commit_even_when_code_was_reverted() {
    let f = Fixture::synced();
    f.write("code.rs", "not for release");
    f.git(&["commit", "-m", "code", "--", "code.rs"]);
    f.git(&["revert", "--no-edit", "HEAD"]);
    f.write("draft.md", "share");
    f.commit(&["draft.md"]).unwrap();
    let before = git(&f.remote, &["rev-parse", "main"]);
    assert!(f.push().unwrap_err().contains("outside"));
    assert_eq!(git(&f.remote, &["rev-parse", "main"]), before);
}

#[test]
fn github_accepts_repository_urls_only_and_never_replaces_an_existing_directory() {
    for good in [
        "https://github.com/example/repo",
        "https://github.com/example/repo.git/",
        "git@github.com:example/repo.git",
        "ssh://git@github.com/example/repo",
    ] {
        assert_eq!(github_source(good).unwrap().1, "repo");
    }
    for bad in [
        "--upload-pack=x",
        "https://github.com.evil.invalid/a/b",
        "https://key@github.com/a/b",
        "https://github.com/a/b/tree/main",
        "https://github.com/a/..",
        "https://github.com/a/b?x",
        "git@github.com:owner/../another",
        "file:///tmp/test",
        "https://github.com/a/../.git",
    ] {
        assert!(github_source(bad).is_err(), "{bad}");
    }
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("repo")).unwrap();
    assert!(clone_github(dir.path(), "https://github.com/owner/repo").unwrap_err().contains("already exists"));
}

#[cfg(unix)]
fn hook(f: &Fixture, name: &str, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    let path = f.repo.git_dir.join("hooks").join(name);
    fs::write(&path, format!("#!/bin/sh\nset -e\n{script}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
#[cfg(unix)]
fn hooks_cannot_stage_or_reformat_unrelated_working_files() {
    let f = Fixture::synced();
    f.write("code.rs", "staged code");
    f.git(&["add", "code.rs"]);
    f.write("code.rs", "local edits with spaces   ");
    f.write("docs/another.md", "share");
    let index = fs::read(f.repo.git_dir.join("index")).unwrap();
    hook(&f, "pre-commit", "echo formatted > code.rs\ngit add -- code.rs");
    let error = f.commit(&["docs/another.md"]).unwrap_err();
    assert!(error.contains("more than"), "{error}");
    assert_eq!(fs::read(f.repo.git_dir.join("index")).unwrap(), index);
    assert_eq!(fs::read_to_string(f.repo.root.join("code.rs")).unwrap(), "local edits with spaces   ");
    assert_eq!(f.git(&["rev-parse", "HEAD"]), git(&f.remote, &["rev-parse", "main"]));
    hook(&f, "pre-commit", "exit 1");
    assert!(f.commit(&["docs/another.md"]).unwrap_err().contains("hooks"));
    assert_eq!(fs::read(f.repo.git_dir.join("index")).unwrap(), index);
    hook(&f, "pre-commit", "grep -q 'base code' code.rs");
    f.commit(&["docs/another.md"]).unwrap();
    hook(&f, "pre-push", "echo push-hook > code.rs\nexit 1");
    assert!(f.push().is_err());
    assert_eq!(fs::read_to_string(f.repo.root.join("code.rs")).unwrap(), "local edits with spaces   ");
    assert_eq!(f.git(&["show", ":code.rs"]), "staged code");
    assert_ne!(f.git(&["rev-parse", "HEAD"]), git(&f.remote, &["rev-parse", "main"]));
}

#[test]
fn a_branch_named_like_the_reviewed_oid_cannot_redirect_a_push() {
    let f = Fixture::synced();
    f.git(&["switch", "-c", "code"]);
    f.write("code.rs", "do not publish");
    f.git(&["commit", "-m", "code", "--", "code.rs"]);
    f.git(&["switch", "main"]);
    f.write("draft.md", "share");
    let head = f.commit(&["draft.md"]).unwrap();
    f.git(&["update-ref", &format!("refs/heads/{head}"), "code"]);
    f.git(&["config", "push.followTags", "true"]);
    f.git(&["tag", "-a", "local", "-m", "local only"]);
    f.git(&["config", "remote.origin.push", "refs/heads/code:refs/heads/code"]);
    f.push().unwrap();
    assert_eq!(git(&f.remote, &["show-ref"]), format!("{head} refs/heads/main\n"));
    assert_eq!(git(&f.remote, &["show", "main:code.rs"]), "base code");
}

#[test]
fn rejects_forged_paths_and_directory_replacements_and_treats_globs_literally() {
    let f = Fixture::synced();
    f.write("code.rs", "private");
    f.write("docs/*.md", "literal");
    f.write("docs/Read me.md", "unselected");
    f.write("--new.md", "dash");
    f.write(":(glob)hello.md", "literal git magic");
    let forged = |name: &str| Change {
        path: name.into(),
        kind: ChangeKind::Modified,
        fingerprint: digest(b"private"),
        blocked: None,
    };
    for path in ["code.rs", "docs/../code.rs", "../elsewhere.md", "docs", ".git/config.md"] {
        assert!(f.repo.commit(f.repo.revision().unwrap(), vec![forged(path)], "bad", &[]).is_err());
    }
    f.commit(&["docs/*.md", "--new.md", ":(glob)hello.md"]).unwrap();
    assert_eq!(f.git(&["show", "HEAD:docs/Read me.md"]), "base text");
    assert_eq!(f.git(&["show", "HEAD:code.rs"]), "base code");

    f.write("old.md/code.rs", "never delete this");
    f.git(&["add", "old.md/code.rs"]);
    f.git(&["commit", "-m", "old folder"]);
    fs::remove_file(f.repo.root.join("old.md/code.rs")).unwrap();
    fs::remove_dir(f.repo.root.join("old.md")).unwrap();
    f.write("old.md", "replacement");
    assert!(f.commit(&["old.md"]).is_err());
    assert_eq!(f.git(&["show", "HEAD:old.md/code.rs"]), "never delete this");
}

#[test]
fn worktrees_keep_their_own_author_and_index() {
    let f = Fixture::synced();
    let linked = f.repo.root.with_file_name("linked");
    f.git(&["worktree", "add", "-b", "docs", linked.to_str().unwrap()]);
    f.git(&["config", "extensions.worktreeConfig", "true"]);
    git(&linked, &["config", "--worktree", "user.email", "writer@example.invalid"]);
    let repo = Repo::open(linked.clone()).unwrap();
    fs::write(linked.join("draft.md"), "new").unwrap();
    let status = repo.status(&[]).unwrap();
    repo.commit(status.revision, status.changes, "docs", &[]).unwrap();
    assert_eq!(git(&linked, &["log", "-1", "--format=%ae"]), "writer@example.invalid\n");
    assert_eq!(git(&linked, &["status", "--porcelain"]), "");
    assert_eq!(f.git(&["show", "HEAD:draft.md"]), "base draft");
}

#[test]
fn branch_and_remote_changes_require_a_new_review() {
    let f = Fixture::synced();
    f.write("draft.md", "first");
    let first = f.commit(&["draft.md"]).unwrap();
    f.write("draft.md", "second");
    f.commit(&["draft.md"]).unwrap();
    let revision = f.repo.revision().unwrap();
    let review = f.repo.review_push(&revision, &[]).unwrap();
    assert_eq!(review.commits.len(), 2);
    f.git(&["push", "origin", &format!("{first}:refs/heads/main")]);
    assert!(f.repo.push(&revision, &review.proof, &[]).is_err());
    assert_eq!(git(&f.remote, &["rev-parse", "main"]).trim(), first);
    f.git(&["switch", "-c", "other"]);
    assert!(f.repo.review_push(&revision, &[]).is_err());
    f.git(&["switch", "--detach"]);
    assert!(f.repo.status(&[]).is_err());
}

#[test]
fn rejects_mirrors_multiple_destinations_and_local_grafts() {
    let f = Fixture::synced();
    f.write("draft.md", "share");
    f.commit(&["draft.md"]).unwrap();
    f.write(".git/info/grafts", "invalid");
    assert!(f.push().unwrap_err().contains("grafts"));
    fs::remove_file(f.repo.git_dir.join("info/grafts")).unwrap();
    f.git(&["config", "remote.origin.mirror", "true"]);
    assert!(f.push().is_err());
    f.git(&["config", "remote.origin.mirror", "false"]);
    f.git(&["remote", "set-url", "--push", "origin", f.remote.to_str().unwrap()]);
    f.git(&["remote", "set-url", "--add", "--push", "origin", "/another/repo"]);
    assert!(f.push().is_err());
    assert_eq!(git(&f.remote, &["show", "main:draft.md"]), "base draft");
}

#[test]
fn pushes_to_the_reviewed_destination_even_with_branch_specific_config() {
    let f = Fixture::synced();
    let alternate = f.remote.with_file_name("alternate.git");
    f.git(&["clone", "--bare", f.remote.to_str().unwrap(), alternate.to_str().unwrap()]);
    f.write(".git/target", &format!("[remote \"origin\"]\n    pushurl = {}\n", alternate.display()));
    f.git(&["config", "includeIf.onbranch:main.path", "./target"]);
    f.write("draft.md", "send only to alternate");
    let head = f.commit(&["draft.md"]).unwrap();
    f.push().unwrap();
    assert_eq!(git(&alternate, &["rev-parse", "main"]).trim(), head);
    assert_eq!(git(&f.remote, &["show", "main:draft.md"]), "base draft");
}

#[test]
fn new_docs_branch_can_start_from_a_published_tip_on_a_relative_remote() {
    let f = Fixture::synced();
    f.git(&["remote", "set-url", "origin", "../server.git"]);
    f.git(&["switch", "-c", "docs/release"]);
    f.write("draft.md", "release");
    let head = f.commit(&["draft.md"]).unwrap();
    f.push().unwrap();
    assert_eq!(git(&f.remote, &["rev-parse", "docs/release"]).trim(), head);
    assert_eq!(git(&f.remote, &["show", "main:draft.md"]), "base draft");
    assert_eq!(f.git(&["rev-parse", "refs/remotes/origin/docs/release"]).trim(), head);
}

#[test]
#[cfg(unix)]
fn a_post_commit_hook_cannot_seed_a_new_index_with_code() {
    let f = Fixture::empty();
    f.write("code.rs", "local");
    f.write("draft.md", "new");
    hook(&f, "post-commit", "echo unrelated > code.rs\ngit add -- code.rs");
    f.commit(&["draft.md"]).unwrap();
    assert_eq!(f.git(&["ls-files"]), "draft.md\n");
    assert_eq!(f.git(&["status", "--porcelain"]), "?? code.rs\n");
}

#[test]
fn a_local_only_repo_can_commit_and_cannot_push_until_it_has_a_remote() {
    let f = Fixture::synced();
    f.git(&["remote", "remove", "origin"]);
    f.write("draft.md", "staged only");
    f.git(&["add", "draft.md"]);
    fs::remove_file(f.repo.root.join("docs/Read me.md")).unwrap();
    let status = f.repo.status(&[]).unwrap();
    assert!(status.remote.is_none());
    assert!(status.push_error.is_some());
    f.commit(&["draft.md", "docs/Read me.md"]).unwrap();
    assert_eq!(f.git(&["show", "HEAD:draft.md"]), "staged only");
    assert!(f.git(&["status", "--porcelain"]).is_empty());
    assert!(f.push().is_err());
}

#[test]
fn previews_only_the_requested_saved_markdown_without_staging_it() {
    let f = Fixture::synced();
    f.write("draft.md", "after\n");
    f.write("new.md", "new");
    fs::remove_file(f.repo.root.join("docs/Read me.md")).unwrap();
    let index = fs::read(f.repo.git_dir.join("index")).unwrap();
    let status = f.repo.status(&[]).unwrap();
    let preview = |path: &str| {
        let file = status.changes.iter().find(|entry| entry.path == path).unwrap();
        f.repo.preview(&status.revision, file, &[])
    };
    let modified = preview("draft.md").unwrap();
    assert_eq!(modified.before, "base draft");
    assert_eq!(modified.after, "after\n");
    assert_eq!(preview("new.md").unwrap().before, "");
    assert_eq!(preview("docs/Read me.md").unwrap().after, "");
    f.write("draft.md", "not the reviewed draft");
    assert!(preview("draft.md").is_err());
    assert_eq!(fs::read(f.repo.git_dir.join("index")).unwrap(), index);
}

#[test]
fn a_remote_advance_and_a_merge_in_progress_never_mutate_the_working_copy() {
    let f = Fixture::synced();
    f.write("draft.md", "remote version");
    f.git(&["switch", "-c", "remote-edit"]);
    f.git(&["commit", "-m", "remote edit", "--", "draft.md"]);
    f.git(&["push", "origin", "HEAD:refs/heads/main"]);
    f.git(&["switch", "main"]);
    f.write("draft.md", "local version");
    let local = f.commit(&["draft.md"]).unwrap();
    f.write("code.rs", "stage me");
    f.git(&["add", "code.rs"]);
    f.write("code.rs", "still writing");
    let index = fs::read(f.repo.git_dir.join("index")).unwrap();
    assert!(f.push().unwrap_err().contains("different commits"));
    assert_eq!(git(&f.remote, &["show", "main:draft.md"]), "remote version");
    assert_eq!(f.git(&["rev-parse", "HEAD"]).trim(), local);
    f.write(".git/MERGE_HEAD", &(local + "\n"));
    assert!(f.repo.status(&[]).unwrap_err().contains("current Git operation"));
    assert_eq!(fs::read(f.repo.git_dir.join("index")).unwrap(), index);
    assert_eq!(fs::read_to_string(f.repo.root.join("code.rs")).unwrap(), "still writing");
}

#[test]
fn an_unpublished_code_base_cannot_be_sent_to_an_empty_remote() {
    let f = Fixture::empty();
    f.write("code.rs", "not published");
    f.git(&["add", "code.rs"]);
    f.git(&["commit", "-m", "private code"]);
    f.write("README.md", "hello");
    f.commit(&["README.md"]).unwrap();
    assert!(f.push().unwrap_err().contains("outside"));
    assert_eq!(git(&f.remote, &["for-each-ref"]), "");
}

#[test]
fn folder_selection_requires_a_working_tree_root_and_rejects_nested_directories() {
    let f = Fixture::synced();
    assert!(Repo::open(f.repo.root.join("docs")).is_err());
    assert!(Repo::open(f.remote.clone()).is_err());
    assert!(Repo::open(f.repo.git_dir.clone()).is_err());
}
