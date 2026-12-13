import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { Node as PMNode } from "@tiptap/pm/model";
import { DEFAULT_LENS_LABELLER, type LensLabeller } from "../../../services/agent";
import { formatLensError, inTurn, resetGatewayQueue } from "./queue";
import type {
  LensBlock,
  LensLabel,
  LensMark,
  LensSentence,
  LensSettledBy,
  LensVocabulary,
} from "./types";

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
  settledBy?: LensSettledBy;
}

export interface LabelMode {
  labeller?: LensLabeller;
  modelInstalled?: boolean;
}

export interface LabelBlocksOptions extends LabelMode {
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
  resetGatewayQueue();
}

function isLensLabel(value: string | null | undefined): value is LensLabel {
  return typeof value === "string" && VALID_LABELS.has(value as LensLabel);
}

export const RUNS_PER_VOTE = 3;
export const voteCount = z.number().int().min(0).max(RUNS_PER_VOTE);
const labels = z.array(z.object({
  label: z.string().refine(isLensLabel).nullable(),
  agreeing: voteCount,
  settledBy: z.enum(["vote", "model"]).optional(),
}).refine(row => (row.label === null) === (row.agreeing === 0)));

/**
 * The single rule mapping vote agreement to mark certainty: solid when every
 * run gave the mark, dotted when only some did (a label can win on one run's
 * word, see `settle_label` in `lens.rs`), unmarked when none did.
 */
export function certaintyFor(agreeing: number): "solid" | "dotted" | null {
  if (agreeing >= RUNS_PER_VOTE) return "solid";
  if (agreeing > 0) return "dotted";
  return null;
}

// Research can run with highlights turned off. Never inherit the editor's
// hosted labeller, vote cache or surrounding note as context for a research job.
export async function localResearchLabels(sentences: string[], signal: AbortSignal): Promise<(LensLabel | null)[]> {
  const result: (LensLabel | null)[] = [];
  for (let offset = 0; offset < sentences.length; offset += MAX_BATCH_SENTENCES) {
    signal.throwIfAborted();
    const batch = sentences.slice(offset, offset + MAX_BATCH_SENTENCES);
    const raw = await invoke<unknown>("lens_label", {
      sentences: batch, context: [], vocabulary: "general", labeller: "local",
    });
    signal.throwIfAborted();
    const rows = labels.length(batch.length).parse(raw);
    for (const row of rows) {
      if (row.settledBy !== "model") throw new Error("Expected a local reading lens result.");
      result.push(certaintyFor(row.agreeing) === "solid" && isLensLabel(row.label) ? row.label : null);
    }
  }
  return result;
}

/**
 * Chooses the labelling vocabulary for a note: `"research"` when the note has
 * three or more links (link marks or bare URLs) or `[n]` citation markers,
 * otherwise `"general"`. The offline classifier only learned the general
 * vocabulary. Keep it usable on notes with references without relabelling
 * its claim/support predictions as conclusions/reported facts.
 */
export function pickVocabulary(doc: PMNode, labeller?: LensLabeller): LensVocabulary {
  if (labeller === "local") return "general";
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

interface ResolvedMode {
  labeller: LensLabeller;
  modelInstalled: boolean;
}

function resolveMode(mode?: LabelMode): ResolvedMode {
  return {
    labeller: mode?.labeller ?? DEFAULT_LENS_LABELLER,
    modelInstalled: Boolean(mode?.modelInstalled),
  };
}

function cacheKey(vocabulary: LensVocabulary, mode: ResolvedMode, sentence: string): string {
  return `${vocabulary}\0${mode.labeller}\0${mode.modelInstalled ? "1" : "0"}\0${sentence}`;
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
  mode: ResolvedMode,
  visibleBlocks?: ReadonlySet<number>,
): IndexedSentence[][] {
  const byBlock: IndexedSentence[][] = Array.from({ length: blocks.length }, () => []);
  const queued = new Set<string>();

  for (const entry of allSentences) {
    if (visibleBlocks && !visibleBlocks.has(entry.block)) continue;
    const key = cacheKey(vocabulary, mode, entry.sentence.text);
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

async function fetchBatch(
  vocabulary: LensVocabulary,
  mode: ResolvedMode,
  sentences: string[],
  context: string[],
  signal?: AbortSignal,
): Promise<void> {
  await inTurn(async () => {
    if (signal?.aborted) return;
    const needed = sentences.filter((text) => !cache.has(cacheKey(vocabulary, mode, text)));
    if (!needed.length) return;
    const raw = await invoke<unknown>("lens_label", {
      sentences: needed,
      context,
      vocabulary,
      labeller: mode.labeller,
    });
    // Missing rows are failed work, not a decision to leave a line blank.
    const results = labels.length(needed.length).safeParse(raw);
    if (!results.success) throw new Error("Incomplete reading lens labels. Try again.");
    for (let i = 0; i < needed.length; i++) {
      remember(cacheKey(vocabulary, mode, needed[i]), results.data[i]);
    }
  }, mode.labeller === "local" ? "local" : "gateway");
}

/** Builds meaning marks synchronously from labels already cached for `vocabulary` and `mode`. */
export function cachedMeaningMarks(
  blocks: readonly LensBlock[],
  vocabulary: LensVocabulary,
  mode?: LabelMode,
): LensMark[] {
  const resolved = resolveMode(mode);
  const marks: LensMark[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    for (const sentence of blocks[blockIndex].sentences) {
      const cached = cache.get(cacheKey(vocabulary, resolved, sentence.text));
      const certainty = certaintyFor(cached?.agreeing ?? 0);
      if (!certainty || !isLensLabel(cached?.label)) continue;
      marks.push({
        kind: "meaning",
        block: blockIndex,
        start: sentence.start,
        end: sentence.end,
        label: cached.label,
        certainty,
        settledBy: cached.settledBy ?? "vote",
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
  mode?: LabelMode,
): boolean {
  const resolved = resolveMode(mode);
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    if (visibleBlocks && !visibleBlocks.has(blockIndex)) continue;
    for (const sentence of blocks[blockIndex].sentences) {
      if (!cache.has(cacheKey(vocabulary, resolved, sentence.text))) return true;
    }
  }
  return false;
}

/**
 * Labels uncached sentences in `blocks` in sequential batches of up to 12,
 * passing the 4 preceding sentences of the note as context, caching per
 * `(vocabulary, labeller, modelInstalled, sentence text)`. Notes with fewer
 * than three labelled-size sentences are not sent. Returns marks for every
 * sentence with a label.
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

  const mode = resolveMode(options);
  const batches = batchUncached(blocks, allSentences, vocabulary, mode, options?.visibleBlocks);
  let firstError: string | null = null;

  for (const batch of batches) {
    if (options?.signal?.aborted) break;
    const sentences = batch.map((entry) => entry.sentence.text);
    const firstIndex = batch[0].index;
    const context = allSentences
      .slice(Math.max(0, firstIndex - CONTEXT_SENTENCES), firstIndex)
      .map((entry) => entry.sentence.text);

    try {
      await fetchBatch(vocabulary, mode, sentences, context, options?.signal);
    } catch (error) {
      if (firstError === null) firstError = formatLensError(error);
    }
  }

  if (firstError !== null && !options?.signal?.aborted) {
    options?.onError?.(firstError);
  }

  return cachedMeaningMarks(blocks, vocabulary, mode);
}
