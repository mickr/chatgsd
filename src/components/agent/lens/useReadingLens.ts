import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { TranscriptItem } from "../../../context/AgentContext";
import { backingMarks } from "../../../lib/agent/lens/backing";
import { labelBlocks, pickVocabulary } from "../../../lib/agent/lens/meaning";
import type { LensLabel, LensMark } from "../../../lib/agent/lens/types";
import { blocksIn, rangeFor, type DomLensBlock } from "./domBlocks";
import { clearMarks, highlightNameFor, setMarks } from "./highlights";

export interface LensCounts {
  missing: number;
  unknown: number;
  found: number;
  /** Solid meaning marks only, keyed by label. */
  meaning: Partial<Record<LensLabel, number>>;
  /** Total labelled-size sentences in the reply. */
  sentences: number;
}

export type MeaningStatus = "off" | "loading" | "ready" | { error: string };

export interface MarkHit {
  mark: LensMark;
  sentenceText: string;
}

export interface ReadingLensOptions {
  ownerId: string;
  containerRef: RefObject<HTMLElement | null>;
  text: string;
  streaming: boolean;
  itemsBefore: readonly TranscriptItem[];
  itemsOfTurn: readonly TranscriptItem[];
  enabled: boolean;
  labelsAllowed: boolean;
  engineRoomReady: boolean;
}

export interface ReadingLensResult {
  counts: LensCounts;
  meaning: MeaningStatus;
  hitAtPoint: (clientX: number, clientY: number) => MarkHit | null;
}

const EMPTY_COUNTS: LensCounts = {
  missing: 0,
  unknown: 0,
  found: 0,
  meaning: {},
  sentences: 0,
};

function countMarks(
  blocks: readonly DomLensBlock[],
  backing: readonly LensMark[],
  meaning: readonly LensMark[],
): LensCounts {
  let missing = 0;
  let unknown = 0;
  let found = 0;
  for (const mark of backing) {
    if (mark.kind !== "backing") continue;
    if (mark.verdict === "missing") missing++;
    else if (mark.verdict === "unknown") unknown++;
    else found++;
  }
  const byLabel: Partial<Record<LensLabel, number>> = {};
  for (const mark of meaning) {
    if (mark.kind !== "meaning" || mark.certainty !== "solid") continue;
    byLabel[mark.label] = (byLabel[mark.label] ?? 0) + 1;
  }
  const sentences = blocks.reduce((total, block) => total + block.sentences.length, 0);
  return { missing, unknown, found, meaning: byLabel, sentences };
}

function registerRanges(
  ownerId: string,
  blocks: readonly DomLensBlock[],
  marks: readonly LensMark[],
): void {
  const byName = new Map<string, Range[]>();
  for (const mark of marks) {
    const block = blocks[mark.block];
    if (!block) continue;
    const range = rangeFor(block, mark.start, mark.end);
    const name = highlightNameFor(mark);
    const list = byName.get(name);
    if (list) list.push(range);
    else byName.set(name, [range]);
  }
  setMarks(ownerId, byName);
}

function caretNodeAtPoint(
  doc: Document,
  clientX: number,
  clientY: number,
): { node: Node; offset: number } | null {
  const range = (
    doc as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
    }
  ).caretRangeFromPoint?.(clientX, clientY);
  if (range) return { node: range.startContainer, offset: range.startOffset };
  const position = (
    doc as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
    }
  ).caretPositionFromPoint?.(clientX, clientY);
  if (position) return { node: position.offsetNode, offset: position.offset };
  return null;
}

function markRank(mark: LensMark): number {
  if (mark.kind === "backing") {
    if (mark.verdict === "missing") return 5;
    if (mark.verdict === "unknown") return 4;
    return 3;
  }
  return mark.certainty === "solid" ? 2 : 1;
}

/**
 * Computes reading-lens blocks, immediate backing marks, and on-screen meaning
 * marks for one finished agent text reply, keeping `CSS.highlights` in sync.
 */
