import type { Editor, JSONContent } from "@tiptap/core";
import {
  Fragment,
  Mark,
  Slice,
  type Node as ProseMirrorNode,
  type Schema,
} from "@tiptap/pm/model";
import { closeHistory, history } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";
import {
  agentChangesKey,
  attachedRange,
  detachSelection,
  setChangeMeta,
  type AgentChange,
} from "../../components/editor/AgentChanges";
import { locatePassage, validateMemoryAnchor } from "./writingOffers";
import { documentChange, type NoteChange } from "./turnChanges";
import type { AgentLineChange } from "../../components/editor/AgentChangeMarker";
import { withEscapes } from "../../components/editor/MarkdownEscape";

const undoHistoryKey = history().spec.key;

/** Loading another note must not make the previous document undoable here. */
export function clearDocumentHistory(editor: Editor): void {
  const plugins = editor.state.plugins;
  const withoutHistory = plugins.filter((plugin) => plugin.spec.key !== undoHistoryKey);
  if (withoutHistory.length === plugins.length) return;
  editor.view.updateState(
    editor.state.reconfigure({ plugins: withoutHistory }).reconfigure({ plugins }),
  );
}

export interface RunBinding {
  runId: string;
  documentSession: number;
  noteId: string;
  noteTitle: string;
  selectionMarkdown: string | null;
  focusRangeId: string | null;
}
export type EditPosition = "start" | "end" | "replace_all";
export interface DocumentEdit {
  old_text: string;
  new_text: string;
  position?: EditPosition | null;
}

/**
 * Set the agent's independent caret without moving user selection or focus.
 */
function setAgentPresence(
  editor: Editor,
  range: { from: number; to: number },
): void {
  editor.view.dispatch(
    setChangeMeta(editor.state.tr, {
      presence: { agent: range },
    }).setMeta("addToHistory", false));
}


/**
 * TipTap writes `&nbsp;` into empty table cells. A space reads the same and keeps
 * files clean, but the output can't be cleaned as text: code blocks may contain
 * `| &nbsp; |` and a cell may literally say `&nbsp;`. So empty cells are marked
 * structurally before serializing and only the marker is replaced.
 */
const EMPTY_CELL_MARKER = "\uE000";
/**
 * `@tiptap/extension-table`'s `renderTableToMarkdown` joins multi-block table
 * cell children with ASCII Unit Separator (`0x1F`) expecting `parseMarkdown` to
 * split it back, which TipTap never implemented. Raw `0x1F` leaks into `.md`
 * files and renders as missing-glyph tofu (`☒`) in WebKit.
 */
const TABLE_CELL_LINE_SEPARATOR = "\u001f";
/** The most of a selection read_document quotes; the agent reads the rest by lines. */
const SELECTION_PREVIEW_CHARS = 2000;

function isEmptyParagraph(node: JSONContent | undefined): boolean {
  return node?.type === "paragraph" && !node.content?.length;
}

function markEmptyCells(node: JSONContent): JSONContent {
  if (node.type === "tableCell" || node.type === "tableHeader") {
    const children = node.content ?? [];
    const nonEmpty = children.filter((child) => !isEmptyParagraph(child));
    if (!nonEmpty.length) {
      return {
        ...node,
        content: [
          { type: "paragraph", content: [{ type: "text", text: EMPTY_CELL_MARKER }] },
        ],
      };
    }
    return { ...node, content: nonEmpty.map(markEmptyCells) };
  }
  return node.content
    ? { ...node, content: node.content.map(markEmptyCells) }
    : node;
}

export function serializeMarkdownJson(
  manager: NonNullable<Editor["storage"]["markdown"]>["manager"],
  json: JSONContent,
  docText: string,
): string {
  const preserveMarker = docText.includes(EMPTY_CELL_MARKER);
  const preserveUnitSeparator = docText.includes(TABLE_CELL_LINE_SEPARATOR);
  let output = manager.serialize(withEscapes(preserveMarker ? json : markEmptyCells(json)));
  if (!preserveMarker) {
    output = output.split(EMPTY_CELL_MARKER).join(" ");
  }
  if (!preserveUnitSeparator) {
    output = output.replace(/\u001f+/g, " ");
  }
  return output;
}

/**
 * StarterKit's trailing node keeps an empty paragraph after a final list, quote,
 * code block or table. It carries no content, so don't write it to disk as a
 * literal `&nbsp;`; the editor re-adds it on load.
 */
export function trimTrailingEmptyParagraph(markdown: string): string {
  return markdown.replace(/(?:\n+|^)&nbsp;\n*$/, "");
}

export function serializeDocument(editor: Editor): string {
  const manager = editor.storage.markdown?.manager;
  if (!manager) throw new Error("The markdown editor is not ready.");
  const { doc } = editor.state;
  return serializeMarkdownJson(manager, doc.toJSON(), doc.textContent);
}

