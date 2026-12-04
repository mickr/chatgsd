import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type RemoteSyncStatus =
  | "idle"
  | "syncing"
  | "synced"
  | "needs_auth"
  | "conflict"
  | "error";

/** Sync state for a project folder backed by a WebDAV server. */
export interface RemoteFolder {
  id: string;
  url: string;
  status: RemoteSyncStatus;
  detail: string | null;
  lastSynced: number | null;
}

/** A folder linked into a project from anywhere on this Mac. */
export interface ProjectFolder {
  /** Names the folder in file IDs; unique within its project. */
  label: string;
  path: string;
  /** Moved, deleted, or on a disconnected drive. */
  missing: boolean;
  /** Present when this folder mirrors a remote WebDAV source. */
  remote?: RemoteFolder;
}
/** A named collection of linked folders. */
export interface Project {
  id: string;
  name: string;
  folders: ProjectFolder[];
}
export interface ProjectFile {
  /** Path relative to the linked folder, without `.md`. */
  id: string;
  /** Seconds since the Unix epoch. */
  modified: number;
}

const ID_PREFIX = "project:";

/** Whether an ID the agent gave names a project file rather than a note. */
export const isProjectFileId = (id: string) => id.startsWith(ID_PREFIX);

/** The ID the agent and `openFile` use for a file in a linked folder. */
export const projectFileId = (project: Project, folder: ProjectFolder, file: string) =>
  `${ID_PREFIX}${project.name}/${folder.label}/${file}`;

export const listProjects = () => invoke<Project[]>("projects_list");
export const createProject = (name: string) => invoke<void>("projects_create", { name });
export const renameProject = (id: string, name: string) =>
  invoke<void>("projects_rename", { id, name });
export const removeProject = (id: string) => invoke<void>("projects_remove", { id });
export const addFolder = (id: string, path: string) =>
  invoke<void>("projects_add_folder", { id, path });
export const addWebDavFolder = (id: string, url: string, label?: string) =>
  invoke<void>("projects_add_webdav_folder", { id, url, label: label ?? null });
export const syncWebDavFolder = (id: string, label: string) =>
  invoke<void>("projects_sync_webdav_folder", { id, label });
export const authorizeWebDavFolder = (id: string, label: string) =>
  invoke<void>("projects_authorize_webdav_folder", { id, label });
export const removeFolder = (id: string, label: string) =>
  invoke<void>("projects_remove_folder", { id, label });
export const folderFiles = (id: string, label: string) =>
  invoke<ProjectFile[]>("projects_folder_files", { id, label });
/** A project file matching a search. */
export interface ProjectHit {
  /** Its `project:` ID. */
  id: string;
  title: string;
  /** Seconds since the Unix epoch. */
  modified: number;
  snippet: string;
  /** The file is a meeting, transcript and all. */
  meeting: boolean;
}
/** Project files matching `query`, best first, or the latest changed for an empty one. */
export const search = (query: string) => invoke<ProjectHit[]>("projects_search", { query });
/** A project file's text, by its `project:` ID. */
export const readFile = (id: string) => invoke<string>("projects_read_file", { id });
/** Opens a project file in its own window. */
export const openFile = (id: string) => invoke<void>("projects_open_file", { id });

export const onProjectsChanged = (handler: (projects: Project[]) => void) =>
  listen<Project[]>("projects:changed", ({ payload }) => handler(payload));
