import { useCallback, useEffect, useMemo, useState } from "react";
import { flushProjectSave } from "../../lib/projectSave";
import { shortPath } from "../../lib/projectTree";
import { errorMessage } from "../../services/agent";
import * as git from "../../services/projectGit";
import type { ProjectFolder } from "../../services/projects";
import { ChangeDiff } from "../agent/ChangeDiff";
import { ArrowUpIcon, GitBranchIcon, GitCommitIcon, RefreshCwIcon, SpinnerIcon } from "../icons";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
} from "../ui";

interface Props {
  id: string;
  folder: ProjectFolder;
  onClose: () => void;
}

function FilePreview({
  repo,
  revision,
  file,
}: {
  repo: git.Repository;
  revision: git.Revision;
  file: git.MarkdownChange;
}) {
  const [result, setResult] = useState<{ before: string; after: string } | string | null>(null);
  useEffect(() => {
    let active = true;
    git
      .preview(repo, revision, file)
      .then((preview) => {
        if (active) setResult(preview);
      })
      .catch((error) => {
        if (active) setResult(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [repo, revision, file]);
  if (typeof result === "string" || !result) {
    return <p className="px-3 pb-2 text-xs text-text-muted">{result ?? "Reading changes…"}</p>;
  }
  if (result.before === result.after) {
    return <p className="px-3 pb-2 text-xs text-text-muted">No text differences.</p>;
  }
  return <ChangeDiff name={file.path} before={result.before} after={result.after} wholeFile />;
}

export function ProjectGitDialog({ id, folder, onClose }: Props) {
  const repo = useMemo(() => ({ id, label: folder.label }), [id, folder.label]);
  const [status, setStatus] = useState<git.RepositoryStatus | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [preview, setPreview] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [plan, setPlan] = useState<git.PushPlan | null>(null);
  const [pending, setPending] = useState("Reading changes…");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const writing = pending === "Committing…" || pending === "Pushing…";

  const refresh = useCallback(async () => {
    setPending("Reading changes…");
    setError("");
    setPlan(null);
    setSelected(new Set());
    setPreview(null);
    setStatus(null);
    try {
      await flushProjectSave(folder.path);
      setStatus(await git.status(repo));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  }, [repo, folder.path]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function commit() {
    if (!status || pending || !message.trim() || !selected.size) return;
    setPending("Committing…");
    setError("");
    setNotice("");
    try {
      await flushProjectSave(folder.path);
      const files = status.changes.filter((change) => !change.blocked && selected.has(change.path));
      const oid = await git.commit(repo, status.revision, files, message.trim());
      setNotice(`Committed ${oid.slice(0, 7)} locally.`);
      setMessage("");
      await refresh();
    } catch (reason) {
      setError(errorMessage(reason));
      setPending("");
    }
  }

  async function reviewPush() {
    if (!status || pending) return;
    setPending("Checking remote…");
    setError("");
    setNotice("");
    try {
      const review = await git.reviewPush(repo, status.revision);
      if (review.commits.length) setPlan(review);
      else setNotice(`${review.remote}/${review.branch} is up to date.`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  }

  async function push() {
    if (!status || !plan || pending) return;
    setPending("Pushing…");
    setError("");
    try {
      await git.push(repo, status.revision, plan.proof);
      setNotice(`Pushed to ${plan.remote}/${plan.branch}.`);
      setPlan(null);
    } catch (reason) {
      setError(errorMessage(reason));
      setPlan(null);
    } finally {
      setPending("");
    }
  }

  const changes = status?.changes ?? [];
  return (
    <AlertDialog open onOpenChange={(open) => !open && !writing && onClose()}>
      <AlertDialogContent className="max-h-[90vh] max-w-lg overflow-y-auto text-text">
        <AlertDialogHeader>
          <div className="flex items-center justify-between gap-3">
            <AlertDialogTitle className="min-w-0 break-words">
              {plan ? `Push to ${plan.remote}/${plan.branch}?` : folder.label}
            </AlertDialogTitle>
            {!plan && (
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0 gap-1.5 text-text-muted"
                disabled={!!pending}
                onClick={() => {
                  setNotice("");
                  void refresh();
                }}
              >
                <RefreshCwIcon className="h-3.5 w-3.5" /> Refresh
              </Button>
            )}
          </div>
          <AlertDialogDescription className="break-words">
            {plan ? (
              <>
                <span className="mb-1 block">{shortPath(plan.destination || folder.path)}</span>
                Only these commits will be pushed. Uncommitted edits stay on this Mac.
              </>
            ) : (
              shortPath(folder.path)
            )}
          </AlertDialogDescription>
          {status && !plan && (
            <div className="flex items-center gap-1.5 pt-1 text-sm">
              <GitBranchIcon className="h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{status.revision.branch}</span>
            </div>
          )}
        </AlertDialogHeader>

        {plan ? (
          <ul className="max-h-[44vh] divide-y divide-border overflow-y-auto rounded-md border border-border">
            {plan.commits.map((change) => (
              <li key={change.id} className="break-words p-3">
                <div className="flex items-baseline gap-2 text-sm font-medium">
                  <code className="text-xs text-text-muted">{change.id.slice(0, 7)}</code>
                  <span className="min-w-0">{change.subject}</span>
                </div>
                {change.paths.map((path) => (
                  <div key={path} className="mt-1 text-xs text-text-muted">
                    {path}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        ) : (
          status && (
            <>
              {changes.length ? (
                <div>
                  <p className="mb-2 text-sm font-medium">Choose Markdown files to commit</p>
                  <div className="max-h-[34vh] divide-y divide-border overflow-y-auto rounded-md border border-border">
                    {changes.map((change) => (
                      <div key={change.path}>
                        <div className="flex items-center gap-2 pr-2 hover:bg-bg-muted">
                          <label
                            className={`flex min-w-0 flex-1 items-start gap-2.5 py-2 pl-3 text-sm ${change.blocked ? "text-text-muted" : "cursor-pointer"}`}
                          >
                            <input
                              type="checkbox"
                              className="mt-1 shrink-0 accent-accent"
                              aria-label={change.path}
                              disabled={!!pending || !!change.blocked}
                              checked={selected.has(change.path)}
                              onChange={(event) => {
                                const next = new Set(selected);
                                if (event.target.checked) next.add(change.path);
                                else next.delete(change.path);
                                setSelected(next);
                              }}
                            />
                            <span className="min-w-0 flex-1 break-words">
                              {change.path}
                              {change.blocked && (
                                <span className="mt-1 block text-xs">{change.blocked}</span>
                              )}
                            </span>
                            <span className="shrink-0 pt-0.5 text-xs text-text-muted">
                              {change.kind}
                            </span>
                          </label>
                          {!change.blocked && (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={!!pending}
                              aria-expanded={preview === change.path}
                              aria-label={`Review changes in ${change.path}`}
                              onClick={() => setPreview(preview === change.path ? null : change.path)}
                            >
                              {preview === change.path ? "Hide diff" : "Diff"}
                            </Button>
                          )}
                        </div>
                        {preview === change.path && (
                          <FilePreview repo={repo} revision={status.revision} file={change} />
                        )}
                      </div>
                    ))}
                  </div>
                  <Input
                    className="mt-3"
                    aria-label="Commit message"
                    placeholder="Commit message"
                    value={message}
                    onChange={(event) => setMessage(event.target.value)}
                    disabled={!!pending}
                  />
                </div>
              ) : (
                <p className="text-sm text-text-muted">No Markdown changes to commit.</p>
              )}
              {status.pushError && <p className="text-xs text-text-muted">{status.pushError}</p>}
            </>
          )
        )}
        {pending && (
          <p role="status" className="flex items-center gap-2 text-sm text-text-muted">
            <SpinnerIcon className="h-4 w-4 animate-spin" />
            {pending}
          </p>
        )}
        {notice && (
          <p role="status" className="break-words text-sm">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="rounded-md bg-bg-muted p-3 text-sm">
            {error}
          </p>
        )}

        <AlertDialogFooter>
          {plan ? (
            <>
              <Button variant="outline" onClick={() => setPlan(null)} disabled={!!pending}>
                Back
              </Button>
              <Button
                variant="primary"
                onClick={() => void push()}
                disabled={!!pending}
                className="gap-1.5"
              >
                <ArrowUpIcon className="h-4 w-4" />
                Push {plan.commits.length} {plan.commits.length === 1 ? "commit" : "commits"}
              </Button>
            </>
          ) : (
            <>
              <AlertDialogCancel disabled={writing} className="mr-auto">
                Close
              </AlertDialogCancel>
              {status?.remote && status.revision.head && (
                <Button
                  variant={changes.length ? "outline" : "primary"}
                  disabled={!!pending}
                  onClick={() => void reviewPush()}
                  className="gap-1.5"
                >
                  <ArrowUpIcon className="h-4 w-4" /> Review push
                </Button>
              )}
              {changes.length > 0 && (
                <Button
                  variant="primary"
                  disabled={!!pending || !selected.size || !message.trim()}
                  onClick={() => void commit()}
                  className="gap-1.5"
                >
                  <GitCommitIcon className="h-4 w-4" /> Commit selected
                </Button>
              )}
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
