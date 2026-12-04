import type { ReferenceToken, ResolvedReference, SemanticMatch } from "../../services/semantic";
import { REFERENCE_READ, type AttachedContext, type ContextRead } from "./context";
import { lineBadge } from "../passage";

/**
 * `@` references in the composer. Typing `@` opens a search; picking a passage
 * strips the typed `@…` from the draft and adds a reference pill naming that
 * exact file and line range.
 */

/** The `@…` being typed: from the `@` to the caret. */
export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

/** A search stops being one at this length, when the writer has moved on to prose. */
const MAX_QUERY_CHARS = 60;
const MAX_QUERY_WORDS = 6;
/** What may come right before an `@` that starts a reference (not an email address). */
const OPENS = /[\s(["']/;

/**
 * The reference being typed at `caret`, or null. It starts at an `@` that
 * opens the text or follows a space or bracket, and runs to the caret on one
 * line, a few words at most. `dismissedAt` is an `@` the writer closed the
 * menu on with Escape.
 */
export function mentionQuery(text: string, caret: number, dismissedAt: number | null): MentionTrigger | null {
  if (caret <= 0) return null;
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const at = text.lastIndexOf("@", caret - 1);
  if (at < lineStart || at === dismissedAt) return null;
  if (at > 0 && !OPENS.test(text[at - 1])) return null;
  const query = text.slice(at + 1, caret);
  if (/^\s/.test(query) || query.length > MAX_QUERY_CHARS) return null;
  if (query.split(/\s+/).filter(Boolean).length > MAX_QUERY_WORDS) return null;
  return { start: at, end: caret, query };
}

/** Text safe inside a token: no brackets, `#` or line breaks. */
const clean = (text: string) => text.replace(/[[\]#\r\n]+/g, " ").replace(/\s+/g, " ").trim();

/** What a token calls the file: its title, after its project's name for a project file. */
export function mentionLabel(match: Pick<SemanticMatch, "title" | "source" | "projectName">): string {
  const title = clean(match.title) || "Untitled";
  return match.source === "project" && match.projectName ? `${clean(match.projectName)}/${title}` : title;
}

/** Lines as a token writes them: `L12-L19`, or `L12` for one line. */
const lineText = (start: number, end: number) => (end > start ? `L${start}-L${end}` : `L${start}`);

export const formatToken = (label: string, startLine: number, endLine: number) => `@[${label}#${lineText(startLine, endLine)}]`;

export const sameReference = (a: Pick<ReferenceToken, "docId" | "startLine" | "endLine">, b: Pick<ReferenceToken, "docId" | "startLine" | "endLine">) =>
  a.docId === b.docId && a.startLine === b.startLine && a.endLine === b.endLine;

/** The reference token metadata for `match`. */
export function referenceFor(match: SemanticMatch): ReferenceToken {
  return {
    token: formatToken(mentionLabel(match), match.startLine, match.endLine),
    docId: match.docId,
    title: match.title,
    section: match.section,
    startLine: match.startLine,
    endLine: match.endLine,
    anchor: match.anchor || null,
  };
}

/** `text` without `[start, end)`, closing the double or leading space it would leave. */
export function stripMentionTrigger(text: string, trigger: Pick<MentionTrigger, "start" | "end">): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const spare = (before === "" || before.endsWith(" ")) && after.startsWith(" ");
  return { text: before + (spare ? after.slice(1) : after), caret: trigger.start };
}

/** Adds `match` to `picked` (unless already present) and removes the `@…` trigger from `text`. */
export function pickMention(text: string, trigger: MentionTrigger, match: SemanticMatch, picked: readonly ReferenceToken[]) {
  const reference = referenceFor(match);
  const stripped = stripMentionTrigger(text, trigger);
  const mentions = picked.some((item) => sameReference(item, reference)) ? [...picked] : [...picked, reference];
  return { text: stripped.text, caret: stripped.caret, reference, mentions };
}

/** The read the app made for one reference, as the agent and the panel record it. */
export function referenceRead(r: ResolvedReference): ContextRead {
  return {
    input: {
      server: r.source === "project" ? "Projects" : "Notes",
      tool: REFERENCE_READ,
      arguments: { token: r.token, ids: [r.docId], path: r.docId, start_line: r.startLine, end_line: r.endLine },
    },
    output: `## ${r.title}\nID: ${r.docId}${r.section ? `\nSection: ${r.section}` : ""}\nLines ${r.startLine}-${r.endLine} of ${r.totalLines}\n\n${r.exactExcerpt}`,
  };
}

/** Fallback brief when a picked reference could not be pre-read on send. */
export function unverifiedReferenceAttached(token: ReferenceToken): AttachedContext {
  const isProject = token.docId.startsWith("project:");
  const kind = isProject ? "project file" : "note";
  const title = token.title ?? token.docId;
  const where = token.section ? `, section ${JSON.stringify(token.section)}` : "";
  return {
    kind: "document",
    noun: lineBadge(token.startLine, token.endLine),
    title: token.section ? `${title} › ${token.section}` : title,
    key: null,
    source: isProject ? "Projects" : "Notes",
    brief: `The writer referenced lines ${token.startLine}-${token.endLine} of the ${kind} ${JSON.stringify(title)}, ID ${token.docId}${where} (${token.token}). ` +
      `Read those exact lines first with resolve_reference (token ${JSON.stringify(token.token)} or id ${JSON.stringify(token.docId)}, start_line ${token.startLine}, end_line ${token.endLine}) or read_notes.`,
  };
}

/**
 * Resolved references as what goes with the message: a chip and a brief for
 * each, and the exact lines the app read, so the agent works from them and a
 * citation of those lines can be checked against the read.
 */
export function resolvedReferencesToContext(resolved: ResolvedReference[]): { attached: AttachedContext[]; reads: ContextRead[] } {
  const attached = resolved.map((r): AttachedContext => {
    const kind = r.source === "project" ? "project file" : "note";
    const where = r.section ? `, section ${JSON.stringify(r.section)}` : "";
    const moved = r.relocated ? " It moved since the writer picked it; these are its lines now." : "";
    return {
      kind: "document",
      noun: lineBadge(r.startLine, r.endLine),
      title: r.section ? `${r.title} › ${r.section}` : r.title,
      key: null,
      source: r.source === "project" ? "Projects" : "Notes",
      brief: `The writer referenced lines ${r.startLine}-${r.endLine} (of ${r.totalLines}) of the ${kind} ${JSON.stringify(r.title)}, ID ${r.docId}${where} (${r.token}).${moved} ` +
        `Its exact lines are below. For the lines around it, call read_notes with ids [${JSON.stringify(r.docId)}] and start_line and end_line, or resolve_reference with the token.`,
    };
  });
  return { attached, reads: resolved.map(referenceRead) };
}
