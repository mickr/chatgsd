import type { TranscriptItem } from "../../../context/AgentContext";
import { plain, SOURCE_READS } from "../citations";
import type { BackingVerdict, LensBlock, LensMark } from "./types";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

/**
 * Cap used by `events::recorded_output` (18,000 head + 12,000 tail = 30,000 chars,
 * spliced with `\n…\n` to 30,003 chars) and `mcp::render_up_to` (30,000 chars plus
 * a cut notice). Outputs within 1% of the cap (29,700+ chars) are also treated as
 * clipped in case a recorded output lands right at the ceiling without a marker.
 */
export const RECORDED_OUTPUT_CAP = 30_000;
const RECORDED_OUTPUT_NEAR_CAP = Math.floor(RECORDED_OUTPUT_CAP * 0.99);
const EVENTS_CLIP_MARKER = "\n…\n";
const MCP_CLIP_SUFFIX = "[Cut here for length. Ask the tool for less at a time.]";
const TRANSCRIPT_CLIP_MARKER =
  "Transcript, only the parts around what was searched for and quoted (";

const MONTH =
  "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
const DATE_RE = new RegExp(`\\b${MONTH} \\d{1,2}\\b`, "g");
const NUMBER_RE = /(?<![\p{L}\d_])\$?(?:\d[\d,.:]*\d|\d)%?/gu;
const SOURCE_NUMBER_RE = /\d[\d,.:]*\d|\d/g;
const QUOTE_RE =
  /"([^"\n]+)"|“([^”\n]+)”|(?:^|[\s([—–-])‘([^’\n]+)’(?=$|[\s.,;:!?)\]])/g;
const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

interface ExtractedSpecific {
  kind: "date" | "number" | "quote";
  start: number;
  end: number;
  /** Rendered text highlighted in the block. */
  specific: string;
  /** Normalized lookup key: unquoted text for quotes, digit form for numbers, raw date for dates. */
  needle: string;
}

interface IndexedRead {
  id: string;
  output: string;
  sent: string;
  outputNumbers: Set<string>;
  sentNumbers: Set<string>;
  clipped: boolean;
}

/** Digits and internal `.` / `:`, so `$1,800 ms` and `1800ms` compare equal. */
function digits(text: string): string {
  return text.replace(/[^\d.:]/g, "");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isClippedOutput(output: string): boolean {
  if (output.endsWith(MCP_CLIP_SUFFIX)) return true;
  if (output.includes(TRANSCRIPT_CLIP_MARKER)) return true;
  if (output.length >= RECORDED_OUTPUT_CAP && output.includes(EVENTS_CLIP_MARKER)) return true;
  // Conservative 1% margin below the 30k cap when no explicit marker is present.
  return output.length >= RECORDED_OUTPUT_NEAR_CAP;
}

function indexReads(itemsBefore: TranscriptItem[]): IndexedRead[] {
  const reads: IndexedRead[] = [];
  for (const item of itemsBefore) {
    if (item.type !== "tool" || !item.ok || !item.output || !SOURCE_READS.has(item.name)) continue;
    const output = plain(item.output);
    const sent = plain(JSON.stringify(item.input ?? null));
    reads.push({
      id: (item as ToolItem).id,
      output,
      sent,
      outputNumbers: new Set((output.match(SOURCE_NUMBER_RE) ?? []).map(digits)),
      sentNumbers: new Set((sent.match(SOURCE_NUMBER_RE) ?? []).map(digits)),
      clipped: isClippedOutput(item.output),
    });
  }
  return reads;
}

function overlaps(taken: Array<{ start: number; end: number }>, start: number, end: number): boolean {
  return taken.some((span) => start < span.end && end > span.start);
}

function quoteWordCount(inner: string): number {
  return inner
    .trim()
    .split(/\s+/)
    .filter((word) => HAS_WORD_CHAR.test(word)).length;
}

function isListOrdinal(text: string, start: number, end: number, raw: string): boolean {
  if (!/^\d+$/.test(raw)) return false;
  const before = text.slice(0, start);
  const atLineStart = /(?:^|\n)[ \t]*$/.test(before);
  if (!atLineStart) return false;
  return /^[.)](?:\s|$)/.test(text.slice(end));
}

function isCitationMarker(text: string, start: number, end: number, raw: string): boolean {
  if (!/^\d+$/.test(raw)) return false;
  return text[start - 1] === "[" && text[end] === "]";
}

