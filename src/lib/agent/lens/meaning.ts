import { invoke } from "@tauri-apps/api/core";
import type { TranscriptItem } from "../../../context/AgentContext";
import type { LensBlock, LensLabel, LensMark, LensSentence, LensVocabulary } from "./types";

const MAX_BATCH_SENTENCES = 12;
const CONTEXT_SENTENCES = 4;
const MIN_REPLY_SENTENCES = 3;
const MAX_CACHE_ENTRIES = 500;

const RESEARCH_REFERENCE_RE = /\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s)<>]+|\[\d+\]/g;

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
  /** Called once per reply if one or more batches fail; other batches' marks are kept. */
  onError?: (message: string) => void;
}

interface PositionedSentence {
  block: number;
  sentence: LensSentence;
}

const cache = new Map<string, LensLabelled[]>();
const inFlight = new Map<string, Promise<LensLabelled[]>>();

/** Clears the session meaning-label cache (intended for tests). */
export function clearMeaningCache(): void {
  cache.clear();
  inFlight.clear();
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
 * Chooses the labelling vocabulary for a reply: `"research"` when its turn ran
 * the `research` tool or the reply carries three or more links or `[n]`
 * citation markers, otherwise `"general"`.
 */
export function pickVocabulary(
  itemsOfTurn: readonly TranscriptItem[],
  replyText: string,
): LensVocabulary {
  if (itemsOfTurn.some((item) => item.type === "tool" && item.name === "research")) {
    return "research";
  }
  const refs = replyText.match(RESEARCH_REFERENCE_RE);
  if (refs && refs.length >= 3) {
    return "research";
  }
  return "general";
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

function batchBlocks(blocks: readonly LensBlock[]): PositionedSentence[][] {
  const batches: PositionedSentence[][] = [];
  let current: PositionedSentence[] = [];

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const { sentences } = blocks[blockIndex];
    if (!sentences.length) continue;

    if (sentences.length > MAX_BATCH_SENTENCES) {
      if (current.length) {
        batches.push(current);
        current = [];
      }
      for (let i = 0; i < sentences.length; i += MAX_BATCH_SENTENCES) {
        batches.push(
          sentences.slice(i, i + MAX_BATCH_SENTENCES).map((sentence) => ({
            block: blockIndex,
            sentence,
          })),
        );
      }
      continue;
    }

    if (current.length > 0 && current.length + sentences.length > MAX_BATCH_SENTENCES) {
      batches.push(current);
      current = [];
    }
    for (const sentence of sentences) {
      current.push({ block: blockIndex, sentence });
    }
  }

  if (current.length) batches.push(current);
  return batches;
}

function cacheKey(vocabulary: LensVocabulary, sentences: readonly string[]): string {
  return JSON.stringify([vocabulary, sentences]);
}

function remember(key: string, results: LensLabelled[]): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, results);
}

let gatewayTurn: Promise<unknown> = Promise.resolve();

/**
 * One labelling call at a time across the panel. Each call is already three
 * gateway requests, and a long conversation scrolled through quickly would
 * otherwise run into Engine Room's per-minute limit.
 */
function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const run = gatewayTurn.then(task, task);
  gatewayTurn = run.catch(() => undefined);
  return run;
}

function fetchBatch(
  vocabulary: LensVocabulary,
  sentences: string[],
  context: string[],
): Promise<LensLabelled[]> {
  const key = cacheKey(vocabulary, sentences);
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);

  const pending = inFlight.get(key);
  if (pending) return pending;

  let request!: Promise<LensLabelled[]>;
  request = (async () => {
    try {
      const results = await inTurn(() =>
        invoke<LensLabelled[]>("lens_label", { sentences, context, vocabulary }),
      );
      remember(key, results);
      return results;
    } finally {
      if (inFlight.get(key) === request) inFlight.delete(key);
    }
  })();

  inFlight.set(key, request);
  return request;
}

/**
 * Labels sentences in `blocks` in sequential batches of up to 12 sentences,
 * keeping whole blocks together when they fit and passing the preceding four
 * sentences as context. Replies with fewer than three labelled-size sentences
 * are not sent. A failed batch leaves other batches' marks intact and reports
 * the first error once via `options.onError`.
 */
export async function labelBlocks(
  blocks: readonly LensBlock[],
  vocabulary: LensVocabulary,
  options?: LabelBlocksOptions,
): Promise<LensMark[]> {
  const totalSentences = blocks.reduce((sum, block) => sum + block.sentences.length, 0);
  if (totalSentences < MIN_REPLY_SENTENCES) return [];

  const batches = batchBlocks(blocks);
  const marks: LensMark[] = [];
  const seenSentences: string[] = [];
  let firstError: string | null = null;

  for (const batch of batches) {
    if (options?.signal?.aborted) break;
    const sentences = batch.map((entry) => entry.sentence.text);
    const context = seenSentences.slice(-CONTEXT_SENTENCES);

    try {
      const results = await fetchBatch(vocabulary, sentences, context);
      if (options?.signal?.aborted) break;
      for (let i = 0; i < batch.length; i++) {
        const result = results[i];
        const certainty = certaintyFor(result?.agreeing ?? 0);
        if (!certainty || !isLensLabel(result?.label)) continue;
        const entry = batch[i];
        marks.push({
          kind: "meaning",
          block: entry.block,
          start: entry.sentence.start,
          end: entry.sentence.end,
          label: result.label,
          certainty,
        });
      }
    } catch (error) {
      if (firstError === null) firstError = formatError(error);
    }

    seenSentences.push(...sentences);
  }

  if (firstError !== null && !options?.signal?.aborted) {
    options?.onError?.(firstError);
  }

  return marks;
}
