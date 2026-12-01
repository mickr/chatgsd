import { invoke } from "@tauri-apps/api/core";
import type { SaveResult } from "./notes";

export interface FileContent {
  path: string;
  content: string;
  title: string;
  modified: number;
}

export async function readFileDirect(path: string): Promise<FileContent> {
  return invoke("read_file_direct", { path });
}

export async function saveFileDirect(
  path: string,
  content: string,
  expectedHash: string | null,
): Promise<SaveResult<FileContent>> {
  return invoke("save_file_direct", { path, content, expectedHash });
}

export async function openFilePreview(path: string): Promise<void> {
  return invoke("open_file_preview", { path });
}

export async function openMarkdownLink(
  href: string,
  basePath?: string | null,
): Promise<void> {
  return invoke("open_markdown_link", { href, basePath: basePath ?? null });
}

export interface ImportedNote {
  id: string;
  title: string;
  preview: string;
  modified: number;
}

export async function importFileToFolder(
  path: string,
): Promise<ImportedNote> {
  return invoke("import_file_to_folder", { path });
}
