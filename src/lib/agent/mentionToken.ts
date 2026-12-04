import type { ReferenceToken, ResolvedReference, SemanticMatch } from "../../services/semantic";
import { REFERENCE_READ, type AttachedContext, type ContextRead } from "./context";
import { lineBadge } from "../passage";

/**
 * `@` references in the composer. Typing `@` opens a search; picking a passage
 * puts `@[Label#L12-L19]` in the draft, and the draft's registry remembers
 * exactly which file and lines each token names. Tokens edit as one unit.
 */

/** The `@…` being typed: from the `@` to the caret. */
export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

/** Token text → what it names, for one draft. */
export type MentionRegistry = Readonly<Record<string, ReferenceToken>>;

/** A search stops being one at this length, when the writer has moved on to prose. */
const MAX_QUERY_CHARS = 60;
const MAX_QUERY_WORDS = 6;
/** What may come right before an `@` that starts a reference (not an email address). */
const OPENS = /[\s(["']/;
const TOKEN = /@\[([^\]\n]+)#L(\d+)(?:-L?(\d+))?\]/g;

interface Span {
  start: number;
  end: number;
  text: string;
  label: string;
  startLine: number;
  endLine: number;
}

/** Every finished token in `text`, in order. */
function spans(text: string): Span[] {
  return [...text.matchAll(TOKEN)].map((match) => {
    const startLine = Number(match[2]);
    return {
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      label: match[1],
      startLine,
      endLine: Math.max(startLine, Number(match[3] ?? match[2])),
    };
  });
}

/** The token the caret is strictly inside, if any. */
const tokenAround = (text: string, caret: number) => spans(text).find((span) => caret > span.start && caret < span.end);

/**
 * The reference being typed at `caret`, or null. It starts at an `@` that
 * opens the text or follows a space or bracket, not a finished token, and runs
 * to the caret on one line, a few words at most. `dismissedAt` is an `@` the
 * writer closed the menu on with Escape.
 */
export function mentionQuery(text: string, caret: number, dismissedAt: number | null): MentionTrigger | null {
  if (caret <= 0) return null;
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const at = text.lastIndexOf("@", caret - 1);
  if (at < lineStart || at === dismissedAt) return null;
  if (at > 0 && !OPENS.test(text[at - 1])) return null;
  if (text[at + 1] === "[" || tokenAround(text, caret)) return null;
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

/** The reference to `match`. When another file in the draft already took its token, the label adds where this one lives. */
export function referenceFor(match: SemanticMatch, registry: MentionRegistry): ReferenceToken {
  let label = mentionLabel(match);
  const taken = registry[formatToken(label, match.startLine, match.endLine)];
  if (taken && taken.docId !== match.docId) label = `${label} (${clean(match.docId.replace(/^project:/, ""))})`;
  return {
    token: formatToken(label, match.startLine, match.endLine),
    docId: match.docId,
    title: match.title,
    section: match.section,
    startLine: match.startLine,
    endLine: match.endLine,
    anchor: match.anchor || null,
  };
}

/** The draft with the typed `@…` replaced by the token and a space, and the caret after them. */
export function insertMention(text: string, trigger: MentionTrigger, match: SemanticMatch, registry: MentionRegistry) {
  const reference = referenceFor(match, registry);
  const after = text.slice(trigger.end);
  const spaced = /^\s/.test(after) ? after : ` ${after}`;
  return {
    text: text.slice(0, trigger.start) + reference.token + spaced,
    caret: trigger.start + reference.token.length + 1,
    registry: { ...registry, [reference.token]: reference },
  };
}

/**
 * The references in `text`, each once, in the order they appear. A token the
 * registry doesn't know (typed or pasted) names its file by label alone.
 */
export function activeMentions(text: string, registry: MentionRegistry): ReferenceToken[] {
  const seen = new Set<string>();
  return spans(text).flatMap((span) => {
    if (seen.has(span.text)) return [];
    seen.add(span.text);
    return [registry[span.text] ?? {
      token: span.text, docId: span.label, title: span.label, section: null,
      startLine: span.startLine, endLine: span.endLine, anchor: null,
    }];
  });
}

/** `text` without `[start, end)`, closing the double or leading space it would leave. */
function cut(text: string, start: number, end: number) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const spare = (before === "" || before.endsWith(" ")) && after.startsWith(" ");
  return { text: before + (spare ? after.slice(1) : after), caret: start };
}

/**
 * Backspace just after a token, or Delete just before one, removes the whole
 * token, as does either key with the caret inside it. Anything else (a
 * selection, plain text) is left to the textarea: null.
 */
export function atomicMentionEdit(text: string, selStart: number, selEnd: number, key: "Backspace" | "Delete") {
  if (selStart !== selEnd) return null;
  const span = spans(text).find((token) =>
    (selStart > token.start && selStart < token.end) ||
    (key === "Backspace" ? selStart === token.end : selStart === token.start));
  return span ? cut(text, span.start, span.end) : null;
}

/** The draft without `token`, wherever it appears. */
export function removeMentionFromText(text: string, token: string): string {
  let next = text;
  for (let at = next.indexOf(token); at >= 0; at = next.indexOf(token)) next = cut(next, at, at + token.length).text;
  return next;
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
      brief: `The writer's reference ${r.token} is lines ${r.startLine}-${r.endLine} (of ${r.totalLines}) of the ${kind} ${JSON.stringify(r.title)}, ID ${r.docId}${where}.${moved} ` +
        `Its exact lines are below. For the lines around it, call read_notes with ids ["${r.docId}"] and start_line and end_line, or resolve_reference with the token.`,
    };
  });
  return { attached, reads: resolved.map(referenceRead) };
}
