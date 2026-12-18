import { invoke } from "@tauri-apps/api/core";

export interface LinkedRepository {
  projectId: string;
  path: string;
}

export interface Repository {
  id: string;
  label: string;
}

export interface Revision {
  branch: string;
  head: string | null;
}

export interface MarkdownChange {
  path: string;
  kind: "New" | "Modified" | "Deleted";
  fingerprint: string;
  blocked: string | null;
}

export interface RepositoryStatus {
  revision: Revision;
  changes: MarkdownChange[];
  remote: string | null;
  pushError: string | null;
}

export interface PushPlan {
  remote: string;
  branch: string;
  destination: string | null;
  commits: { id: string; subject: string; paths: string[] }[];
  proof: string;
}

/** path is an existing working tree, or the chosen parent of a new GitHub clone. */
export const addRepository = (id: string | null, path: string, url: string | null) =>
  invoke<LinkedRepository>("projects_add_repository", { id, path, url });

export const status = (repo: Repository) => invoke<RepositoryStatus>("projects_git_status", { ...repo });

export const preview = (repo: Repository, revision: Revision, file: MarkdownChange) =>
  invoke<{ before: string; after: string }>("projects_git_preview", { ...repo, revision, file });

export const commit = (
  repo: Repository,
  revision: Revision,
  selected: MarkdownChange[],
  message: string,
) => invoke<string>("projects_git_commit", { ...repo, revision, selected, message });

export const reviewPush = (repo: Repository, revision: Revision) =>
  invoke<PushPlan>("projects_git_review_push", { ...repo, revision });

export const push = (repo: Repository, revision: Revision, proof: string) =>
  invoke<void>("projects_git_push", { ...repo, revision, proof });
