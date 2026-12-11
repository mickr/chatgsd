import type { LensSentence } from "./types";

const SEGMENTER = new Intl.Segmenter("en", { granularity: "sentence" });

/**
 * Common abbreviations that end with a period before a following word, where
 * UAX #29 sentence segmentation splits prematurely.
 */
const ABBREVIATION =
  /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|vs|Fig|No|Vol|cf|e\.g|i\.e)\.$/i;

/** Month abbreviations that only stay attached when followed by a day number. */
const MONTH_ABBR = /(?:^|[\s(])(?:Jan|Feb|Mar|Apr|Aug|Sep|Sept|Oct|Nov|Dec)\.$/;

/** Citation markers detached by UAX #29 onto the start of the next segment. */
const LEADING_CITATION = /^(\s*(?:\[\d+\])+(?:\s*\[\d+\])*)(\s*)/;

const ENDS_SENTENCE = /[.?!]["”'’)\]]?$/;
const TRAILING_CITATIONS = /(?:\s*\[\d+\])+$/;
const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

const MIN_WORDS = 4;

interface Span {
  start: number;
  end: number;
}

function wordCount(sentence: string): number {
  const withoutCitations = sentence.replace(TRAILING_CITATIONS, "").trim();
  if (!withoutCitations) return 0;
  return withoutCitations.split(/\s+/).filter((token) => HAS_WORD_CHAR.test(token)).length;
}

function continuesAcrossAbbreviation(prevText: string, nextText: string): boolean {
  const prev = prevText.trimEnd();
  const next = nextText.trimStart();
  if (!next) return false;
  if (ABBREVIATION.test(prev)) return true;
  if (MONTH_ABBR.test(prev) && /^\d/.test(next)) return true;
  return false;
}

/**
 * Splits a block's rendered text into trimmed sentence spans with exact UTF-16
 * offsets, keeping soft wraps, common abbreviations and citation markers inside
 * their sentence.
 */
export function sentenceSpans(text: string): Span[] {
  if (!text.trim()) return [];
  const raw: Span[] = [];
  // Markdown soft wraps are not sentence boundaries; keep UTF-16 positions unchanged.
  for (const part of SEGMENTER.segment(text.replace(/[\r\n]/g, " "))) {
    raw.push({ start: part.index, end: part.index + part.segment.length });
  }
  if (!raw.length) return [];

  // Rejoin splits caused by common abbreviations.
  const merged: Span[] = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const next = raw[i];
    if (continuesAcrossAbbreviation(text.slice(prev.start, prev.end), text.slice(next.start, next.end))) {
      prev.end = next.end;
    } else {
      merged.push(next);
    }
  }

  // Keep trailing citation markers ("[2]", "[3][4]") attached to the sentence they cite.
  const attached: Span[] = [];
  for (const span of merged) {
    const prev = attached[attached.length - 1];
    if (prev && ENDS_SENTENCE.test(text.slice(prev.start, prev.end).trimEnd())) {
      const slice = text.slice(span.start, span.end);
      const match = LEADING_CITATION.exec(slice);
      if (match) {
        prev.end = span.start + match[1].length;
        const remainderStart = span.start + match[0].length;
        if (remainderStart < span.end) {
          attached.push({ start: remainderStart, end: span.end });
        }
        continue;
      }
    }
    attached.push(span);
  }

  const spans: Span[] = [];
  for (const span of attached) {
    let { start, end } = span;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (start < end) spans.push({ start, end });
  }
  return spans;
}

/**
 * Sentences of a block for the reading lens. Sentences under four words are
 * dropped because short titles and fragments were unstable in testing.
 */
export function sentencesIn(text: string): LensSentence[] {
  return sentenceSpans(text)
    .map(({ start, end }) => ({ text: text.slice(start, end), start, end }))
    .filter((sentence) => wordCount(sentence.text) >= MIN_WORDS);
}