export function serializeSelection(editor: Editor, { from, to }: { from: number; to: number }): string {
  const { doc } = editor.state;
  const { content } = doc.slice(from, to);
  // Inline siblings are one paragraph. A document would separate each mark with blank lines.
  const type = content.firstChild?.isInline ? "paragraph" : "doc";
  return serializeMarkdownJson(
    editor.storage.markdown.manager,
    { type, content: content.toJSON() },
    doc.textContent,
  );
}

/**
 * The markdown parser turns nested emphasis (`**a **b** c**`, `__**x**__`)
 * into doubled marks and inline code inside emphasis (`**`foo`**`) into
 * incompatible marks (`bold,code`), both of which ProseMirror rejects as an
 * invalid document. Folding each node's marks through `Mark.addToSet` applies
 * the schema's own exclusion rules cleanly. Rewrites `json` in place.
 */
export function normalizeMarks(schema: Schema, json: JSONContent): JSONContent {
  const marks = json.marks;
  if (marks && marks.length > 1) {
    json.marks = marks
      .reduce<readonly Mark[]>((set, mark) => schema.markFromJSON(mark).addToSet(set), Mark.none)
      .map((mark) => mark.toJSON());
  }
  json.content?.forEach((child) => normalizeMarks(schema, child));
  return json;
}

export function parseDocument(
  editor: Editor,
  markdown: string,
): ProseMirrorNode {
  const manager = editor.storage.markdown?.manager;
  if (!manager) throw new Error("The markdown editor is not ready.");
  const parsed = editor.schema.nodeFromJSON(
    normalizeMarks(editor.schema, manager.parse(markdown)),
  );
  const doc = parsed.content.size
    ? parsed
    : editor.schema.topNodeType.createAndFill();
  if (!doc)
    throw new Error("The markdown could not be represented in this editor.");
  doc.check();
  return doc;
}

/** Where one edit lands in the note's markdown as the earlier edits left it. */
interface LocatedEdit {
  start: number;
  end: number;
  text: string;
}

function isTablePipeLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 2;
}

/** Normalizes GFM table pipe padding/dashes on a single line; leaves prose untouched. */
function normalizeTableLine(line: string, sepMode: "space" | "strip"): string {
  if (!isTablePipeLine(line)) {
    return line;
  }
  const trimmed = line.trim();
  const inner = trimmed.slice(1, -1);
  const cells = inner.split("|").map((cell) => {
    const value = cell
      .replace(/^(?:\s|&nbsp;|\u00a0|\u001f)+|(?:\s|&nbsp;|\u00a0|\u001f)+$/g, "")
      .replace(/\u001f+/g, sepMode === "space" ? " " : "")
      .replace(/[ \t]+/g, " ");
    const sep = value.match(/^(:?)-{3,}(:?)$/);
    return sep ? `${sep[1]}---${sep[2]}` : value;
  });
  return `| ${cells.join(" | ")} |`;
}

/**
 * Maps lines to normalized tokens, collapsing extra consecutive blank lines
 * (`\n\n\n` emitted by TipTap around tables) into a single blank line while
 * recording each token's exact `[start, end]` character span in `text`.
 */
function tableNormalizedLines(
  text: string,
  sepMode: "space" | "strip",
): Array<{ line: string; start: number; end: number }> {
  const raw = text.split("\n");
  const out: Array<{ line: string; start: number; end: number }> = [];
  let offset = 0;
  for (const line of raw) {
    const start = offset;
    const end = offset + line.length;
    offset = end + 1;
    const isBlank = line.trim() === "";
    if (isBlank && out.length > 0 && out[out.length - 1].line === "") {
      out[out.length - 1].end = end;
      continue;
    }
    out.push({ line: isBlank ? "" : normalizeTableLine(line, sepMode), start, end });
  }
  return out;
}

function matchTableNormalized(
  markdown: string,
  oldText: string,
  sepMode: "space" | "strip",
): { start: number; end: number; count: number } {
  const needle = tableNormalizedLines(oldText, sepMode);
  const doc = tableNormalizedLines(markdown, sepMode);
  if (needle.length > doc.length) {
    return { start: -1, end: -1, count: 0 };
  }
  let count = 0;
  let firstStart = -1;
  let firstEnd = -1;
  const maxStart = doc.length - needle.length;
  for (let i = 0; i <= maxStart; i++) {
    let matches = true;
    for (let j = 0; j < needle.length; j++) {
      if (doc[i + j].line !== needle[j].line) {
        matches = false;
        break;
      }
    }
    if (matches) {
      count++;
      if (count === 1) {
        firstStart = doc[i].start;
        firstEnd = doc[i + needle.length - 1].end;
      }
    }
  }
  return { start: firstStart, end: firstEnd, count };
}

/**
 * Fallback matcher for GFM tables when TipTap's padded column alignment,
 * extra blank lines around tables, or leaked `0x1F` cell separators differ from
 * the compact pipe rows the model wrote. Every cell's content and every
 * non-table line must still match verbatim, and the span must be unique.
 */
