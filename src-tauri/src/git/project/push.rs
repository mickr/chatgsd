use super::*;

const CHANGED: &str = "The branch or remote changed. Refresh and review the push again.";
const DIVERGED: &str = "The remote has different commits. Update this branch in Git, then refresh.";
const MIXED: &str = "This push would include a merge or changes outside the project’s Markdown files. Handle those commits in Git first.";

pub(super) struct Remote {
    pub(super) name: String,
    url: String,
}

#[derive(Debug, Serialize)]
pub struct PushPlan {
    remote: String,
    branch: String,
    destination: Option<String>,
    pub(super) commits: Vec<Outgoing>,
    pub(super) proof: String,
    #[serde(skip)]
    base: String,
    #[serde(skip)]
    url: String,
}

/// Show the GitHub owner and repository on the final confirmation. Never
/// send a remote URL containing credentials or query parameters to the UI.
fn destination(url: &str) -> Option<String> {
    if Path::new(url).is_absolute() {
        return Some(url.to_owned());
    }
    let parsed = url::Url::parse(url).ok();
    let path = if let Some(path) = url.strip_prefix("git@github.com:") {
        path
    } else {
        let parsed = parsed.as_ref()?;
        let host = parsed.host_str()?;
        if host != "github.com" {
            return Some(host.to_owned());
        }
        parsed.path().trim_start_matches('/')
    };
    let path = path.trim_end_matches('/');
    let display = format!("github.com/{}", path.strip_suffix(".git").unwrap_or(path));
    github_source(&format!("https://{display}")).ok()?;
    Some(display)
}

#[derive(Debug, Serialize)]
pub(super) struct Outgoing {
    id: String,
    subject: String,
    pub(super) paths: Vec<String>,
}

// The hook checkout has a detached HEAD. Resolving the remote by name
// there can silently select a different URL (includeIf.onbranch). Bind one
// temporary remote to the reviewed destination without saving its URL or
// exposing credentials in the command line. An explicit pushurl also rules
// out an additional pushInsteadOf rewrite.
fn pinned(mut cmd: Command, alias: &str, url: &str) -> Command {
    cmd.env("CHATGSD_GIT_DESTINATION", url)
        .arg(format!("--config-env=remote.{alias}.url=CHATGSD_GIT_DESTINATION"))
        .arg(format!("--config-env=remote.{alias}.pushurl=CHATGSD_GIT_DESTINATION"));
    cmd
}

impl Repo {
    fn config(&self, key: &str) -> Result<Option<String>> {
        let answer = output(&mut self.git(&["config", "--get", key]))?;
        match answer.status.code() {
            Some(0) => Ok(Some(String::from_utf8_lossy(&answer.stdout).trim_end().to_owned())),
            Some(1) => Ok(None),
            _ => Err("Couldn’t read the repository’s Git settings.".into()),
        }
    }

    pub(super) fn remote(&self, branch: &str) -> Result<Remote> {
        // Match Git's push destination, but never let a default refspec
        // choose additional branches or tags.
        let configured = self
            .config(&format!("branch.{branch}.pushRemote"))?
            .or(self.config("remote.pushDefault")?)
            .or(self.config(&format!("branch.{branch}.remote"))?);
        let name = if let Some(name) = configured {
            name
        } else {
            let remotes = line(&mut self.git(&["remote"]), "Couldn’t list the Git remotes.")?;
            if remotes.lines().count() == 1 {
                remotes
            } else {
                "origin".into()
            }
        };
        if name == "." || name.starts_with('-') || name.is_empty() || name.chars().any(char::is_whitespace) {
            return Err("Set a push remote for this branch in Git.".into());
        }
        let urls = line(
            &mut self.git(&["remote", "get-url", "--push", "--all", &name]),
            "To push, set up a remote for this repository in Git.",
        )?;
        let mirror = output(&mut self.git(&["config", "--bool", "--get", &format!("remote.{name}.mirror")]))?;
        if urls.is_empty()
            || urls.lines().count() != 1
            || !(mirror.status.code() == Some(1) || (mirror.status.success() && mirror.stdout == b"false\n"))
        {
            return Err("Push requires one destination and a non-mirror remote.".into());
        }
        // Git resolves relative filesystem remotes against the original
        // checkout. Review and push must agree even from a temporary tree.
        let url = if !urls.contains(':') && !Path::new(&urls).is_absolute() {
            self.root
                .join(&urls)
                .canonicalize()
                .map_err(|_| "The local Git remote couldn’t be found.")?
                .to_str()
                .ok_or("The remote path can’t be read.")?
                .to_owned()
        } else {
            urls
        };
        Ok(Remote { name, url })
    }

