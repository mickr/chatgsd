import type { Node as PMNode } from "@tiptap/pm/model";
import { sentencesIn } from "./blocks";
import type { LensBlock, LensHeading } from "./types";

export interface DocTextRun {
  /** Document position where this text node begins. */
  from: number;
  /** Inclusive UTF-16 start offset in `block.text`. */
  start: number;
  /** Exclusive UTF-16 end offset in `block.text`. */
  end: number;
}

export interface DocLensBlock extends LensBlock {
  runs: DocTextRun[];
}

const SKIP_NODES = new Set(["heading", "codeBlock", "frontmatter", "blockMath"]);
const LIST_ITEMS = new Set(["listItem", "taskItem"]);
const SECTION_BREAKS = new Set(["heading", "horizontalRule"]);

function inListItem(doc: PMNode, pos: number): boolean {
  const resolved = doc.resolve(pos);
  for (let depth = resolved.depth; depth > 0; depth--) {
    if (LIST_ITEMS.has(resolved.node(depth).type.name)) return true;
  }
  return false;
}

/** Extracts one prose textblock at document position `pos`, or null if it has no prose text. */
export function blockFromTextblock(node: PMNode, pos: number): DocLensBlock | null {
  if (!node.isTextblock || SKIP_NODES.has(node.type.name) || node.type.spec.code) {
    return null;
  }

  const runs: DocTextRun[] = [];
  let text = "";
  const contentStart = pos + 1;

  node.forEach((child, offset) => {
    if (child.isText && child.text) {
      const start = text.length;
      text += child.text;
      runs.push({ from: contentStart + offset, start, end: text.length });
    } else {
      // Inline non-text nodes (wikilinks, math, images, hard breaks) separate prose with a space.
      text += " ";
    }
  });

  if (!runs.length || !text.trim().length) return null;
  return {
    text,
    sentences: sentencesIn(text),
    runs,
  };
}

/**
 * Walks a ProseMirror document and returns one block per prose textblock
 * (paragraphs anywhere, including inside list items, blockquotes, and table cells),
 * skipping headings, code blocks, frontmatter, block math, and anything inside them.
 * Each block carries its section: how many headings and rules come before it.
 */
export function blocksInDoc(doc: PMNode): DocLensBlock[] {
  const blocks: DocLensBlock[] = [];
  let section = 0;

  doc.descendants((node, pos) => {
    if (SECTION_BREAKS.has(node.type.name)) section++;
    if (SKIP_NODES.has(node.type.name) || node.type.spec.code) return false;
    if (node.isTextblock) {
      const block = blockFromTextblock(node, pos);
      if (block) blocks.push({ ...block, listed: inListItem(doc, pos), section });
      return false;
    }
    return true;
  });

  return blocks;
}

export function headingsInDoc(doc: PMNode, blocks: readonly DocLensBlock[]): LensHeading[] {
  const headings: LensHeading[] = [];
  let block = 0;
  let before = 0;
  doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
    if (node.type.name !== "heading") return true;
    while (block < blocks.length && blocks[block].runs[0].from < pos) {
      before += blocks[block++].sentences.length;
    }
    const text = node.textContent.trim();
    if (text) headings.push({ before, level: node.attrs.level, text });
    return false;
  });
  return headings;
}

/** Maps a UTF-16 offset in `block.text` to a ProseMirror document position via binary search. */
export function posFor(block: Pick<DocLensBlock, "text" | "runs">, offset: number): number {
  const { runs } = block;
  if (!runs.length) return 0;

  const clamped = Math.max(0, Math.min(offset, block.text.length));
  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (clamped <= runs[mid].end) hi = mid;
    else lo = mid + 1;
  }

  const run = runs[lo];
  if (clamped < run.start) return run.from;
  if (clamped > run.end) return run.from + (run.end - run.start);
  return run.from + (clamped - run.start);
}

/** Maps a ProseMirror document position inside `block` back to a UTF-16 offset in `block.text`. */
export function offsetFor(block: DocLensBlock, pos: number): number {
  const { runs } = block;
  if (!runs.length) return 0;

  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const run = runs[mid];
    const runTo = run.from + (run.end - run.start);
    if (pos <= runTo) hi = mid;
    else lo = mid + 1;
  }

  const run = runs[lo];
  const runTo = run.from + (run.end - run.start);
  if (pos < run.from) return run.start;
  if (pos > runTo) return run.end;
  return run.start + (pos - run.from);
}