function locateIgnoringTablePadding(
  markdown: string,
  oldText: string,
): { start: number; end: number; count: number } {
  const rawNeedleLines = oldText.split("\n");
  if (!rawNeedleLines.some(isTablePipeLine)) {
    return { start: -1, end: -1, count: 0 };
  }
  const spaced = matchTableNormalized(markdown, oldText, "space");
  if (spaced.count > 0 || !markdown.includes(TABLE_CELL_LINE_SEPARATOR)) {
    return spaced;
  }
  return matchTableNormalized(markdown, oldText, "strip");
}

function isEmptyMarkdown(markdown: string): boolean {
  return markdown.replace(/(?:&nbsp;|\u00a0|\s)+/g, "") === "";
}

/** Returns the index immediately after a leading YAML frontmatter block, or null. */
function frontmatterEnd(markdown: string): number | null {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/);
  return match ? match[0].length : null;
}

/** Validates edits and finds each in turn; every old_text must match exactly once unless position is set. */
function locateEdits(markdown: string, edits: DocumentEdit[]): LocatedEdit[] {
  if (edits.length < 1 || edits.length > 20)
    throw new Error("Supply between 1 and 20 edits.");
  const located: LocatedEdit[] = [];
  for (const [index, edit] of edits.entries()) {
    const prefix = `Edit ${index + 1}`;
    if (
      typeof edit?.old_text !== "string" ||
      typeof edit?.new_text !== "string"
    ) {
      throw new Error(`${prefix}: old_text and new_text must be strings.`);
    }
    const pos = edit.position ?? null;
    if (pos !== null && pos !== "start" && pos !== "end" && pos !== "replace_all") {
      throw new Error(`${prefix}: position must be "start", "end", "replace_all", or null.`);
    }
    if (pos === "replace_all") {
      located.push({ start: 0, end: markdown.length, text: edit.new_text });
      markdown = edit.new_text;
      continue;
    }
    if (pos === "end") {
      if (isEmptyMarkdown(markdown)) {
        located.push({ start: 0, end: markdown.length, text: edit.new_text });
        markdown = edit.new_text;
      } else {
        const trimmed = trimTrailingEmptyParagraph(markdown).replace(/\s+$/, "");
        const insertion = edit.new_text ? `\n\n${edit.new_text.replace(/^\n+/, "")}` : "";
        located.push({ start: trimmed.length, end: markdown.length, text: insertion });
        markdown = trimmed + insertion;
      }
      continue;
    }
    if (pos === "start") {
      if (isEmptyMarkdown(markdown)) {
        located.push({ start: 0, end: markdown.length, text: edit.new_text });
        markdown = edit.new_text;
      } else {
        const fmEnd = frontmatterEnd(markdown);
        if (fmEnd !== null) {
          const rest = markdown.slice(fmEnd);
          if (isEmptyMarkdown(rest)) {
            const insertion = edit.new_text ? `\n\n${edit.new_text.replace(/^\n+/, "")}` : "";
            located.push({ start: fmEnd, end: markdown.length, text: insertion });
            markdown = markdown.slice(0, fmEnd) + insertion;
          } else {
            const bodyStart = fmEnd + (rest.match(/^\s*/)?.[0].length ?? 0);
            const insertion = edit.new_text
              ? `\n\n${edit.new_text.replace(/^\n+|\n+$/g, "")}\n\n`
              : "\n\n";
            located.push({ start: fmEnd, end: bodyStart, text: insertion });
            markdown = markdown.slice(0, fmEnd) + insertion + markdown.slice(bodyStart);
          }
        } else {
          const insertion = edit.new_text ? `${edit.new_text.replace(/\n+$/, "")}\n\n` : "";
          located.push({ start: 0, end: 0, text: insertion });
          markdown = insertion + markdown;
        }
      }
      continue;
    }
    if (!edit.old_text) {
      if (isEmptyMarkdown(markdown)) {
        located.push({
          start: 0,
          end: markdown.length,
          text: edit.new_text,
        });
        markdown = edit.new_text;
        continue;
      }
      const fmEnd = frontmatterEnd(markdown);
      if (fmEnd !== null && isEmptyMarkdown(markdown.slice(fmEnd))) {
        const insertion = edit.new_text ? `\n\n${edit.new_text.replace(/^\n+/, "")}` : "";
        located.push({ start: fmEnd, end: markdown.length, text: insertion });
        markdown = markdown.slice(0, fmEnd) + insertion;
        continue;
      }
      throw new Error(
        `${prefix}: old_text must not be empty; include the text to replace (or pass position "start", "end", or "replace_all").`,
      );
    }
    let count = 0;
    let position = markdown.indexOf(edit.old_text);
    let first = position;
    let end = first + edit.old_text.length;
    while (position !== -1) {
      count++;
      position = markdown.indexOf(edit.old_text, position + 1);
    }
    if (!count) {
      const padded = locateIgnoringTablePadding(markdown, edit.old_text);
      count = padded.count;
      first = padded.start;
      end = padded.end;
    }
    if (!count)
      throw new Error(
        `${prefix} not found: re-read the document, the user may have changed it.`,
      );
    if (count !== 1)
      throw new Error(
        `${prefix} matches ${count} places: include more surrounding text.`,
      );
    located.push({
      start: first,
      end,
      text: edit.new_text,
    });
    markdown =
      markdown.slice(0, first) +
      edit.new_text +
      markdown.slice(end);
  }
  return located;
}

