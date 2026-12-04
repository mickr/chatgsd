import { invoke } from "@tauri-apps/api/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { LensBlock, LensLabel, LensMark, LensSentence, LensVocabulary } from "./types";

const MAX_BATCH_SENTENCES = 12;
const CONTEXT_SENTENCES = 4;
export const MIN_REPLY_SENTENCES = 3;
const MAX_CACHE_ENTRIES = 4000;

const SKIP_VOCAB_NODES = new Set(["codeBlock", "frontmatter", "blockMath"]);
const BARE_REF_RE = /https?:\/\/[^\s)<>]+|\[\d+\]/g;

const VALID_LABELS = new Set<LensLabel>([
  "claim",
  "support",
  "reported",
  "concluded",
  "assumption",
  "hedge",
  "commitment",
  "recommendation",
  "question",
  "padding",
]);

export interface LensLabelled {
  label: string | null;
  agreeing: number;
}

export interface LabelBlocksOptions {
  signal?: AbortSignal;
  /** Called once if one or more batches fail; other batches' marks are kept. */
  onError?: (message: string) => void;
  /**
   * When set, only sentences in these block indices are fetched when uncached.
   * All blocks still supply context and return already-cached marks.
   */
  visibleBlocks?: ReadonlySet<number>;
}

interface IndexedSentence {
  index: number;
  block: number;
  sentence: LensSentence;
}

const cache = new Map<string, LensLabelled>();

/** Clears the session meaning-label cache (intended for tests). */
export function clearMeaningCache(): void {
  cache.clear();
  gatewayTurn = Promise.resolve();
}

function isLensLabel(value: string | null | undefined): value is LensLabel {
  return typeof value === "string" && VALID_LABELS.has(value as LensLabel);
}

/** The single rule mapping three-run vote agreement to mark certainty. */
export function certaintyFor(agreeing: number): "solid" | "dotted" | null {
  if (agreeing === 3) return "solid";
  if (agreeing === 2) return "dotted";
  return null;
}

/**
 * Chooses the labelling vocabulary for a note: `"research"` when the note has
 * three or more links (link marks or bare URLs) or `[n]` citation markers,
 * otherwise `"general"`.
 */
export function pickVocabulary(doc: PMNode): LensVocabulary {
  let refs = 0;

  doc.descendants((node) => {
    if (refs >= 3) return false;
    if (SKIP_VOCAB_NODES.has(node.type.name) || node.type.spec.code) return false;
    if (!node.isTextblock) return true;

    let prevLinkHref: string | null = null;
    node.forEach((child) => {
      if (refs >= 3) return;
      if (!child.isText || !child.text) {
        prevLinkHref = null;
        return;
      }
      const linkMark = child.marks.find((mark) => mark.type.name === "link");
      if (linkMark) {
        const href = typeof linkMark.attrs?.href === "string" ? linkMark.attrs.href : "";
        if (prevLinkHref !== href) {
          refs += 1;
          prevLinkHref = href;
        }
        return;
      }
      prevLinkHref = null;
      if (child.marks.some((mark) => mark.type.name === "code")) return;
      const matches = child.text.match(BARE_REF_RE);
      if (matches) refs += matches.length;
    });

    return false;
  });

  return refs >= 3 ? "research" : "general";
}

function formatError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

function cacheKey(vocabulary: LensVocabulary, sentence: string): string {
  return `${vocabulary}\0${sentence}`;
}

function remember(key: string, result: LensLabelled): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, result);
}

function batchUncached(
  blocks: readonly LensBlock[],
  allSentences: readonly IndexedSentence[],
  vocabulary: LensVocabulary,
  visibleBlocks?: ReadonlySet<number>,
): IndexedSentence[][] {
  const byBlock: IndexedSentence[][] = Array.from({ length: blocks.length }, () => []);
  const queued = new Set<string>();

  for (const entry of allSentences) {
    if (visibleBlocks && !visibleBlocks.has(entry.block)) continue;
    const key = cacheKey(vocabulary, entry.sentence.text);
    if (cache.has(key) || queued.has(key)) continue;
    queued.add(key);
    byBlock[entry.block].push(entry);
  }

  const batches: IndexedSentence[][] = [];
  let current: IndexedSentence[] = [];

  for (const entries of byBlock) {
    if (!entries.length) continue;

    if (entries.length > MAX_BATCH_SENTENCES) {
      if (current.length) {
        batches.push(current);
        current = [];
      }
      for (let i = 0; i < entries.length; i += MAX_BATCH_SENTENCES) {
        batches.push(entries.slice(i, i + MAX_BATCH_SENTENCES));
      }
      continue;
    }

    if (current.length > 0 && current.length + entries.length > MAX_BATCH_SENTENCES) {
      batches.push(current);
      current = [];
    }
    current.push(...entries);
  }

  if (current.length) batches.push(current);
  return batches;
}

