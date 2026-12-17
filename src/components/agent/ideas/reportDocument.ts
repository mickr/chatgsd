import type { Editor } from "@tiptap/react";
import { serializeDocument, serializeSelection } from "../../../lib/agent/documentTools";
import { draftSource, snapshotTitles, sourceScope, type ReportOptions } from "../../../lib/agent/ideas/chatScope";
import { continueResearch } from "../../../lib/agent/ideas/guided";
import type { Assignment } from "../../../lib/agent/ideas/research";
import { capture, changedPassages, fingerprint, snapshot, type IdeaEntry } from "../../../lib/agent/ideas/sources";
import type { IdeaIntent } from "../../../lib/agent/ideas/types";
import type { WorkspaceProfile } from "../../../lib/agent/workspaceProfile";
import { getWorkspaceProfile } from "../../../services/agent";
import { resolveNoteReferences, type ReferenceToken } from "../../../services/semantic";
import { attachedRange } from "../../editor/AgentChanges";

export type ReportDocument = { editor: Editor; profile: WorkspaceProfile; noteId: string; folder: string };

export function selectionText(editor: Editor) {
  const range = attachedRange(editor);
  if (!range) return "";
  // A paragraph selection made with the keyboard can include empty edge nodes.
  const { content } = editor.state.doc.slice(range.from, range.to);
  let text = serializeSelection(editor, range).trim();
  if (content.firstChild?.type.name === "paragraph" && !content.firstChild.content.size) {
    text = text.replace(/^&nbsp;(?:\s+|$)/, "");
  }
  if (content.lastChild?.type.name === "paragraph" && !content.lastChild.content.size) {
    text = text.replace(/(?:^|\s+)&nbsp;$/, "");
  }
  return text;
}

/** Validate just before the action, even when the report looked current when it opened. */
export async function validateReport(doc: ReportDocument, entry: IdeaEntry) {
  const { editor, profile, folder } = doc;
  const session = editor.storage.scratchDocument.session;
  const draft = editor.state.doc;
  const [scope, changed, hash] = await Promise.all([
    getWorkspaceProfile(folder), changedPassages(entry.sources, profile),
    draftSource(entry) === "none" ? undefined : fingerprint(serializeDocument(editor)),
  ]);
  if (scope.token !== profile.token || editor.isDestroyed || editor.storage.scratchDocument.session !== session) {
    throw new Error("The workspace or document changed. Reopen the report.");
  }
  if (changed.length) throw new Error("A source changed. Reattach the latest copy before using this report.");
  if (draft !== editor.state.doc || (hash !== undefined && hash !== entry.noteHash)) {
    throw new Error("The draft changed. Check the new text before using this report.");
  }
}

export async function prepareReport(
  doc: ReportDocument, question: string, intent: IdeaIntent, options: ReportOptions,
  references: ReferenceToken[], model: string, webAccess: boolean,
): Promise<Assignment> {
  const { editor, profile } = doc;
  const { parent } = options;
  const sources = [...(options.picked ?? parent?.sources ?? [])];
  const selected = selectionText(editor);
  const { draft, web } = sourceScope(question, options, !!selected, intent, sources.length + references.length, !editor.isEmpty);
  const current = !parent && draft === "document" ? serializeDocument(editor) : "";
  if (web && (!profile.research || !webAccess)) {
    throw new Error("Web research is off. Attach a source or enable web access.");
  }
  if (references.length) {
    const resolved = await resolveNoteReferences(references);
    for (const ref of references) {
      const match = resolved.find(m => m.token === ref.token && m.docId === ref.docId);
      if (!match) throw new Error("A reference is unavailable. Reattach it to continue.");
      const source = await snapshot(match);
      if (!sources.some(old => old.id === source.id)) sources.push(source);
    }
  }
  if (!parent && draft !== "none") {
    const text = draft === "selection" ? selected : current;
    if (!text.trim()) throw new Error("The draft is empty. Attach a source or add text first.");
    const source = await capture(profile.token, { kind: "paste", title: snapshotTitles[draft], text });
    if (!sources.some(old => old.id === source.id)) sources.push(source);
  }
  // A follow-up can change the subject completely. Use its words for passage
  // ranking, worker tasks, review, and the report title. A request to continue
  // searching still needs the original question as its target.
  const followUp = parent && intent === "research" && !continueResearch(question);
  const assigned = options.route ?? parent?.research;
  const workers = !assigned && /\b(?:independent(?:ly)?|deep research|thorough|cross-check)\b/i.test(question) ? [
    { model, task: "Find primary evidence for each requirement in the original question." },
    { model, task: "Look for counterexamples. Verify dates, subjects, scope and conditions." },
  ] : undefined;
  return {
    intent, artifact: options.artifact ?? parent?.artifact ?? (intent === "research" ? "research" : "brief"),
    draftSource: draft, sources, parent,
    question: followUp ? question : parent?.idea ?? question,
    direction: parent && !followUp && (intent !== "defend" || parent.intent === "defend") ? question : undefined,
    route: assigned ? { ...assigned, web } : { researcher: model, reviewer: model, web, workers },
  };
}