/** A run of top-level blocks and where its markdown sits in the note's text. */
interface Segment {
  start: number;
  end: number;
  count: number;
}

/** Link reference definitions resolve note-wide, so a partial parse could miss one. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;

/**
 * Where each top-level block's markdown sits in `markdown` (the note as
 * read_document returned it), or null when that can't be established exactly.
 */
function indexBlocks(
  editor: Editor,
  doc: ProseMirrorNode,
  markdown: string,
): Segment[] | null {
  const manager = editor.storage.markdown?.manager;
  const docText = doc.textContent;
  if (
    !manager ||
    !doc.childCount ||
    docText.includes(EMPTY_CELL_MARKER) ||
    REFERENCE_DEFINITION.test(markdown)
  )
    return null;
  const segments: Segment[] = [];
  let cursor = 0;
  for (let index = 0; index < doc.childCount; index++) {
    const text = serializeMarkdownJson(
      manager,
      { type: "doc", content: [doc.child(index).toJSON()] },
      docText,
    ).trim();
    const start = text ? markdown.indexOf(text, cursor) : -1;
    if (start < 0 || markdown.slice(cursor, start).trim()) return null;
    segments.push({ start, end: start + text.length, count: 1 });
    cursor = start + text.length;
  }
  return markdown.slice(cursor).trim() ? null : segments;
}

/** A paragraph no note contains, used to see whether a parse left anything open. */
const PARSE_SENTINEL = "scratch-local-parse-boundary-5e1f9c";

/**
 * Applies one located edit by re-parsing only the blocks it touches plus one
 * neighbour on each side, which catches merges such as a paragraph becoming
 * part of an adjacent list. Untouched blocks keep their node identity, so the
 * tracked diff stays local too.
 *
 * Returns null when the edit can change how text outside that window parses:
 * a construct left open at the window's end (a fence, an HTML comment) runs on
 * through the rest of the note, block math pairs `$$` delimiters across any
 * distance, a link reference definition applies note-wide, and frontmatter is
 * only frontmatter at the very top. The caller then parses the whole note.
 */
function editBlocks(
  editor: Editor,
  doc: ProseMirrorNode,
  segments: Segment[],
  markdown: string,
  edit: LocatedEdit,
) {
  if (!segments.length) return null;
  const delta = edit.text.length - (edit.end - edit.start);
  let low = segments.findIndex((segment) => segment.end > edit.start);
  if (low < 0) low = segments.length - 1;
  let high = low;
  while (high + 1 < segments.length && segments[high + 1].start < edit.end)
    high++;
  low = Math.max(0, low - 1);
  high = Math.min(segments.length - 1, high + 1);
  const from = Math.min(segments[low].start, edit.start);
  const to = Math.max(segments[high].end, edit.end) + delta;
  const next =
    markdown.slice(0, edit.start) + edit.text + markdown.slice(edit.end);
  // The block index is only built for notes without definitions, so any line
  // that reads as one now was made by this edit, perhaps only partly by its text.
  if (REFERENCE_DEFINITION.test(next)) return null;
  const source = next.slice(from, to);
  // Block math pairs `$$` with the next `$$` anywhere below it, and a single
  // `$` between them stops it. In a note with any `$$`, a `$` changing inside
  // the window can re-pair delimiters outside it, and the sentinel can't tell:
  // an opener without its closer is plain text inside the window.
  if (
    (markdown.includes("$$") || next.includes("$$")) &&
    (markdown.slice(from, to - delta).includes("$") || source.includes("$"))
  )
    return null;
  // Anything still open at the window's end swallows a following paragraph;
  // a closed window leaves it as its own last block.
  const nodes: ProseMirrorNode[] = [];
  parseDocument(editor, `${source}\n\n${PARSE_SENTINEL}\n`).forEach((node) =>
    nodes.push(node),
  );
  const sentinel = nodes.pop();
  if (
    sentinel?.type.name !== "paragraph" ||
    sentinel.textContent !== PARSE_SENTINEL
  )
    return null;
  // Frontmatter only parses as the note's first block, but every window parses
  // as if it started the note.
  if (from > 0 && nodes.some((node) => node.type.name === "frontmatter"))
    return null;
  const count = (list: Segment[]) =>
    list.reduce((sum, segment) => sum + segment.count, 0);
  const children: ProseMirrorNode[] = [];
  doc.forEach((node) => children.push(node));
  children.splice(
    count(segments.slice(0, low)),
    count(segments.slice(low, high + 1)),
    ...nodes,
  );
  const target = children.length
    ? doc.type.create(doc.attrs, children)
    : doc.type.createAndFill();
  if (!target)
    throw new Error("The markdown could not be represented in this editor.");
  // Validate what this edit produced and how the blocks fit together, not the
  // untouched blocks: a defect already elsewhere in the live note (such as a
  // doubled mark loaded before normalizeMarks) must not block every edit.
  if (!target.type.validContent(target.content))
    throw new Error("The markdown could not be represented in this editor.");
  nodes.forEach((node) => node.check());
  return {
    doc: target,
    markdown: next,
    segments: [
      ...segments.slice(0, low),
      ...(nodes.length ? [{ start: from, end: to, count: nodes.length }] : []),
      ...segments.slice(high + 1).map((segment) => ({
        ...segment,
        start: segment.start + delta,
        end: segment.end + delta,
      })),
    ],
  };
}

