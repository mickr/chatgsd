import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { LineLens, RatedLine } from "./feedback";
import { certaintyFor, RUNS_PER_VOTE, voteCount } from "./meaning";
import { formatLensError, inTurn, resetGatewayQueue } from "./queue";
import type { LensBlock, LensHeading, LensMark, LensModelRole, LensSentence } from "./types";

export const MIN_ROLE_SENTENCES = 5;
export const ROLE_WINDOW_SENTENCES = 400;
export const MAX_ROLE_SENTENCES = 2400;
const MIN_HEADING_WINDOW = 200;
const MIN_TAIL_SENTENCES = 40;
const MAX_CACHE_ENTRIES = 64;
const MAX_WINDOW_CACHE_ENTRIES = 128;
/** The importance filter applies to notes that are mostly list lines. */
const NOTES_LIST_SHARE = 0.5;

/** A role stands when two of the three runs give one, so a dotted role had two agreeing. */
const DOTTED_ROLE_AGREEING = 2;

const MODEL_ROLES = new Set<LensModelRole>(["main", "cornerstone", "key_fact"]);

export type RoleEligibility = "too_short" | "too_long" | "ok";

export interface LensRoled {
  role: string | null;
  agreeing: number;
  /** The filter turned the line down: `role` is what the vote settled, but the lens doesn't draw it. */
  dropped: boolean;
  riskAgreeing: number;
}

export interface LabelRolesOptions {
  headings?: readonly LensHeading[];
  signal?: AbortSignal;
  onError?: (message: string) => void;
}

export interface IndexedSentence {
  block: number;
  sentence: LensSentence;
}

export interface RoleWindow {
  start: number;
  end: number;
  headings: readonly LensHeading[];
}

/** A note as the roles call sees it. */
export interface NoteLines {
  /** Every sentence in the order the call sends them: a line's place is its index here. */
  sentences: readonly IndexedSentence[];
  /** The note is mostly list lines. */
  listed: boolean;
  /** The lens's result per sentence, or null when the session cache doesn't hold this exact note. */
  results: readonly LensRoled[] | null;
}

const cache = new Map<string, LensRoled[]>();
const windowCache = new Map<string, LensRoled[]>();

const readings = z.array(z.object({
  role: z.string().nullable(), agreeing: voteCount, dropped: z.boolean(), riskAgreeing: voteCount,
}));

/** Clears the session whole-note role cache (intended for tests). */
export function clearRolesCache(): void {
  cache.clear();
  windowCache.clear();
  resetGatewayQueue();
}

function modelRole(value: string | null | undefined): LensModelRole | null {
  return typeof value === "string" && MODEL_ROLES.has(value as LensModelRole)
    ? (value as LensModelRole)
    : null;
}

/** What the lens draws on a line: a role with its certainty, or nothing. */
function lensDraws(item: LensRoled | undefined): { role: LensModelRole; certainty: "solid" | "dotted" } | null {
  if (!item || item.dropped) return null;
  const role = modelRole(item.role);
  const certainty = certaintyFor(item.agreeing);
  return role && certainty ? { role, certainty } : null;
}

function collectSentences(blocks: readonly LensBlock[]): IndexedSentence[] {
  const entries: IndexedSentence[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    for (const sentence of blocks[blockIndex].sentences) {
      entries.push({ block: blockIndex, sentence });
    }
  }
  return entries;
}

function isListNote(blocks: readonly LensBlock[]): boolean {
  return blocks.filter((block) => block.listed).length >= blocks.length * NOTES_LIST_SHARE;
}

function cacheKey(sentences: readonly string[], notes: boolean, headings: readonly LensHeading[]): string {
  return JSON.stringify([notes, headings, sentences]);
}

function windowCacheKey(
  sentences: readonly string[],
  notes: boolean,
  headings: readonly LensHeading[],
  offset: number,
  size: number,
): string {
  return JSON.stringify([notes, notes ? [offset, size] : null, headings, sentences]);
}