let gatewayTurn: Promise<unknown> = Promise.resolve();

/**
 * One labelling call at a time. Each call is already three gateway requests,
 * and rapid edits or scrolling would otherwise hit Engine Room's per-minute limit.
 */
function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const run = gatewayTurn.then(task, task);
  gatewayTurn = run.catch(() => undefined);
  return run;
}

async function fetchBatch(
  vocabulary: LensVocabulary,
  sentences: string[],
  context: string[],
  signal?: AbortSignal,
): Promise<void> {
  await inTurn(async () => {
    if (signal?.aborted) return;
    const needed = sentences.filter((text) => !cache.has(cacheKey(vocabulary, text)));
    if (!needed.length) return;
    const results = await invoke<LensLabelled[]>("lens_label", {
      sentences: needed,
      context,
      vocabulary,
    });
    for (let i = 0; i < needed.length; i++) {
      remember(cacheKey(vocabulary, needed[i]), results[i] ?? { label: null, agreeing: 0 });
    }
  });
}

/** Builds meaning marks synchronously from labels already cached for `vocabulary`. */
export function cachedMeaningMarks(
  blocks: readonly LensBlock[],
  vocabulary: LensVocabulary,
): LensMark[] {
  const marks: LensMark[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    for (const sentence of blocks[blockIndex].sentences) {
      const cached = cache.get(cacheKey(vocabulary, sentence.text));
      const certainty = certaintyFor(cached?.agreeing ?? 0);
      if (!certainty || !isLensLabel(cached?.label)) continue;
      marks.push({
        kind: "meaning",
        block: blockIndex,
        start: sentence.start,
        end: sentence.end,
        label: cached.label,
        certainty,
      });
    }
  }
  return marks;
}

/** Whether any sentence in `blocks` (or `visibleBlocks`) still lacks a cached label. */
export function hasUncachedSentences(
  blocks: readonly LensBlock[],
  vocabulary: LensVocabulary,
  visibleBlocks?: ReadonlySet<number>,
): boolean {
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    if (visibleBlocks && !visibleBlocks.has(blockIndex)) continue;
    for (const sentence of blocks[blockIndex].sentences) {
      if (!cache.has(cacheKey(vocabulary, sentence.text))) return true;
    }
  }
  return false;
}

/**
 * Labels uncached sentences in `blocks` in sequential batches of up to 12,
 * passing the 4 preceding sentences of the note as context, caching per
 * `(vocabulary, sentence text)`. Notes with fewer than three labelled-size
 * sentences are not sent. Returns marks for every sentence with a label.
 */
export async function labelBlocks(
  blocks: readonly LensBlock[],
  vocabulary: LensVocabulary,
  options?: LabelBlocksOptions,
): Promise<LensMark[]> {
  const allSentences: IndexedSentence[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    for (const sentence of blocks[blockIndex].sentences) {
      allSentences.push({ index: allSentences.length, block: blockIndex, sentence });
    }
  }
  if (allSentences.length < MIN_REPLY_SENTENCES) return [];

  const batches = batchUncached(blocks, allSentences, vocabulary, options?.visibleBlocks);
  let firstError: string | null = null;

  for (const batch of batches) {
    if (options?.signal?.aborted) break;
    const sentences = batch.map((entry) => entry.sentence.text);
    const firstIndex = batch[0].index;
    const context = allSentences
      .slice(Math.max(0, firstIndex - CONTEXT_SENTENCES), firstIndex)
      .map((entry) => entry.sentence.text);

    try {
      await fetchBatch(vocabulary, sentences, context, options?.signal);
    } catch (error) {
      if (firstError === null) firstError = formatError(error);
    }
  }

  if (firstError !== null && !options?.signal?.aborted) {
    options?.onError?.(firstError);
  }

  return cachedMeaningMarks(blocks, vocabulary);
}
