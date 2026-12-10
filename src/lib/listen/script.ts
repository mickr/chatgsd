import type { Node as PMNode } from "@tiptap/pm/model";
import type { Mappable } from "@tiptap/pm/transform";
import { sentenceSpans } from "../agent/lens/blocks";
import { posFor, type DocTextRun } from "../agent/lens/docBlocks";

/** One textblock as it will be spoken. `runs` map its text to positions in the document the script was built from. */
interface SpokenBlock {
  text: string;
  runs: DocTextRun[];
}

/** A contiguous slice of one block placed in a chunk's text. */
interface Piece {
  block: SpokenBlock;
  blockStart: number;
  chunkStart: number;
  length: number;
}

/** Offsets into `ListenChunk.text`. */
export interface TextSpan {
  start: number;
  end: number;
}

/** The unit the synthesizer renders into one audio file. */
export interface ListenChunk {
  text: string;
  pieces: Piece[];
  sentences: TextSpan[];
}

/** Code, front matter, math and HTML comments are not read aloud. */
const UNSPOKEN = new Set(["frontmatter", "blockMath", "htmlComment", "htmlCommentLine"]);

/** A blank line makes the synthesizer pause between blocks, as a reader would. */
const BLOCK_BREAK = "\n\n";

function spokenBlocks(doc: PMNode, hidden: (pos: number) => boolean): SpokenBlock[] {
  const blocks: SpokenBlock[] = [];
  doc.descendants((node, pos) => {
    if (node.type.spec.code || UNSPOKEN.has(node.type.name)) return false;
    if (!node.isTextblock) return true;
    if (hidden(pos)) return false;
    const runs: DocTextRun[] = [];
    let text = "";
    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const start = text.length;
        text += child.text;
        runs.push({ from: pos + 1 + offset, start, end: text.length });
      } else {
        text += " ";
      }
    });
    if (runs.length && text.trim()) blocks.push({ text, runs });
    return false;
  });
  return blocks;
}

/**
 * Splits the document into chunks of whole sentences. The first chunk is short so
 * audio starts quickly; later ones are longer to keep the number of file switches low.
 * `hidden` skips textblocks the writer can't see, such as filtered checklist rows.
 */
export function listenScript(
  doc: PMNode,
  { firstChunk = 240, laterChunks = 1600, hidden = () => false }: { firstChunk?: number; laterChunks?: number; hidden?: (pos: number) => boolean } = {},
): ListenChunk[] {
  const chunks: ListenChunk[] = [];
  let chunk: ListenChunk = { text: "", pieces: [], sentences: [] };
  for (const block of spokenBlocks(doc, hidden)) {
    for (const sentence of sentenceSpans(block.text)) {
      let last: Piece | undefined = chunk.pieces[chunk.pieces.length - 1];
      // Within a block the original spacing joins sentences; between blocks, a break.
      const lead = last?.block === block ? sentence.start - (last.blockStart + last.length) : chunk.text ? BLOCK_BREAK.length : 0;
      const limit = chunks.length ? laterChunks : firstChunk;
      if (chunk.text && chunk.text.length + lead + sentence.end - sentence.start > limit) {
        chunks.push(chunk);
        chunk = { text: "", pieces: [], sentences: [] };
        last = undefined;
      }
      let start: number;
      if (last?.block === block) {
        start = chunk.text.length + sentence.start - (last.blockStart + last.length);
        chunk.text += block.text.slice(last.blockStart + last.length, sentence.end);
        last.length = sentence.end - last.blockStart;
      } else {
        if (chunk.text) chunk.text += BLOCK_BREAK;
        start = chunk.text.length;
        chunk.text += block.text.slice(sentence.start, sentence.end);
        chunk.pieces.push({ block, blockStart: sentence.start, chunkStart: start, length: sentence.end - sentence.start });
      }
      chunk.sentences.push({ start, end: start + sentence.end - sentence.start });
    }
  }
  if (chunk.text) chunks.push(chunk);
  return chunks;
}

/**
 * Current document range for `span` of `chunk`. `edits` maps positions from the
 * document the script was built from to the current one; null when the text is gone.
 */
export function docRange(chunk: ListenChunk, span: TextSpan, edits: Mappable): { from: number; to: number } | null {
  let piece: Piece | undefined;
  for (const candidate of chunk.pieces) if (candidate.chunkStart <= span.start) piece = candidate;
  if (!piece || span.start > piece.chunkStart + piece.length) return null;
  const { block, blockStart, chunkStart, length } = piece;
  const at = (offset: number) => posFor(block, blockStart + Math.min(offset, chunkStart + length) - chunkStart);
  const from = edits.mapResult(at(span.start), 1);
  const to = edits.mapResult(at(span.end), -1);
  if (from.deleted && to.deleted) return null;
  return to.pos > from.pos ? { from: from.pos, to: to.pos } : null;
}

/** Flat `[start, length, ms]` triples from the synthesizer, in spoken order. */
export type WordTimes = readonly number[];

/** Index of the last word starting at or before `ms`, or -1 before the first word. */
export function wordAt(words: WordTimes, ms: number): number {
  let lo = 0;
  let hi = words.length / 3 - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid * 3 + 2] <= ms) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * Start time in seconds of each sentence: the time of its first spoken word. A sentence
 * the synthesizer gave no words (an ellipsis, a lone symbol) takes the next sentence's
 * start, so it never displaces the sentence actually playing; one at the end never plays.
 */
export function sentenceStarts(chunk: ListenChunk, words: WordTimes): number[] {
  const starts: number[] = [];
  let word = 0;
  for (const sentence of chunk.sentences) {
    while (word < words.length / 3 && words[word * 3] < sentence.start) word++;
    const inside = word < words.length / 3 && words[word * 3] < sentence.end;
    starts.push(inside ? words[word * 3 + 2] / 1000 : NaN);
  }
  let next = Infinity;
  for (let index = starts.length - 1; index >= 0; index--) {
    if (Number.isNaN(starts[index])) starts[index] = next;
    else next = starts[index];
  }
  return starts;
}

/** Index of the sentence playing at `seconds`. */
export function sentenceAt(starts: readonly number[], seconds: number): number {
  let index = 0;
  while (index + 1 < starts.length && starts[index + 1] <= seconds) index++;
  return index;
}
