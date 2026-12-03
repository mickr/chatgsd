import type { Editor } from "@tiptap/core";
import { parseDocument } from "./documentTools";
import type { ExternalSource, Moment } from "./ui/externalSource";

/** The source as a Markdown link, or its plain name when it has no address. */
export function sourceLink(source: ExternalSource) {
  const name = [source.key, source.title].filter(Boolean).join(" ").replace(/[[\]]/g, "");
  // Spaces, brackets and angle brackets would end the link early in Markdown.
  const url = source.url?.replace(/[\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  return url ? `[${name}](${url})` : name;
}

const LABELS: Partial<Record<Moment["kind"], string>> = {
  decision: "Decision",
  question: "Open question",
  risk: "Risk",
};

/** One moment as Markdown, carrying where it came from. `quoted` is false when its quote can't be vouched for. */
export function momentMarkdown(source: ExternalSource, moment: Moment, quoted: boolean) {
  const from = sourceLink(source);
  if (moment.kind === "quote" && moment.quote && quoted) {
    const who = [moment.speaker, from, moment.at].filter(Boolean).join(", ");
    return `${moment.quote.split("\n").map((line) => `> ${line}`).join("\n")}\n>\n> — ${who}`;
  }
  return momentLine(moment, from);
}

function momentLine(moment: Moment, from?: string) {
  const owner = moment.owner ? ` (${moment.owner})` : "";
  const label = LABELS[moment.kind];
  const body = `${label ? `**${label}:** ` : ""}${moment.text}${owner}${from ? ` · ${from}` : ""}`;
  return moment.kind === "action" ? `- [ ] ${body}` : `- ${body}`;
}

/** Every moment of the given kinds as one list, with the source named once beneath it. */
export function momentsMarkdown(source: ExternalSource, kinds: Moment["kind"][]) {
  const lines = source.moments.filter((m) => kinds.includes(m.kind)).map((m) => momentLine(m));
  return lines.length ? `${lines.join("\n")}\n\nFrom ${sourceLink(source)}` : "";
}

/**
 * Puts Markdown into the note after the block the writer was last in (or the
 * selection attached to the panel), as one ordinary edit Undo takes back.
 * Returns where it went.
 */
export function insertIntoNote(editor: Editor, markdown: string, after: { to: number } | null) {
  const { state } = editor;
  const at = Math.min(after?.to ?? state.selection.to, state.doc.content.size);
  const $at = state.doc.resolve(at);
  const pos = $at.depth ? $at.after(1) : state.doc.content.size;
  const content = parseDocument(editor, markdown).content;
  editor.view.dispatch(state.tr.insert(pos, content));
  return pos;
}
