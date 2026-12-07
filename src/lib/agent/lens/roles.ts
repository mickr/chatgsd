import { invoke } from "@tauri-apps/api/core";
import type { LineLens, RatedLine } from "./feedback";
import { certaintyFor, RUNS_PER_VOTE } from "./meaning";
import { formatLensError, inTurn, resetGatewayQueue } from "./queue";
import type { LensBlock, LensHeading, LensMark, LensModelRole, LensSentence } from "./types";

export const MIN_ROLE_SENTENCES = 5;
export const MAX_ROLE_SENTENCES = 150;
const MAX_CACHE_ENTRIES = 64;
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

/** Clears the session whole-note role cache (intended for tests). */
export function clearRolesCache(): void {
  cache.clear();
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

function remember(key: string, results: LensRoled[]): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, results);
}

function marksFromRoles(
  entries: readonly IndexedSentence[],
  results: readonly LensRoled[],
): LensMark[] {
  const marks: LensMark[] = [];
  for (let i = 0; i < entries.length; i++) {
    const { block, sentence } = entries[i];
    const drawn = lensDraws(results[i]);
    if (drawn) marks.push({ kind: "role", block, start: sentence.start, end: sentence.end, ...drawn });
    if (results[i].riskAgreeing >= 2) {
      marks.push({
        kind: "risk", block, start: sentence.start, end: sentence.end,
        certainty: results[i].riskAgreeing === 3 ? "solid" : "dotted",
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
  return cache.has(cacheKey(texts, isListNote(blocks), headings));
}

/** Builds the lens's role marks synchronously from a cached whole-note result without calling the backend. */
export function cachedRoleMarks(blocks: readonly LensBlock[], headings: readonly LensHeading[] = []): LensMark[] {
  const entries = collectSentences(blocks);
  if (entries.length < MIN_ROLE_SENTENCES || entries.length > MAX_ROLE_SENTENCES) return [];
  const cached = cache.get(cacheKey(entries.map((entry) => entry.sentence.text), isListNote(blocks), headings));
  if (!cached) return [];
  return marksFromRoles(entries, cached);
}

/** The note's sentences, shape and cached role results, as the roles call sees them. */
export function noteLines(blocks: readonly LensBlock[], headings: readonly LensHeading[] = []): NoteLines {
  const sentences = collectSentences(blocks);
  const listed = isListNote(blocks);
  const results =
    roleEligibility(blocks) === "ok"
      ? cache.get(cacheKey(sentences.map((entry) => entry.sentence.text), listed, headings)) ?? null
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
  return {
    role: lensDraws(item)?.role ?? null,
    voted: modelRole(item?.role),
    agreeing: item?.agreeing ?? 0,
  };
}

/** What a lens role mark still standing on a line says of it once the cache no longer holds the note. */
function standingLens(mark: LensMark | null): LineLens | null {
  if (mark?.kind !== "role" || mark.role === "picked") return null;
  const agreeing = mark.certainty === "solid" ? RUNS_PER_VOTE : DOTTED_ROLE_AGREEING;
  return { role: mark.role, voted: mark.role, agreeing };
}

/**
 * The line at `place` of the note `lines` describes, ready to rate. The lens's
 * view comes from the cached result while it holds the note, otherwise from
 * `standing`, a role mark the lens gave the line that still stands after edits.
 */
export function ratedLine(
  note: string,
  lines: NoteLines,
  place: number,
  standing: LensMark | null = null,
): RatedLine {
  return {
    note,
    sentence: lines.sentences[place].sentence.text,
    place,
    size: lines.sentences.length,
    listed: lines.listed,
    lens: lines.results ? lineLens(lines.results[place]) : standingLens(standing),
  };
}

/**
 * Labels whole-note structural roles (main point, cornerstone, key fact) in one
 * gateway call through the shared one-at-a-time queue, cached for the session
 * by the exact list of sentences and whether the note is mostly list lines.
 * Notes outside 5..150 sentences are not sent. The marks are the lens's own,
 * before the writer's verdicts.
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
  const key = cacheKey(texts, notes, headings);

  const existing = cache.get(key);
  if (existing) return marksFromRoles(entries, existing);
  if (options?.signal?.aborted) return [];

  let errorMessage: string | null = null;
  try {
    await inTurn(async () => {
      if (options?.signal?.aborted || cache.has(key)) return;
      const results = await invoke<LensRoled[]>("lens_roles", { sentences: texts, headings, notes });
      remember(key, results);
    });
  } catch (error) {
    errorMessage = formatLensError(error);
  }

  if (options?.signal?.aborted) return [];
  if (errorMessage !== null) {
    options?.onError?.(errorMessage);
    return [];
  }

  const cached = cache.get(key);
  return cached ? marksFromRoles(entries, cached) : [];
}