    pub fn review_push(&self, revision: &Revision, ignored: &[String]) -> Result<PushPlan> {
        if self.revision()? != *revision {
            return Err(CHANGED.into());
        }
        if self.common.join("info/grafts").try_exists().unwrap_or(true) {
            return Err("This repository has local history grafts. Review and push it in Git.".into());
        }
        let head = revision.head.as_deref().ok_or("Make a commit before pushing.")?;
        let remote = self.remote(&revision.branch)?;
        let target = format!("refs/heads/{}", revision.branch);
        // A remote-tracking ref can be stale or refer to a different fetch
        // URL. Ask the actual push destination, without pulling or fetching.
        let alias = format!("chatgsd-{}", uuid::Uuid::new_v4());
        let query = || pinned(self.git(&[]), &alias, &remote.url);
        if line(query().args(["ls-remote", "--get-url", "--", &alias]), CHANGED)? != remote.url {
            return Err(CHANGED.into());
        }
        let live = line(
            query().args(["ls-remote", "--refs", "--heads", "--", &alias]),
            "Couldn’t check the remote. Check your connection and Git access, then retry.",
        )?;
        let mut base = "";
        let mut published = std::collections::HashSet::new();
        for entry in live.lines() {
            let (id, reference) = entry.split_once('\t').ok_or(CHANGED)?;
            if !reference.starts_with("refs/heads/")
                || id.len() != head.len()
                || !id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(CHANGED.into());
            }
            if reference == target {
                base = id;
            }
            published.insert(id);
        }
        if !base.is_empty() {
            run(&mut self.git(&["merge-base", "--is-ancestor", base, head]), DIVERGED)?;
        }
        let mut commits = Vec::new();
        let mut id = head.to_owned();
        // A new docs branch can start at an already published branch tip.
        // Its target lease stays empty, so we can only create the branch.
        while id != base && !(base.is_empty() && published.contains(id.as_str())) {
            if id.is_empty() {
                return Err(DIVERGED.into());
            }
            // Read the actual parent stored in the object. A log walk can
            // instead report a local graft, replacement or shallow boundary.
            let object = run(&mut self.git(&["cat-file", "commit", &id]), DIVERGED)?;
            let text = String::from_utf8_lossy(&object);
            let (headers, message) = text.split_once("\n\n").ok_or(MIXED)?;
            let mut parents = headers.lines().filter_map(|line| line.strip_prefix("parent "));
            let parent = parents.next().unwrap_or("");
            if parents.next().is_some()
                || (!parent.is_empty()
                    && (parent.len() != head.len() || !parent.bytes().all(|b| b.is_ascii_hexdigit())))
            {
                return Err(MIXED.into());
            }
            // A final tree diff misses unrelated edits later reverted. Check
            // every commit, including the root when creating a new branch.
            let mut diff = self.git(&[
                "diff-tree",
                "-r",
                "--no-commit-id",
                "--raw",
                "-z",
                "--no-renames",
                "--ignore-submodules=none",
            ]);
            if parent.is_empty() {
                diff.arg("--root");
            } else {
                diff.arg(parent);
            }
            let raw = run(diff.arg(&id).arg("--"), MIXED)?;
            let paths = commit::markdown_paths(&raw, ignored).map_err(|_| MIXED)?;
            if paths.is_empty() {
                return Err(MIXED.into());
            }
            let subject = message.lines().next().unwrap_or("").chars().take(200).collect();
            commits.push(Outgoing { id, subject, paths: paths.into_iter().collect() });
            id = parent.to_owned();
        }
        let proof = digest([&remote.name, &remote.url, &target, base, head, &id].join("\0").as_bytes());
        Ok(PushPlan {
            remote: remote.name,
            branch: revision.branch.clone(),
            destination: destination(&remote.url),
            commits,
            proof,
            base: base.to_owned(),
            url: remote.url,
        })
    }

    pub fn push(&self, revision: &Revision, proof: &str, ignored: &[String]) -> Result<()> {
        let plan = self.review_push(revision, ignored)?;
        if plan.proof != proof || plan.commits.is_empty() {
            return Err(CHANGED.into());
        }
        let target = format!("refs/heads/{}", plan.branch);
        let head = &plan.commits[0].id;
        // review_push proves a linear fast-forward all the way to the live
        // base. The exact lease also rejects a remote *rewind* after review,
        // which a plain fast-forward push could otherwise silently republish.
        let isolated = checkout::Checkout::new(self, revision)?;
        isolated.prepare_hooks(&["pre-push", "post-index-change", "reference-transaction"])?;
        let alias = format!("chatgsd-{}", uuid::Uuid::new_v4());
        let destination = || pinned(isolated.git(&[]), &alias, &plan.url);
        if line(destination().args(["ls-remote", "--get-url", "--", &alias]), CHANGED)? != plan.url {
            return Err(CHANGED.into());
        }
        let mut push = destination();
        // Preserve normal tracking for the conventional fetch mapping only.
        let mapping = format!("+refs/heads/*:refs/remotes/{}/*", plan.remote);
        if self.config(&format!("remote.{}.fetch", plan.remote))?.as_deref() == Some(&mapping) {
            push.arg("-c")
                .arg(format!("remote.{alias}.fetch={target}:refs/remotes/{}/{}", plan.remote, plan.branch));
        }
        run(
            push.args([
                "push",
                "--porcelain",
                "--no-follow-tags",
                "--recurse-submodules=no",
                &format!("--force-with-lease={target}:{}", plan.base),
                "--",
                &alias,
                &format!("{head}^{{commit}}:{target}"),
            ]),
            "Git didn’t confirm the push. Check your access and branch rules, then review the remote again.",
        )?;
        Ok(())
    }
}

#[test]
fn destination_never_displays_credentials_or_queries() {
    for remote in [
        "git@github.com:example/docs.git",
        "ssh://git@github.com/example/docs",
        "https://user:example@github.com/example/docs.git?ref=ignored",
    ] {
        assert_eq!(destination(remote).as_deref(), Some("github.com/example/docs"));
    }
    assert_eq!(destination("https://user:example@git.example.org/private").as_deref(), Some("git.example.org"));
}