function buildEditedDocuments(
  editor: Editor,
  markdown: string,
  edits: DocumentEdit[],
): { documents: ProseMirrorNode[]; markdown: string } {
  const located = locateEdits(markdown, edits);
  let doc = editor.state.doc;
  let segments = indexBlocks(editor, doc, markdown);
  const documents: ProseMirrorNode[] = [];
  for (const edit of located) {
    const local = segments && editBlocks(editor, doc, segments, markdown, edit);
    if (local) {
      ({ doc, segments, markdown } = local);
    } else {
      // The index no longer describes the text, so later edits parse fully too.
      segments = null;
      markdown =
        markdown.slice(0, edit.start) + edit.text + markdown.slice(edit.end);
      doc = parseDocument(editor, markdown);
    }
    documents.push(doc);
  }
  return { documents, markdown };
}

/**
 * The document after each edit in turn. Long notes are re-parsed only around
 * each edit. When the block index can't be built exactly, or an edit could
 * change parsing beyond its window, the whole note is parsed from then on,
 * which is always correct but slow on long notes.
 */
export function editedDocuments(
  editor: Editor,
  markdown: string,
  edits: DocumentEdit[],
): ProseMirrorNode[] {
  return buildEditedDocuments(editor, markdown, edits).documents;
}

function isInsideTable(doc: ProseMirrorNode, pos: number): boolean {
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === "table") return true;
  }
  return false;
}

function sameSingleTableCell(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  from: number,
  toA: number,
  toB: number,
): boolean {
  const $fromA = before.resolve(from);
  const $toA = before.resolve(toA);
  const $fromB = after.resolve(from);
  const $toB = after.resolve(toB);
  if (!$fromA.sameParent($toA) || !$fromB.sameParent($toB)) return false;
  if (!$fromA.parent.isTextblock || !$fromB.parent.isTextblock) return false;
  if ($fromA.depth !== $fromB.depth) return false;
  for (let depth = 1; depth < $fromA.depth; depth++) {
    const nodeA = $fromA.node(depth);
    const nodeB = $fromB.node(depth);
    if (nodeA.type !== nodeB.type) return false;
    if (
      (nodeA.type.name === "tableCell" || nodeA.type.name === "tableHeader") &&
      (nodeA.childCount > 1 || nodeB.childCount > 1)
    ) {
      return false;
    }
  }
  return true;
}

