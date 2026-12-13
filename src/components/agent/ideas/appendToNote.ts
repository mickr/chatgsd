import type { Editor } from "@tiptap/react";
import { captureRunBinding, executeDocumentTool, releaseRunBinding } from "../../../lib/agent/documentTools";

// Use the normal agent edit path for the typing reveal, caret and one-step undo.
export async function appendToNote(editor: Editor, markdown: string) {
  const binding = captureRunBinding(editor, crypto.randomUUID(), false);
  if (!binding) throw new Error("Reopen the original note.");
  try {
    const result = await executeDocumentTool(editor, binding, "edit_document",
      { edits: [{ old_text: "", new_text: markdown, position: "end" }] });
    if (!result.ok) throw new Error(result.output);
  } finally {
    releaseRunBinding(editor, binding, true);
  }
}
