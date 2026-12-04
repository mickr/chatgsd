import { invoke } from "@tauri-apps/api/core";
import { certaintyFor } from "./meaning";
import { formatLensError, inTurn, resetGatewayQueue } from "./queue";
import type { LensBlock, LensMark, LensRole, LensSentence } from "./types";

export const MIN_ROLE_SENTENCES = 5;
export const MAX_ROLE_SENTENCES = 150;
const MAX_CACHE_ENTRIES = 64;

const VALID_ROLES = new Set<LensRole>(["main", "cornerstone", "key_fact"]);

export type RoleEligibility = "too_short" | "too_long" | "ok";

export interface LensRoled {
  role: string | null;
  agreeing: number;
}

export interface LabelRolesOptions {
  signal?: AbortSignal;
  onError?: (message: string) => void;
}

interface IndexedSentence {
  block: number;
  sentence: LensSentence;
}

const cache = new Map<string, LensRoled[]>();

/** Clears the session whole-note role cache (intended for tests). */
export function clearRolesCache(): void {
  cache.clear();
  resetGatewayQueue();
}

function isLensRole(value: string | null | undefined): value is LensRole {
  return typeof value === "string" && VALID_ROLES.has(value as LensRole);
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

function cacheKey(sentences: readonly string[]): string {
  return JSON.stringify(sentences);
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
    const item = results[i];
    if (!item) continue;
    const certainty = certaintyFor(item.agreeing);
    if (!certainty || !isLensRole(item.role)) continue;
    const { block, sentence } = entries[i];
    marks.push({
      kind: "role",
      block,
      start: sentence.start,
      end: sentence.end,
      role: item.role,
      certainty,
    });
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
export function hasCachedRoles(blocks: readonly LensBlock[]): boolean {
  if (roleEligibility(blocks) !== "ok") return false;
  const texts = collectSentences(blocks).map((entry) => entry.sentence.text);
  return cache.has(cacheKey(texts));
}

/** Builds role marks synchronously from a cached whole-note result without calling the backend. */
export function cachedRoleMarks(blocks: readonly LensBlock[]): LensMark[] {
  const entries = collectSentences(blocks);
  if (entries.length < MIN_ROLE_SENTENCES || entries.length > MAX_ROLE_SENTENCES) return [];
  const cached = cache.get(cacheKey(entries.map((entry) => entry.sentence.text)));
  if (!cached) return [];
  return marksFromRoles(entries, cached);
}

/**
 * Labels whole-note structural roles (main point, cornerstone, key fact) in one
 * gateway call through the shared one-at-a-time queue, cached for the session
 * by the exact list of sentences. Notes outside 5..150 sentences are not sent.
 */
export async function labelRoles(
  blocks: readonly LensBlock[],
  options?: LabelRolesOptions,
): Promise<LensMark[]> {
  if (roleEligibility(blocks) !== "ok") return [];
  const entries = collectSentences(blocks);
  const texts = entries.map((entry) => entry.sentence.text);
  const key = cacheKey(texts);

  const existing = cache.get(key);
  if (existing) return marksFromRoles(entries, existing);
  if (options?.signal?.aborted) return [];

  let errorMessage: string | null = null;
  try {
    await inTurn(async () => {
      if (options?.signal?.aborted || cache.has(key)) return;
      const results = await invoke<LensRoled[]>("lens_roles", { sentences: texts });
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