export function minimalDocumentDiff(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
): { from: number; to: number; slice: Slice } | null {
  let from = before.content.findDiffStart(after.content);
  if (from === null) return null;
  const end = before.content.findDiffEnd(after.content)!;
  // Repeated text can make the common suffix overlap the common prefix.
  const overlap = Math.max(0, from - end.a, from - end.b);
  let toA = end.a + overlap;
  let toB = end.b + overlap;

  // Open slices crossing table/row/cell boundaries let ProseMirror swallow
  // following blocks into `tableCell` (content: block+) or throw ReplaceError.
  // Keep inline single-cell edits minimal, and lift structural table edits to
  // closed top-level block boundaries so `tr.replace` matches `after` exactly.
  const touchesTable =
    isInsideTable(before, from) ||
    isInsideTable(before, toA) ||
    isInsideTable(after, from) ||
    isInsideTable(after, toB);
  if (touchesTable && !sameSingleTableCell(before, after, from, toA, toB)) {
    const $fromA = before.resolve(from);
    if ($fromA.depth > 0) from = $fromA.before(1);
    while (true) {
      const $toA = before.resolve(toA);
      const $toB = after.resolve(toB);
      const tailA = before.content.size - toA;
      const tailB = after.content.size - toB;
      if ($toA.depth === 0 && $toB.depth === 0 && tailA === tailB) break;
      if ($toA.depth > 0) {
        toA = $toA.after(1);
      } else if ($toB.depth > 0) {
        toB = $toB.after(1);
      } else if (tailA > tailB) {
        toA = before.resolve(toA + 1).after(1);
      } else {
        toB = after.resolve(toB + 1).after(1);
      }
    }
  }

  return {
    from,
    to: toA,
    slice: after.slice(from, toB),
  };
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

function isWordCharAt(doc: ProseMirrorNode, from: number, to: number): boolean {
  // Probes step one past the changed range, which can leave the document
  // (a changed first block yields from = 0); resolve() throws outside it.
  if (from < 0 || to > doc.content.size || from >= to) return false;
  const $from = doc.resolve(from);
  if (!$from.parent.isTextblock) return false;
  const start = $from.start();
  const end = start + $from.parent.content.size;
  if (from < start || to > end) return false;
  return WORD_CHAR.test(doc.textBetween(from, to, "\n", "\ufffc"));
}

/**
 * Widen a replacement so a review shows whole words ("Friday" → "Saturday")
 * instead of the character-minimal diff ("Fri" → "Satur" + shared "day").
 * Pure insertions and deletions stay minimal. The widened parts are identical
 * in both documents, so rejecting the hunk still restores the exact old text.
 */
function alignToWords(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  diff: { from: number; to: number; slice: Slice },
): { from: number; oldTo: number; newTo: number } {
  let from = diff.from;
  let oldTo = diff.to;
  let newTo = diff.from + diff.slice.size;
  if (oldTo === from || newTo === from) return { from, oldTo, newTo };
  while (
    isWordCharAt(before, from - 1, from) &&
    isWordCharAt(before, from, from + 1)
  )
    from--;
  while (
    isWordCharAt(before, oldTo - 1, oldTo) &&
    isWordCharAt(before, oldTo, oldTo + 1) &&
    isWordCharAt(after, newTo, newTo + 1)
  ) {
    oldTo++;
    newTo++;
  }
  return { from, oldTo, newTo };
}

/**
 * Replace `tr.doc` with `target` through its minimal changed range and return
 * the hunk that tracks it. Nothing is dispatched, so callers can batch steps.
 */
function trackedStep(
  tr: Transaction,
  target: ProseMirrorNode,
  origin: AgentChange["origin"],
  runId: string | null,
): AgentChange | null {
  const before = tr.doc;
  const diff = minimalDocumentDiff(before, target);
  if (!diff) return null;
  tr.replace(diff.from, diff.to, diff.slice);
  const range = alignToWords(before, tr.doc, diff);
  return {
    id: crypto.randomUUID(),
    origin,
    runId,
    from: range.from,
    to: range.newTo,
    oldSlice: before.slice(range.from, range.oldTo),
  };
}

/** Include the surrounding block so the marker's diff has readable context. */
function changeExcerpt(editor: Editor, doc: ProseMirrorNode, from: number, to: number): string {
  const start = doc.resolve(from);
  const end = doc.resolve(to);
  return serializeMarkdownJson(
    editor.storage.markdown.manager,
    {
      type: "doc",
      content: doc.slice(start.depth ? start.before(1) : from, end.depth ? end.after(1) : to).content.toJSON(),
    },
    doc.textContent,
  );
}

export interface EditActor {
  id: string;
  label: string;
  color?: string;
}

/**
 * Apply every target document in order as one transaction with one hunk per
 * step. Building the whole transaction before dispatching keeps a batch atomic:
 * if any step throws, the editor is untouched.
 */
export function applyTrackedDocuments(
  editor: Editor,
  targets: ProseMirrorNode[],
  origin: AgentChange["origin"],
  runId: string | null,
  actor?: EditActor,
): number {
  const tr = closeHistory(editor.state.tr);
  if (origin === "agent") {
    let count = 0;
    let range: { from: number; to: number } | null = null;
    const arrival: Array<{ from: number; to: number }> = [];
    const lineChanges: AgentLineChange[] = [];
    for (const target of targets) {
      const diff = minimalDocumentDiff(tr.doc, target);
      if (!diff) continue;
      const firstStep = tr.steps.length;
      const before = changeExcerpt(editor, tr.doc, diff.from, diff.to);
      tr.replace(diff.from, diff.to, diff.slice);
      const mapping = tr.mapping.slice(firstStep);
      for (const previous of arrival) {
        previous.from = mapping.map(previous.from, -1);
        previous.to = mapping.map(previous.to, 1);
      }
      for (const change of lineChanges) {
        change.from = mapping.map(change.from, -1);
        change.to = mapping.map(change.to, 1);
      }
      range = { from: diff.from, to: diff.from + diff.slice.size };
      if (range.from < range.to) arrival.push(range);
      const start = tr.doc.resolve(range.from);
      const end = tr.doc.resolve(range.to);
      const markerRange = start.sameParent(end) && start.parent.isTextblock
        ? { from: start.start(), to: start.end() } : range;
      const earlier = lineChanges.find((change) => change.from === markerRange.from && change.to === markerRange.to);
      const after = changeExcerpt(editor, tr.doc, range.from, range.to);
      if (earlier) earlier.after = after;
      else lineChanges.push({
        id: crypto.randomUUID(), runId, ...markerRange, before, after,
      });
      count++;
    }
    if (!range) return 0;
    const presence = actor
      ? { [actor.id]: { from: range.from, to: range.to, label: actor.label, color: actor.color, writing: true } }
      : { agent: range };
    editor.view.dispatch(setChangeMeta(tr, { source: "agent", presence, arrival, lineChanges }));
    // Keep subsequent typing in its own undo event, even at the same position.
    editor.view.dispatch(closeHistory(editor.state.tr).setMeta("addToHistory", false));
    return count;
  }
  const added: AgentChange[] = [];
  for (const target of targets) {
    const firstStep = tr.steps.length;
    const change = trackedStep(tr, target, origin, runId);
    if (!change) continue;
    const later = tr.mapping.slice(firstStep);
    for (const hunk of added) {
      hunk.from = later.map(hunk.from, -1);
      hunk.to = later.map(hunk.to, 1);
    }
    added.push(change);
  }
  if (!added.length) return 0;
  setChangeMeta(tr, {
    source: "merge",
    add: added,
  });
  editor.view.dispatch(tr);
  return added.length;
}

export function applyTrackedReplacement(
  editor: Editor,
  from: number,
  to: number,
  slice: Slice,
  origin: AgentChange["origin"],
  runId: string | null,
  fit = false,
): void {
  const tr = editor.state.tr;
  if (fit) tr.replaceRange(from, to, slice);
  else tr.replace(from, to, slice);
  // A fitted block replacement may expand the actual changed range, so track
  // the real difference rather than the requested one.
  applyTrackedDocuments(editor, [tr.doc], origin, runId);
}

/**
 * Captures what a run works on: the note, and optionally the selection attached to the
 * panel (which may have been made before the user clicked elsewhere). The
 * selection becomes the run's focus range and is detached from the panel.
 * 
 * @param captureSelection - If true (default), capture the current attached selection.
 *   Set to false for auto observation turns to avoid consuming user selection.
 */
export function captureRunBinding(
  editor: Editor,
  runId: string,
  captureSelection = true,
): RunBinding | null {
  const document = editor.storage.scratchDocument;
  if (!document?.noteId) return null;
  
  let range: { from: number; to: number } | null = null;
  let selectionMarkdown: string | null = null;
  let focusRangeId: string | null = null;
  
  if (captureSelection) {
    const attached = attachedRange(editor);
    if (attached) {
      if (!editor.storage.markdown?.manager) return null;
      range = { from: attached.from, to: attached.to };
      selectionMarkdown = serializeSelection(editor, range);
      focusRangeId = crypto.randomUUID();
      detachSelection(editor);
      editor.view.dispatch(
        setChangeMeta(editor.state.tr, {
          focus: { id: focusRangeId, from: range.from, to: range.to },
        }).setMeta("addToHistory", false),
      );
    }
  }
  
  if (captureSelection) {
    const position = range?.to ?? editor.state.selection.from;
    setAgentPresence(editor, { from: position, to: position });
  }
  
  return {
    runId,
    documentSession: document.session,
    noteId: document.noteId,
    noteTitle: document.title,
    selectionMarkdown,
    focusRangeId,
  };
}

export function releaseRunBinding(
  editor: Editor | null,
  binding: RunBinding,
  keepPresence = false,
): void {
  if (!editor || editor.isDestroyed || binding.documentSession !== editor.storage.scratchDocument.session) return;
  const caret = agentChangesKey.getState(editor.state)?.presence.agent?.to;
  editor.view.dispatch(
    setChangeMeta(editor.state.tr, {
      releaseFocus: binding.focusRangeId ?? undefined,
      clearPresence: keepPresence ? "all-workers" : "*",
      presence: keepPresence && caret !== undefined ? { agent: { from: caret, to: caret } } : undefined,
    }).setMeta("addToHistory", false),
  );
}


function objectArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new Error("Tool arguments must be an object.");
  return args as Record<string, unknown>;
}

