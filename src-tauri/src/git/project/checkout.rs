use super::*;

/// A private working tree, HEAD and index with the repository's object store,
/// config and hooks. In particular a formatter run by a hook sees committed
/// code, never the writer's unrelated staged or unstaged edits.
pub(super) struct Checkout<'a> {
    repo: &'a Repo,
    dir: tempfile::TempDir,
    hooks: PathBuf,
}

impl<'a> Checkout<'a> {
    pub fn new(repo: &'a Repo, revision: &Revision) -> Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("chatgsd-")
            .tempdir_in(&repo.git_dir)
            .map_err(|e| format!("Couldn’t prepare the Git workspace. {e}"))?;
        let git_dir = dir.path().join(".git");
        fs::create_dir(&git_dir).map_err(|e| e.to_string())?;
        // Git's ref storage also consults the on-disk commondir when
        // resolving shared branches. The environment alone isn't sufficient.
        fs::write(git_dir.join("commondir"), format!("{}\n", repo.common.display()))
            .map_err(|e| e.to_string())?;
        let config = repo.git_dir.join("config.worktree");
        if config.is_file() {
            run(
                repo.git(&["config", "--file"])
                    .arg(git_dir.join("config.worktree"))
                    .arg("include.path")
                    .arg(&config),
                "Couldn’t load the worktree Git settings.",
            )?;
        }
        let start = revision.head.as_deref().unwrap_or("ref: refs/worktree/pending");
        fs::write(git_dir.join("HEAD"), format!("{start}\n")).map_err(|e| e.to_string())?;
        let hooks = repo
            .root
            .join(line(&mut repo.git(&["rev-parse", "--git-path", "hooks"]), "Couldn’t locate the Git hooks.")?);
        let checkout = Self { repo, dir, hooks };
        let base = if revision.head.is_some() { "HEAD" } else { "--empty" };
        run(&mut checkout.git(&["read-tree", base]), "Couldn’t read the current Git tree.")?;
        Ok(checkout)
    }

    pub fn git(&self, args: &[&str]) -> Command {
        let mut cmd = command(self.dir.path());
        cmd.env("GIT_DIR", self.dir.path().join(".git"))
            .env("GIT_COMMON_DIR", &self.repo.common)
            .env("GIT_WORK_TREE", self.dir.path())
            .arg("-c")
            .arg(format!("core.hooksPath={}", self.hooks.display()))
            .args(args);
        cmd
    }

    // Most repositories need only the selected files. Populate the rest from
    // Git's index when a hook may run checks against other project files.
    pub fn prepare_hooks(&self, events: &[&str]) -> Result<()> {
        if events.iter().any(|event| self.hooks.join(event).exists())
            || output(&mut self.repo.git(&["config", "--name-only", "--get-regexp", "^hook\\."]))?
                .status
                .success()
        {
            run(
                &mut self.git(&["checkout-index", "--all", "--force"]),
                "Couldn’t prepare a separate working copy for Git hooks.",
            )?;
        }
        Ok(())
    }

    pub fn copy_selected(&self, selected: &[Change]) -> Result<()> {
        for change in selected.iter().filter(|file| file.kind != ChangeKind::Deleted) {
            let target = self.dir.path().join(&change.path);
            let parent = target.parent().ok_or("Invalid file path.")?;
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            fs::copy(self.repo.root.join(&change.path), &target).map_err(|e| e.to_string())?;
            if digest(&fs::read(target).map_err(|e| e.to_string())?) != change.fingerprint {
                return Err("The file changed. Refresh and review it again.".into());
            }
        }
        Ok(())
    }
}
