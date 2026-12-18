import { isProjectFileId } from "../services/projects";

/** Native standalone IDs are absolute paths on macOS, Linux and Windows. */
export function isStandaloneFile(id: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(id);
}

/** Only relative Notes IDs support folder operations and title-based renames. */
export function isFolderNote(id: string): boolean {
  return !isStandaloneFile(id) && !isProjectFileId(id);
}