function rememberIn(store: Map<string, LensRoled[]>, limit: number, key: string, results: LensRoled[]): void {
  if (store.has(key)) {
    store.delete(key);
  } else if (store.size >= limit) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, results);
}

function headingsForWindow(
  headings: readonly LensHeading[],
  start: number,
  end: number,
  isLast: boolean,
): readonly LensHeading[] {
  if (start === 0 && isLast) return headings;

  const ancestors: LensHeading[] = [];
  for (const heading of headings) {
    if (heading.before >= start) break;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1].level >= heading.level) {
      ancestors.pop();
    }
    ancestors.push(heading);
  }
  for (const heading of headings) {
    if (heading.before < start) continue;
    if (heading.before > start) break;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1].level >= heading.level) {
      ancestors.pop();
    }
  }

  const inside: LensHeading[] = [];
  for (const heading of headings) {
    if (heading.before < start) continue;
    if (isLast ? heading.before > end : heading.before >= end) break;
    inside.push({ before: heading.before - start, level: heading.level, text: heading.text });
  }

  return [
    ...ancestors.map((heading) => ({ before: 0, level: heading.level, text: heading.text })),
    ...inside,
  ];
}

/**
 * Splits a note's sentence range into windows of at most `ROLE_WINDOW_SENTENCES`.
 * Notes up to `ROLE_WINDOW_SENTENCES` stay in one whole-note window; longer notes
 * snap cuts to the outermost section heading in `[start + 200, maxEnd]` and carry
 * active parent headings into the next window for structural context.
 */
export function roleWindows(sentenceCount: number, headings: readonly LensHeading[] = []): RoleWindow[] {
  if (sentenceCount <= ROLE_WINDOW_SENTENCES) {
    return [{ start: 0, end: sentenceCount, headings }];
  }

  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (sentenceCount - start > ROLE_WINDOW_SENTENCES) {
    const remaining = sentenceCount - start;
    const maxEnd = start + Math.min(ROLE_WINDOW_SENTENCES, remaining - MIN_TAIL_SENTENCES);
    const minEnd = start + Math.min(MIN_HEADING_WINDOW, maxEnd - start);

    const levelByCut = new Map<number, number>();
    for (const heading of headings) {
      if (heading.before < minEnd) continue;
      if (heading.before > maxEnd) break;
      const existing = levelByCut.get(heading.before);
      if (existing === undefined || heading.level < existing) {
        levelByCut.set(heading.before, heading.level);
      }
    }

    let cut: number | null = null;
    let bestLevel = Infinity;
    for (const [before, level] of levelByCut) {
      if (level < bestLevel || (level === bestLevel && (cut === null || before > cut))) {
        bestLevel = level;
        cut = before;
      }
    }

    const end = cut ?? maxEnd;
    ranges.push({ start, end });
    start = end;
  }
  ranges.push({ start, end: sentenceCount });

  return ranges.map((range, index) => ({
    start: range.start,
    end: range.end,
    headings: headingsForWindow(headings, range.start, range.end, index === ranges.length - 1),
  }));
}

function reconcileWindowRoles(results: readonly LensRoled[]): LensRoled[] {
  let bestIndex = -1;
  let bestAgreeing = -1;
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (!item.dropped && item.role === "main" && item.agreeing > bestAgreeing) {
      bestAgreeing = item.agreeing;
      bestIndex = i;
    }
  }
  return results.map((item, i) =>
    !item.dropped && item.role === "main" && i !== bestIndex
      ? { ...item, role: "cornerstone" }
      : item,
  );
}