export function useReadingLens({
  ownerId,
  containerRef,
  text,
  streaming,
  itemsBefore,
  itemsOfTurn,
  enabled,
  labelsAllowed,
  engineRoomReady,
}: ReadingLensOptions): ReadingLensResult {
  const active = enabled && !streaming;
  const [blocks, setBlocks] = useState<DomLensBlock[]>([]);
  const [backing, setBacking] = useState<LensMark[]>([]);
  const [meaningMarks, setMeaningMarks] = useState<LensMark[]>([]);
  const [meaningStatus, setMeaningStatus] = useState<MeaningStatus>("off");
  const [onScreen, setOnScreen] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  // Latest computed state for synchronous click hit-testing without re-binding handlers.
  const latestRef = useRef<{ blocks: DomLensBlock[]; marks: LensMark[] }>({
    blocks: [],
    marks: [],
  });

  // Track when the reply enters the viewport before requesting meaning labels.
  useEffect(() => {
    if (!active) {
      setOnScreen(typeof IntersectionObserver === "undefined");
      return;
    }
    if (onScreen) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setOnScreen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setOnScreen(true);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, onScreen, containerRef]);

  // The markdown renderer owns the reply's DOM and may replace text nodes after
  // the first draw (a code block highlighted late, say), which would leave the
  // ranges pointing at detached nodes. Drawing marks never mutates the DOM, so
  // this can't loop.
  const [domVersion, setDomVersion] = useState(0);
  useEffect(() => {
    const node = containerRef.current;
    if (!active || !node || typeof MutationObserver === "undefined") return;
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setDomVersion((version) => version + 1);
      });
    });
    observer.observe(node, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [active, containerRef]);

  // Extract DOM blocks and run exact backing checks immediately once finished.
  useEffect(() => {
    if (!active) {
      setBlocks([]);
      setBacking([]);
      setMeaningMarks([]);
      setMeaningStatus("off");
      clearMarks(ownerId);
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    const extracted = blocksIn(container);
    const nextBacking = backingMarks(extracted, itemsBefore as TranscriptItem[]);
    setBlocks(extracted);
    setBacking(nextBacking);
    // Reset stale meaning marks whenever the reply's text changes.
    setMeaningMarks([]);
    if (!labelsAllowed || !engineRoomReady) {
      setMeaningStatus("off");
    }
  }, [active, ownerId, containerRef, text, itemsBefore, labelsAllowed, engineRoomReady, domVersion]);

  // Run meaning labelling lazily once allowed, signed in, and on screen.
  useEffect(() => {
    if (!active || !labelsAllowed || !engineRoomReady) {
      setMeaningMarks([]);
      setMeaningStatus("off");
      return;
    }
    if (!onScreen || !blocks.length) return;

    const sentenceTotal = blocks.reduce((sum, block) => sum + block.sentences.length, 0);
    if (sentenceTotal < 3) {
      setMeaningMarks([]);
      setMeaningStatus("ready");
      return;
    }

    const controller = new AbortController();
    const vocabulary = pickVocabulary(itemsOfTurn, text);
    let reportedError: string | null = null;
    setMeaningStatus("loading");

    void labelBlocks(blocks, vocabulary, {
      signal: controller.signal,
      onError: (message) => {
        reportedError = message;
      },
    }).then((marks) => {
      if (controller.signal.aborted) return;
      setMeaningMarks(marks);
      setMeaningStatus(reportedError ? { error: reportedError } : "ready");
    });

    return () => {
      controller.abort();
    };
  }, [active, labelsAllowed, engineRoomReady, onScreen, blocks, itemsOfTurn, text]);

  // Keep the window-wide CSS.highlights registry synchronized and clean up on unmount.
  useEffect(() => {
    if (!active || !blocks.length) {
      latestRef.current = { blocks: [], marks: [] };
      clearMarks(ownerId);
      return;
    }
    const combined = [...backing, ...meaningMarks];
    latestRef.current = { blocks, marks: combined };
    registerRanges(ownerId, blocks, combined);
  }, [active, ownerId, blocks, backing, meaningMarks]);

  useEffect(() => () => clearMarks(ownerId), [ownerId]);

  const counts = useMemo(
    () => (active ? countMarks(blocks, backing, meaningMarks) : EMPTY_COUNTS),
    [active, blocks, backing, meaningMarks],
  );

  const hitAtPoint = useCallback(
    (clientX: number, clientY: number): MarkHit | null => {
      const container = containerRef.current;
      if (!container) return null;
      const caret = caretNodeAtPoint(container.ownerDocument, clientX, clientY);
      if (!caret || caret.node.nodeType !== Node.TEXT_NODE) return null;

      const { blocks: currentBlocks, marks: currentMarks } = latestRef.current;
      for (let blockIndex = 0; blockIndex < currentBlocks.length; blockIndex++) {
        const block = currentBlocks[blockIndex];
        const run = block.runs.find((entry) => entry.node === caret.node);
        if (!run) continue;

        const blockOffset = run.start + caret.offset;
        const hits = currentMarks.filter(
          (mark) =>
            mark.block === blockIndex && blockOffset >= mark.start && blockOffset <= mark.end,
        );
        if (!hits.length) return null;

        hits.sort((a, b) => markRank(b) - markRank(a));
        const winner = hits[0];
        const sentence = block.sentences.find(
          (entry) => blockOffset >= entry.start && blockOffset <= entry.end,
        );
        return {
          mark: winner,
          sentenceText: sentence?.text ?? block.text.trim(),
        };
      }
      return null;
    },
    [containerRef],
  );

  return { counts, meaning: meaningStatus, hitAtPoint };
}
