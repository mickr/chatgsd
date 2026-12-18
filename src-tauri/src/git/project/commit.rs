use super::*;
use std::collections::BTreeSet;

const STALE: &str = "The branch or selected files changed. Refresh and review them again.";
const UNSAFE: &str = "Git would change more than the selected Markdown files. Review the changes in Git.";

// --raw --no-renames -z produces a header and one literal path per change.
// Compare the modes too. A symlink or a submodule can have a Markdown name.
pub(super) fn markdown_paths(raw: &[u8], ignored: &[String]) -> Result<BTreeSet<String>> {
    let mut paths = BTreeSet::new();
    let mut fields = raw.split(|b| *b == 0);
    while let Some(header) = fields.next().filter(|h| !h.is_empty()) {
        let mut modes = header.strip_prefix(b":").ok_or(UNSAFE)?.split(|b| *b == b' ');
        for _ in 0..2 {
            if !matches!(modes.next(), Some(b"100644" | b"100755" | b"000000")) {
                return Err(UNSAFE.into());
            }
        }
        let path = std::str::from_utf8(fields.next().ok_or(UNSAFE)?).map_err(|_| UNSAFE)?;
        markdown_id(Path::new(path), ignored).ok_or(UNSAFE)?;
        paths.insert(path.to_owned());
    }
    Ok(paths)
}

impl Repo {
    fn check_selection(&self, revision: &Revision, selected: &[Change], ignored: &[String]) -> Result<()> {
        if self.revision()? != *revision {
            return Err(STALE.into());
        }
        let current = self.changes(ignored)?;
        for file in selected {
            if file.blocked.is_some() || !current.contains(file) {
                return Err(STALE.into());
            }
        }
        Ok(())
    }

    /// Compare the saved file to HEAD, just like the commit. Only read blobs
    /// for files the writer expands. Never stage or run external diff tools.
    pub fn preview(&self, revision: &Revision, file: &Change, ignored: &[String]) -> Result<FilePreview> {
        self.check_selection(revision, std::slice::from_ref(file), ignored)?;
        let before = if file.kind == ChangeKind::New {
            String::new()
        } else {
            let head = revision.head.as_ref().ok_or(STALE)?;
            let object = format!("{head}:{}", file.path);
            let bytes = run(&mut self.git(&["cat-file", "blob", &object]), STALE)?;
            String::from_utf8(bytes).map_err(|_| "The committed version isn’t UTF-8 text.")?
        };
        let after = if file.kind == ChangeKind::Deleted {
            String::new()
        } else {
            let saved = fs::read_to_string(self.root.join(&file.path)).map_err(|_| STALE)?;
            if digest(saved.as_bytes()) != file.fingerprint {
                return Err(STALE.into());
            }
            saved
        };
        Ok(FilePreview { before, after })
    }

    pub fn commit(
        &self,
        revision: Revision,
        selected: Vec<Change>,
        message: &str,
        ignored: &[String],
    ) -> Result<String> {
        let message = message.trim();
        let paths: BTreeSet<_> = selected.iter().map(|change| change.path.clone()).collect();
        if message.is_empty() || paths.is_empty() || paths.len() != selected.len() {
            return Err("Select Markdown files and enter a commit message.".into());
        }
        self.check_selection(&revision, &selected, ignored)?;

        let private = checkout::Checkout::new(self, &revision)?;
        private.copy_selected(&selected)?;
        let git = |args: &[&str]| private.git(args);
        run(git(&["add", "--"]).args(&paths), "Couldn’t prepare the selected files. Refresh and retry.")?;
        let raw = run(
            &mut git(&[
                "diff",
                "--cached",
                "--raw",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--ignore-submodules=none",
            ]),
            UNSAFE,
        )?;
        if markdown_paths(&raw, ignored)? != paths {
            return Err(UNSAFE.into());
        }
        let tree = line(&mut git(&["write-tree"]), UNSAFE)?;
        private.prepare_hooks(&[
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
            "post-index-change",
            "reference-transaction",
        ])?;
        run(
            &mut git(&["commit", "--quiet", "-m", message]),
            "Git couldn’t create the commit. Check your Git hooks and signing settings.",
        )?;
        let commit = line(&mut git(&["rev-parse", "--verify", "HEAD"]), UNSAFE)?;
        let actual = line(&mut git(&["log", "-1", "--no-show-signature", "--format=%T %P"]), UNSAFE)?;
        if actual != format!("{tree} {}", revision.head.as_deref().unwrap_or("")) {
            return Err(UNSAFE.into());
        }

        // Hold Git's normal index lock while reconciling *only* the selected
        // entries on a copy. Compare every other staged entry before publishing
        // either change, including file/directory replacements.
        let index = self.git_dir.join("index");
        let lock = self.git_dir.join("index.lock");
        fs::File::create_new(&lock)
            .map_err(|_| "Couldn’t lock the Git index. Finish any other Git operation, then refresh.")?;
        let lock = tempfile::TempPath::try_from_path(lock).map_err(|e| e.to_string())?;
        self.check_selection(&revision, &selected, ignored)?;
        let before = if index.try_exists().map_err(|e| e.to_string())? {
            fs::copy(&index, &lock).map_err(|e| e.to_string())?;
            let before = self.unselected_entries(&index, &paths)?;
            run(git(&["reset", "-q", &commit, "--"]).args(&paths).env("GIT_INDEX_FILE", &lock), UNSAFE)?;
            before
        } else if revision.head.is_none() {
            // A post-commit hook may have staged other files since commit.
            // Seed a new index only from the verified tree.
            run(git(&["read-tree", &tree]).env("GIT_INDEX_FILE", &lock), UNSAFE)?;
            Vec::new()
        } else {
            return Err("The Git index is missing. Check the repository in Git.".into());
        };
        if before != self.unselected_entries(&lock, &paths)? {
            return Err(UNSAFE.into());
        }
        run(
            git(&["diff", "--quiet", "--cached", "--no-renames", &tree, "--"])
                .args(&paths)
                .env("GIT_INDEX_FILE", &lock),
            UNSAFE,
        )?;
        let branch = format!("refs/heads/{}", revision.branch);
        let log = format!("commit: {}", message.lines().next().unwrap_or_default());
        run(
            &mut git(&["update-ref", "-m", &log, &branch, &commit, revision.head.as_deref().unwrap_or("")]),
            STALE,
        )?;
        lock.persist(&index).map_err(|_| {
            format!(
                "Created commit {commit}, but the index couldn’t be updated. Check Git status before continuing."
            )
        })?;
        Ok(commit)
    }

    fn unselected_entries(&self, index: &Path, selected: &BTreeSet<String>) -> Result<Vec<u8>> {
        let raw = run(self.git(&["ls-files", "--stage", "-z"]).env("GIT_INDEX_FILE", index), UNSAFE)?;
        let mut other = Vec::new();
        for entry in raw.split_inclusive(|b| *b == 0) {
            let name = entry.splitn(2, |b| *b == b'\t').nth(1).ok_or(UNSAFE)?;
            let path = name.strip_suffix(&[0]).ok_or(UNSAFE)?;
            if !std::str::from_utf8(path).is_ok_and(|path| selected.contains(path)) {
                other.extend_from_slice(entry);
            }
        }
        Ok(other)
    }
}
