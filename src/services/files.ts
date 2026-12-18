import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";

/** Subscribe before draining the OS launch request so a cold open cannot be lost. */
export function onDocumentOpen(select: (ids: string[]) => void) {
  let disposed = false;
  const receive = async () => {
    if (disposed) return;
    try {
      const ids = await invoke<string[]>("take_pending_selections");
      if (ids.length) select(ids);
    } catch (error) {
      toast.error(`Couldn't open the document: ${error}`);
    }
  };
  const stop = listen("select-note", receive);
  void stop.then(receive);
  return () => {
    disposed = true;
    void stop.then(unlisten => unlisten());
  };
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
