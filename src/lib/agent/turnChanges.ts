import { diffIndices } from "node-diff3";
import type { FileEdit } from "../../services/agent";

export interface NoteChange {
  noteTitle: string;
  hunks: Array<{ before: string[]; after: string[]; line?: number }>;
  /** Set when the engine changed a file outside the notes with its own tools. */
  file?: string;
}

/** Compare only the synchronous agent operation, never the whole user/agent turn. */
export function documentChange(noteTitle: string, before: string, after: string): NoteChange {
  return {
    noteTitle,
    hunks: diffIndices(before.split("\n"), after.split("\n")).map((diff) => ({
      before: diff.buffer1Content,
      after: diff.buffer2Content,
      line: diff.buffer1[0] + 1,
    })),
  };
}

/** Disk edits are exact replacements; only call this after a successful write. */
export function noteEditChange(input: unknown): NoteChange | null {
  if (!input || typeof input !== "object") return null;
  const { id, edits } = input as Record<string, unknown>;
  if (typeof id !== "string" || !Array.isArray(edits)) return null;
  const hunks: NoteChange["hunks"] = [];
  for (const edit of edits) {
    if (!edit || typeof edit.old_text !== "string" || typeof edit.new_text !== "string") return null;
    if (edit.old_text !== edit.new_text) hunks.push({
      before: edit.old_text ? edit.old_text.split("\n") : [],
      after: edit.new_text ? edit.new_text.split("\n") : [],
    });
  }
  return hunks.length ? { noteTitle: id, hunks } : null;
}

const lines = (text: string) => (text ? text.replace(/\n$/, "").split("\n") : []);

/** A file an engine changed, in the same hunks as a note change. */
export function fileChange(path: string, edit: FileEdit): NoteChange {
  if (edit.format === "text")
    return { ...documentChange(path, edit.before ?? "", edit.after), noteTitle: path, file: path };
  if (edit.kind !== "update") {
    const text = lines(edit.diff);
    return {
      noteTitle: path,
      file: path,
      hunks: [edit.kind === "add" ? { before: [], after: text, line: 1 } : { before: text, after: [], line: 1 }],
    };
  }
  // A unified diff: each run of removed and added lines is a hunk at its old line number.
  const hunks: NoteChange["hunks"] = [];
  let line = 0;
  let open: NoteChange["hunks"][number] | null = null;
  for (const row of edit.diff.split("\n")) {
    const header = /^@@ -(\d+)/.exec(row);
    if (header) {
      line = Number(header[1]);
      open = null;
    } else if (row.startsWith("-") && !row.startsWith("---")) {
      if (!open) hunks.push((open = { before: [], after: [], line }));
      open.before.push(row.slice(1));
      line += 1;
    } else if (row.startsWith("+") && !row.startsWith("+++")) {
      if (!open) hunks.push((open = { before: [], after: [], line }));
      open.after.push(row.slice(1));
    } else if (row.startsWith(" ")) {
      open = null;
      line += 1;
    }
  }
  return { noteTitle: path, file: path, hunks };
}