function resolveCachedRoles(
  texts: readonly string[],
  notes: boolean,
  headings: readonly LensHeading[],
): LensRoled[] | null {
  const key = cacheKey(texts, notes, headings);
  const existing = cache.get(key);
  if (existing) return existing;

  const windows = roleWindows(texts.length, headings);
  const parts: LensRoled[][] = [];
  for (const window of windows) {
    const slice = texts.slice(window.start, window.end);
    const cached = windowCache.get(windowCacheKey(slice, notes, window.headings, window.start, texts.length));
    if (!cached) return null;
    parts.push(cached);
  }

  const combined = windows.length === 1 ? parts[0] : reconcileWindowRoles(parts.flat());
  rememberIn(cache, MAX_CACHE_ENTRIES, key, combined);
  return combined;
}

function marksFromRoles(
  entries: readonly IndexedSentence[],
  results: readonly LensRoled[],
): LensMark[] {
  const marks: LensMark[] = [];
  for (let i = 0; i < entries.length; i++) {
    const { block, sentence } = entries[i];
    const item = results[i];
    const drawn = lensDraws(item);
    if (drawn) marks.push({ kind: "role", block, start: sentence.start, end: sentence.end, ...drawn });
    if ((item?.riskAgreeing ?? 0) >= 2) {
      marks.push({
        kind: "risk", block, start: sentence.start, end: sentence.end,
        certainty: item.riskAgreeing === 3 ? "solid" : "dotted",
      });
    }
  }
  return marks;
}

/** Whether a note's sentence count is eligible for whole-note role detection. */
export function roleEligibility(blocks: readonly LensBlock[]): RoleEligibility {
  let count = 0;
  for (const block of blocks) {
    count += block.sentences.length;
    if (count > MAX_ROLE_SENTENCES) return "too_long";
  }
  if (count < MIN_ROLE_SENTENCES) return "too_short";
  return "ok";
}

/** Whether the exact sentence list of `blocks` already has a cached roles result. */
export function hasCachedRoles(blocks: readonly LensBlock[], headings: readonly LensHeading[] = []): boolean {
  if (roleEligibility(blocks) !== "ok") return false;
  const texts = collectSentences(blocks).map((entry) => entry.sentence.text);
  return resolveCachedRoles(texts, isListNote(blocks), headings) !== null;
}

/** Builds the lens's role marks synchronously from a cached whole-note result without calling the backend. */
export function cachedRoleMarks(blocks: readonly LensBlock[], headings: readonly LensHeading[] = []): LensMark[] {
  const entries = collectSentences(blocks);
  if (entries.length < MIN_ROLE_SENTENCES || entries.length > MAX_ROLE_SENTENCES) return [];
  const cached = resolveCachedRoles(
    entries.map((entry) => entry.sentence.text),
    isListNote(blocks),
    headings,
  );
  if (!cached) return [];
  return marksFromRoles(entries, cached);
}

/** The note's sentences, shape and cached role results, as the roles call sees them. */
export function noteLines(blocks: readonly LensBlock[], headings: readonly LensHeading[] = []): NoteLines {
  const sentences = collectSentences(blocks);
  const listed = isListNote(blocks);
  const results =
    roleEligibility(blocks) === "ok"
      ? resolveCachedRoles(sentences.map((entry) => entry.sentence.text), listed, headings)
      : null;
  return { sentences, listed, results };
}

/** The place of `block`'s sentence at `offset`, the next one when `offset` falls between two, or -1 when the block has none. */
export function placeAt(lines: NoteLines, block: number, offset: number): number {
  let last = -1;
  for (let place = 0; place < lines.sentences.length; place++) {
    const entry = lines.sentences[place];
    if (entry.block !== block) continue;
    if (offset <= entry.sentence.end) return place;
    last = place;
  }
  return last;
}

/** What the lens made of a line, as the feedback file keeps it. */
export function lineLens(item: LensRoled | undefined): LineLens {
  const riskAgreeing = item?.riskAgreeing ?? 0;
  return {
    role: lensDraws(item)?.role ?? null,
    voted: modelRole(item?.role),
    agreeing: item?.agreeing ?? 0,
    ...(riskAgreeing > 0 ? { riskAgreeing } : {}),
  };
}