function documentSnapshot(editor: Editor, range: ReturnType<typeof attachedRange>) {
  let selection = "none";
  if (range && range.from < range.to) {
    const markdown = serializeSelection(editor, range);
    selection = markdown.length > SELECTION_PREVIEW_CHARS
      ? `(first ${SELECTION_PREVIEW_CHARS} of ${markdown.length} characters) ${JSON.stringify(markdown.slice(0, SELECTION_PREVIEW_CHARS))}`
      : JSON.stringify(markdown);
  }
  return `Note: ${editor.storage.scratchDocument.title}\nSelection: ${selection}\n---\n${serializeDocument(editor)}`;
}

/** Capture small drafts at Send, before drawing the outgoing message. Long
 * documents and editors without Markdown use the usual native read path. */
export function quickReplySnapshot(editor: Editor, binding: RunBinding) {
  const doc = editor.storage.scratchDocument;
  if (editor.isDestroyed || doc.session !== binding.documentSession || doc.noteId !== binding.noteId ||
      !editor.storage.markdown?.manager || editor.state.doc.content.size > 16_000) return;
  try {
    const snapshot = documentSnapshot(editor, attachedRange(editor));
    if (snapshot.length <= 32_000) return snapshot;
  } catch {
    // The editor may be switching modes. A live read can still succeed.
  }
}