function isBareSmallInteger(raw: string): boolean {
  return /^\d$/.test(raw);
}

function specificsInBlock(text: string): ExtractedSpecific[] {
  const found: ExtractedSpecific[] = [];
  const taken: Array<{ start: number; end: number }> = [];

  // 1. Quoted strings of three or more words.
  for (const match of text.matchAll(QUOTE_RE)) {
    const inner = match[1] ?? match[2] ?? match[3] ?? "";
    if (quoteWordCount(inner) < 3) continue;
    const needle = plain(inner);
    if (!needle) continue;
    // The third alternative includes a leading boundary character; trim to the opening quote.
    const full = match[0];
    const lead = match[3] !== undefined && full[0] !== "‘" ? 1 : 0;
    const start = match.index + lead;
    const end = match.index + full.length;
    const specific = text.slice(start, end);
    found.push({ kind: "quote", start, end, specific, needle });
    taken.push({ start, end });
  }

  // 2. Dates written as a month name and day.
  for (const match of text.matchAll(DATE_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    if (overlaps(taken, start, end)) continue;
    found.push({ kind: "date", start, end, specific: match[0], needle: plain(match[0]) });
    taken.push({ start, end });
  }

  // 3. Numbers with `$`, `%`, and unit-free digits.
  for (const match of text.matchAll(NUMBER_RE)) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    if (overlaps(taken, start, end)) continue;
    if (isBareSmallInteger(raw)) continue;
    if (isListOrdinal(text, start, end, raw)) continue;
    if (isCitationMarker(text, start, end, raw)) continue;
    const key = digits(raw);
    if (!key) continue;
    found.push({ kind: "number", start, end, specific: raw, needle: key });
    taken.push({ start, end });
  }

  found.sort((a, b) => a.start - b.start);
  return found;
}

function holdsDate(text: string, date: string): boolean {
  const pattern = new RegExp(`\\b${escapeRegExp(date)}(?!\\d)`);
  return pattern.test(text);
}

/** The writer's own messages, as one plain text and the numbers in it. */
function writersWords(itemsBefore: TranscriptItem[]): { text: string; numbers: Set<string> } {
  const text = plain(
    itemsBefore.flatMap((item) => (item.type === "user" ? [item.text] : [])).join("\n"),
  );
  return { text, numbers: new Set((text.match(SOURCE_NUMBER_RE) ?? []).map(digits)) };
}

function saidByWriter(
  writer: { text: string; numbers: Set<string> },
  specific: ExtractedSpecific,
): boolean {
  if (specific.kind === "number") return writer.numbers.has(specific.needle);
  if (specific.kind === "date") return holdsDate(writer.text, specific.needle);
  return writer.text.includes(specific.needle);
}

function vouchingRead(reads: IndexedRead[], specific: ExtractedSpecific): IndexedRead | null {
  for (const read of reads) {
    if (specific.kind === "number") {
      if (read.outputNumbers.has(specific.needle) && !read.sentNumbers.has(specific.needle)) {
        return read;
      }
    } else if (specific.kind === "date") {
      if (holdsDate(read.output, specific.needle) && !holdsDate(read.sent, specific.needle)) {
        return read;
      }
    } else {
      if (read.output.includes(specific.needle) && !read.sent.includes(specific.needle)) {
        return read;
      }
    }
  }
  return null;
}

/**
 * Checks numbers, dates and quotations in `blocks` against outside reads
 * recorded before the reply (`mcp_call` and `context_read`). Returns no marks
 * when there are no reads to check against, and none for what the writer said
 * themselves.
 */
export function backingMarks(blocks: LensBlock[], itemsBefore: TranscriptItem[]): LensMark[] {
  const reads = indexReads(itemsBefore);
  if (!reads.length) return [];
  const anyClipped = reads.some((read) => read.clipped);
  const writer = writersWords(itemsBefore);

  const marks: LensMark[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex];
    for (const specific of specificsInBlock(block.text)) {
      // A figure the writer gave needs no source, and no read can vouch for it.
      if (saidByWriter(writer, specific)) continue;
      const read = vouchingRead(reads, specific);
      const verdict: BackingVerdict = read ? "found" : anyClipped ? "unknown" : "missing";
      marks.push({
        kind: "backing",
        block: blockIndex,
        start: specific.start,
        end: specific.end,
        specific: specific.specific,
        verdict,
        readId: read ? read.id : null,
      });
    }
  }
  return marks;
}
