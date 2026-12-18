import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** A folder linked into a project from anywhere on this Mac. */
export interface ProjectFolder {
  /** Names the folder in file IDs; unique within its project. */
  label: string;
  path: string;
  /** Moved, deleted, or on a disconnected drive. */
  missing: boolean;
  /** The linked folder is a Git working tree, including linked worktrees. */
  repository?: boolean;
}
/** A named collection of linked folders. */
export interface Project {
  id: string;
  name: string;
  folders: ProjectFolder[];
}
export interface ProjectFile {
  /** Relative file ID. Ordinary .md files omit their extension. */
  id: string;
  /** Seconds since the Unix epoch. */
  modified: number;
}
/** What a linked folder holds, as the sidebar lists it. */
export interface FolderContents {
  files: ProjectFile[];
  /** Subfolder paths relative to the linked folder, empty ones included. */
  folders: string[];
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
export const removeFolder = (id: string, label: string) =>
  invoke<void>("projects_remove_folder", { id, label });
export const folderContents = (id: string, label: string) =>
  invoke<FolderContents>("projects_folder_contents", { id, label });
/** Creates a note in a linked folder or one of its subfolders; resolves to its `project:` ID. */
export const createNote = (id: string, label: string, folder: string) =>
  invoke<string>("projects_create_note", { id, label, folder });
/** Copies markdown files into a linked folder or one of its subfolders; resolves to their `project:` IDs. */
export const addFiles = (id: string, label: string, folder: string, paths: string[]) =>
  invoke<string[]>("projects_add_files", { id, label, folder, paths });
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
/** Opens a project file in the main editor. */
export const openFile = (id: string) => invoke<void>("projects_open_file", { id });

export const onProjectsChanged = (handler: (projects: Project[]) => void) =>
  listen<Project[]>("projects:changed", ({ payload }) => handler(payload));
