// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { onFlushProjectSave } from "../../lib/projectSave";
import { ProjectGitDialog } from "./ProjectGitDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../agent/ChangeDiff", () => ({
  ChangeDiff: ({ before, after }: { before: string; after: string }) => (
    <div>
      {before} → {after}
    </div>
  ),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const repo = { id: "book", label: "manual" };
const folder = { label: repo.label, path: "/work/manual", missing: false, repository: true };
const change = { path: "docs/intro.md", kind: "Modified", fingerprint: "reviewed", blocked: null };
const revision = { branch: "main", head: "abcd" };
const status = {
  revision,
  remote: "origin",
  pushError: null,
  changes: [
    change,
    { ...change, path: "notes.md", kind: "New" },
    { ...change, path: "draft.md", blocked: "Partially staged." },
  ],
};
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === text)!;
const click = (el: HTMLElement) => act(async () => el.click());
const checkbox = (file: string) => document.querySelector<HTMLInputElement>(`[aria-label="${file}"]`)!;
const commitMessage = () => document.querySelector<HTMLInputElement>('[aria-label="Commit message"]')!;
let root: Root;
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  act(() => root.unmount());
  document.body.replaceChildren();
});

async function render() {
  await act(async () =>
    root.render(<ProjectGitDialog id={repo.id} folder={folder} onClose={vi.fn()} />),
  );
}

async function fill() {
  await click(checkbox(change.path));
  await act(async () => {
    const input = commitMessage();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      " Update intro ",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("commits exactly the selected saved files, then reviews outgoing commits before any push", async () => {
  const saved = vi.fn(async () => {});
  stop = onFlushProjectSave(saved);
  vi.mocked(invoke).mockResolvedValueOnce(status);
  await render();
  expect(saved).toHaveBeenCalledWith(folder.path);
  expect(invoke).toHaveBeenCalledWith("projects_git_status", repo);
  expect(checkbox(change.path).checked).toBe(false);
  expect(checkbox("draft.md").disabled).toBe(true);
  expect(button("Commit selected").disabled).toBe(true);
  await fill();
  const after = { branch: "main", head: "b1234567" };
  vi.mocked(invoke)
    .mockResolvedValueOnce(after.head)
    .mockResolvedValueOnce({ ...status, revision: after, changes: status.changes.slice(1) });
  await click(button("Commit selected"));
  expect(invoke).toHaveBeenNthCalledWith(2, "projects_git_commit", {
    ...repo,
    revision,
    selected: [change],
    message: "Update intro",
  });
  expect(saved).toHaveBeenCalledTimes(3);
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(checkbox("notes.md").checked).toBe(false);
  expect(commitMessage().value).toBe("");
  vi.mocked(invoke).mockResolvedValueOnce({
    remote: "origin",
    branch: "main",
    destination: "github.com/example/manual",
    proof: "review-proof",
    commits: [{ id: after.head, subject: "Update intro", paths: [change.path] }],
  });
  await click(button("Review push"));
  expect(invoke).toHaveBeenLastCalledWith("projects_git_review_push", { ...repo, revision: after });
  expect(document.body.textContent).toContain("Push to origin/main?");
  expect(document.body.textContent).toContain("github.com/example/manual");
  expect(document.body.textContent).toContain(change.path);
  expect(document.body.textContent).not.toContain("notes.md");
  await click(button("Push 1 commit"));
  expect(invoke).toHaveBeenLastCalledWith("projects_git_push", {
    ...repo,
    revision: after,
    proof: "review-proof",
  });
  expect(document.body.textContent).toContain("Pushed to origin/main.");
});

it("waits for pending saves and refuses to commit a stale draft if saving fails", async () => {
  let finish!: () => void;
  const saving = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const flush = vi.fn().mockReturnValueOnce(saving).mockRejectedValueOnce(new Error("Retry the save."));
  stop = onFlushProjectSave(flush);
  vi.mocked(invoke).mockResolvedValueOnce(status);
  await render();
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => finish());
  await fill();
  await click(button("Commit selected"));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Retry the save.");
  expect(commitMessage().value.trim()).toBe("Update intro");
});

it("keeps local commits available without a remote and clears stale selections on refresh", async () => {
  const local = { ...status, remote: null, pushError: "Add a remote in Git." };
  vi.mocked(invoke).mockResolvedValueOnce(local);
  await render();
  await fill();
  expect(button("Review push")).toBeUndefined();
  expect(document.body.textContent).toContain("Add a remote in Git.");
  vi.mocked(invoke).mockRejectedValueOnce("The file changed. Refresh.");
  await click(button("Commit selected"));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("The file changed. Refresh.");
  vi.mocked(invoke).mockResolvedValueOnce(local);
  await click(button("Refresh"));
  expect(checkbox(change.path).checked).toBe(false);
  expect(commitMessage().value.trim()).toBe("Update intro");
});

it("keeps an unsafe outgoing history from reaching push", async () => {
  vi.mocked(invoke)
    .mockResolvedValueOnce({ ...status, changes: [] })
    .mockRejectedValueOnce("Code in earlier commits.");
  await render();
  await click(button("Review push"));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Code in earlier commits.");
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(button("Push 1 commit")).toBeUndefined();
});

it("only requests a file diff on demand and never selects the previewed file", async () => {
  vi.mocked(invoke).mockResolvedValueOnce(status).mockResolvedValueOnce({ before: "Old", after: "New" });
  await render();
  expect(invoke).toHaveBeenCalledTimes(1);
  await click(button("Diff"));
  expect(invoke).toHaveBeenLastCalledWith("projects_git_preview", { ...repo, revision, file: change });
  expect(document.body.textContent).toContain("Old → New");
  expect(checkbox(change.path).checked).toBe(false);
  await click(button("Hide diff"));
  expect(document.body.textContent).not.toContain("Old → New");
});