export async function executeDocumentTool(
  editor: Editor | null,
  binding: RunBinding,
  name: string,
  args: unknown,
): Promise<{ ok: boolean; output: string; change?: NoteChange }> {
  try {
    if (
      !editor ||
      editor.isDestroyed ||
      !editor.storage.scratchDocument.noteId ||
      binding.documentSession !== editor.storage.scratchDocument.session
    ) {
      throw new Error(
        `${binding.noteTitle} is no longer open, so the edit was not applied.`,
      );
    }
    const input = objectArgs(args);
    if (name === "validate_memory_anchor") {
      validateMemoryAnchor(editor, input.quote);
      return { ok: true, output: "Passage found." };
    }
    if (name === "worker_presence") {
      const workerId = typeof input.workerId === "string" ? input.workerId.trim() : "";
      const label = typeof input.label === "string" && input.label.trim() ? input.label.trim() : workerId;
      const color = typeof input.color === "string" && input.color.trim() ? input.color.trim() : undefined;
      if (!workerId) throw new Error("workerId must be a nonempty string.");
      const quoteStr = typeof input.quote === "string" ? input.quote.trim() : "";
      const startPos = Math.min(1, editor.state.doc.content.size);
      const endPos = Math.max(0, editor.state.doc.content.size - 1);
      const docHasNoText = !editor.state.doc.textContent.trim();
      let range: { from: number; to: number };
      if (quoteStr === "@start" || quoteStr === "@all" || (!quoteStr && docHasNoText)) {
        range = { from: startPos, to: startPos };
      } else if (quoteStr === "@end") {
        range = { from: endPos, to: endPos };
      } else {
        try {
          range = locatePassage(editor, input.quote);
        } catch (error) {
          if (docHasNoText) {
            range = { from: startPos, to: startPos };
          } else {
            throw error;
          }
        }
      }
      editor.view.dispatch(
        setChangeMeta(editor.state.tr, {
          presence: {
            [workerId]: { from: range.from, to: range.to, label, color, writing: true },
          },
        }).setMeta("addToHistory", false),
      );
      return { ok: true, output: "Worker cursor placed." };
    }
    if (name === "read_document") {
      const range = attachedRange(editor);
      // Reading the whole note isn't work at its start: moving the caret there
      // would pull a following view away from where the agent will write.
      if (range && range.from < range.to) setAgentPresence(editor, range);
      return { ok: true, output: documentSnapshot(editor, range) };
    }
    if (name === "edit_document") {
      if (!Array.isArray(input.edits))
        throw new Error("edits must be an array of replacements.");
      const rawActor = input._actor && typeof input._actor === "object"
        ? (input._actor as Record<string, unknown>)
        : null;
      const actor: EditActor | undefined = rawActor && typeof rawActor.id === "string" && rawActor.id.trim()
        ? {
            id: rawActor.id.trim(),
            label: typeof rawActor.label === "string" && rawActor.label.trim() ? rawActor.label.trim() : rawActor.id.trim(),
            color: typeof rawActor.color === "string" && rawActor.color.trim() ? rawActor.color.trim() : undefined,
          }
        : undefined;
      const before = serializeDocument(editor);
      const { documents, markdown: after } = buildEditedDocuments(editor, before, input.edits as DocumentEdit[]);
      const applied = applyTrackedDocuments(editor, documents, "agent", binding.runId, actor);
      return {
        ok: true,
        output: `Applied ${documents.length} edit(s).`,
        change: applied ? documentChange(binding.noteTitle, before, after) : undefined,
      };
    }
    if (name === "replace_selection") {
      if (typeof input.new_text !== "string")
        throw new Error("new_text must be a string.");
      const range = agentChangesKey
        .getState(editor.state)
        ?.focusRanges.find((item) => item.id === binding.focusRangeId);
      if (!range || range.from >= range.to)
        throw new Error(
          "This run has no remaining selection. Select text and send a new message.",
        );
      const { doc } = editor.state;
      const $from = doc.resolve(range.from);
      const $to = doc.resolve(range.to);
      const inCodeBlock = $from.sameParent($to) && Boolean($from.parent.type.spec.code);
      let inline: boolean;
      let content: Fragment;
      if (inCodeBlock) {
        inline = true;
        content = input.new_text ? Fragment.from(editor.schema.text(input.new_text)) : Fragment.empty;
      } else {
        const parsed = parseDocument(editor, input.new_text);
        const inPartialHeading =
          $from.sameParent($to) &&
          $from.parent.type.name === "heading" &&
          (range.from > $from.start() || range.to < $from.end());
        inline =
          $from.sameParent($to) &&
          $from.parent.isTextblock &&
          parsed.childCount === 1 &&
          (parsed.firstChild?.type.name === "paragraph" ||
            (inPartialHeading && parsed.firstChild?.type.name === "heading"));
        content = inline ? parsed.firstChild!.content : parsed.content;
      }
      const slice = new Slice(input.new_text ? content : Fragment.empty, 0, 0);
      const before = serializeDocument(editor);
      applyTrackedReplacement(
        editor,
        range.from,
        range.to,
        slice,
        "agent",
        binding.runId,
        !inline,
      );
      return {
        ok: true,
        output: "Replaced selection.",
        change: documentChange(binding.noteTitle, before, serializeDocument(editor)),
      };
    }
    throw new Error(`Unknown document tool: ${name}`);
  } catch (error) {
    return {
      ok: false,
      output:
        error instanceof Error
          ? error.message
          : "The document edit could not be applied.",
    };
  }
}
