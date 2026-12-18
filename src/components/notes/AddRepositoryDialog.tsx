import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { errorMessage } from "../../services/agent";
import { addRepository, type LinkedRepository } from "../../services/projectGit";
import type { Project } from "../../services/projects";
import { FolderIcon, GithubIcon, SpinnerIcon } from "../icons";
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
  project: Project | null;
  onAdded: (link: LinkedRepository) => void;
  onClose: () => void;
}

export function AddRepositoryDialog({ project, onAdded, onClose }: Props) {
  const [url, setUrl] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");

  async function choose(source: string | null) {
    if (pending) return;
    setError("");
    setPending("Choosing folder…");
    try {
      const path = await open({
        multiple: false,
        directory: true,
        title: source ? "Choose where to clone the repository" : "Open a local Git repository",
      });
      if (!path) return;
      setPending(source ? "Cloning repository…" : "Opening repository…");
      onAdded(await addRepository(project?.id ?? null, path, source));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <AlertDialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          document.getElementById("local-repository")?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            {project ? `Add a repository to ${project.name}` : "Add a repository"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            Edit Markdown files in place. You choose which files to commit and when to push.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Button
          id="local-repository"
          variant="outline"
          size="lg"
          className="gap-2"
          disabled={!!pending}
          onClick={() => void choose(null)}
        >
          <FolderIcon className="h-4 w-4" />
          Open local repository…
        </Button>
        <div className="border-t border-border pt-4">
          <label
            htmlFor="github-repository"
            className="flex items-center gap-2 text-sm font-medium text-text"
          >
            <GithubIcon className="h-4 w-4" /> Clone from GitHub
          </label>
          <Input
            id="github-repository"
            autoComplete="off"
            spellCheck={false}
            className="mt-2"
            placeholder="https://github.com/owner/repository"
            disabled={!!pending}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && url.trim()) {
                event.preventDefault();
                void choose(url.trim());
              }
            }}
          />
          <p className="mt-2 text-xs text-text-muted">
            Paste an HTTPS or SSH URL, then choose a folder for the clone. ChatGSD uses your Git
            credentials.
          </p>
        </div>
        {error && (
          <p role="alert" className="text-sm text-text">
            {error}
          </p>
        )}
        <AlertDialogFooter className="items-center">
          {pending && (
            <span role="status" className="mr-auto flex items-center gap-1.5 text-sm text-text-muted">
              <SpinnerIcon className="h-4 w-4 animate-spin" />
              {pending}
            </span>
          )}
          <AlertDialogCancel disabled={!!pending}>Cancel</AlertDialogCancel>
          <Button
            variant="primary"
            disabled={!!pending || !url.trim()}
            onClick={() => void choose(url.trim())}
          >
            Clone to…
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