/** What lens role or risk marks still standing on a line say of it once the cache no longer holds the note. */
function standingLens(mark: LensMark | null, riskMark: LensMark | null = null): LineLens | null {
  const role: LensModelRole | null = mark?.kind === "role" && mark.role !== "picked" ? mark.role : null;
  const hasRisk = riskMark?.kind === "risk" && !riskMark.writer;
  if (!role && !hasRisk) return null;
  const agreeing = role && mark?.kind === "role" ? (mark.certainty === "solid" ? RUNS_PER_VOTE : DOTTED_ROLE_AGREEING) : 0;
  const riskAgreeing = hasRisk ? (riskMark.certainty === "solid" ? RUNS_PER_VOTE : DOTTED_ROLE_AGREEING) : 0;
  return {
    role,
    voted: role,
    agreeing,
    ...(riskAgreeing > 0 ? { riskAgreeing } : {}),
  };
}

/**
 * The line at `place` of the note `lines` describes, ready to rate. The lens's
 * view comes from the cached result while it holds the note, otherwise from
 * `standing` and `standingRisk`, marks the lens gave the line that still stand
 * after edits.
 */
export function ratedLine(
  note: string,
  lines: NoteLines,
  place: number,
  standing: LensMark | null = null,
  standingRisk: LensMark | null = null,
): RatedLine {
  return {
    note,
    sentence: lines.sentences[place].sentence.text,
    place,
    size: lines.sentences.length,
    listed: lines.listed,
    lens: lines.results ? lineLens(lines.results[place]) : standingLens(standing, standingRisk),
  };
}

/**
 * Labels whole-note structural roles (main point, cornerstone, key fact) and
 * risks through the shared one-at-a-time queue. Notes up to
 * `ROLE_WINDOW_SENTENCES` go in one call; longer notes up to
 * `MAX_ROLE_SENTENCES` run across section-aligned windows cached independently,
 * keeping one main point across the note and demoting other section mains to
 * cornerstones. The marks are the lens's own, before the writer's verdicts.
 */
export async function labelRoles(
  blocks: readonly LensBlock[],
  options?: LabelRolesOptions,
): Promise<LensMark[]> {
  if (roleEligibility(blocks) !== "ok") return [];
  const entries = collectSentences(blocks);
  const texts = entries.map((entry) => entry.sentence.text);
  const notes = isListNote(blocks);
  const headings = options?.headings ?? [];

  const existing = resolveCachedRoles(texts, notes, headings);
  if (existing) return marksFromRoles(entries, existing);
  if (options?.signal?.aborted) return [];

  const windows = roleWindows(texts.length, headings);
  let errorMessage: string | null = null;
  for (const window of windows) {
    if (options?.signal?.aborted) return [];
    const slice = texts.slice(window.start, window.end);
    const wKey = windowCacheKey(slice, notes, window.headings, window.start, texts.length);
    if (windowCache.has(wKey)) continue;

    try {
      await inTurn(async () => {
        if (options?.signal?.aborted || windowCache.has(wKey)) return;
        const payload =
          windows.length === 1
            ? { sentences: slice, headings: window.headings, notes }
            : { sentences: slice, headings: window.headings, notes, offset: window.start, size: texts.length };
        const results = readings.length(slice.length).safeParse(await invoke<unknown>("lens_roles", payload));
        if (!results.success) throw new Error("Incomplete main idea or risk checks. Try again.");
        rememberIn(windowCache, MAX_WINDOW_CACHE_ENTRIES, wKey, results.data);
      });
    } catch (error) {
      errorMessage = formatLensError(error);
      break;
    }
  }

  if (options?.signal?.aborted) return [];
  if (errorMessage !== null) {
    options?.onError?.(errorMessage);
    return [];
  }

  const cached = resolveCachedRoles(texts, notes, headings);
  return cached ? marksFromRoles(entries, cached) : [];
}
