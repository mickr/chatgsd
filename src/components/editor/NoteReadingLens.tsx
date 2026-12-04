import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { useAgent, type AgentContextValue, type TranscriptItem } from "../../context/AgentContext";
import { DEFAULT_LENS_LABELLER, type LensLabeller } from "../../services/agent";
import { SOURCE_READS } from "../../lib/agent/citations";
import { backingMarks } from "../../lib/agent/lens/backing";
import {
  blockFromTextblock,
  blocksInDoc,
  offsetFor,
  posFor,
  type DocLensBlock,
} from "../../lib/agent/lens/docBlocks";
import {
  cachedMeaningMarks,
  hasUncachedSentences,
  labelBlocks,
  MIN_REPLY_SENTENCES,
  pickVocabulary,
} from "../../lib/agent/lens/meaning";
import type { LensLabel, LensMark, LensRole } from "../../lib/agent/lens/types";
import {
  LensSummary,
  type LensCounts,
  type MeaningStatus,
} from "../agent/lens/LensSummary";
import { EyeIcon } from "../icons";
import { IconButton, Tooltip } from "../ui";
import { LensGutter } from "./LensGutter";
import { NoteLensPopover } from "./NoteLensPopover";
import {
  createReadingLensPlugin,
  markRank,
  readingLensKey,
  setReadingLensMarks,
  type PositionedMark,
} from "./ReadingLens";
import { useLensRoles } from "./useLensRoles";

const BACKING_DEBOUNCE_MS = 400;
const MEANING_IDLE_MS = 1500;
const SCROLL_DEBOUNCE_MS = 300;
const EMPTY_ITEMS: readonly TranscriptItem[] = [];
const EMPTY_COUNTS: LensCounts = {
  missing: 0,
  unknown: 0,
  found: 0,
  roles: {},
  meaning: {},
  sentences: 0,
};

interface PopoverState {
  mark: LensMark;
  secondaryMark: LensMark | null;
  sentenceText: string;
  x: number;
  y: number;
}

function noteMatches(editor: Editor, noteId: string): boolean {
  const loaded = editor.storage.scratchDocument?.noteId;
  return !loaded || loaded === noteId;
}

/** Fingerprint of conversation items that can change backing verdicts (ignores streamed replies). */
function backingItemsKey(items: readonly TranscriptItem[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type === "user") {
      parts.push(`u:${item.id}:${item.text}`);
    } else if (item.type === "tool" && item.ok && item.output && SOURCE_READS.has(item.name)) {
      parts.push(`t:${item.id}:${item.output.length}`);
    }
  }
  return parts.join("|");
}

function countMarks(
  blocks: readonly DocLensBlock[],
  backing: readonly LensMark[],
  meaning: readonly LensMark[],
  roles: readonly PositionedMark[],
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
  const byRole: Partial<Record<LensRole, number>> = {};
  for (const entry of roles) {
    if (entry.mark.kind !== "role") continue;
    byRole[entry.mark.role] = (byRole[entry.mark.role] ?? 0) + 1;
  }
  const byLabel: Partial<Record<LensLabel, number>> = {};
  for (const mark of meaning) {
    if (mark.kind !== "meaning" || mark.certainty !== "solid") continue;
    byLabel[mark.label] = (byLabel[mark.label] ?? 0) + 1;
  }
  const sentences = blocks.reduce((total, block) => total + block.sentences.length, 0);
  return { missing, unknown, found, roles: byRole, meaning: byLabel, sentences };
}

function positionMarks(
  blocks: readonly DocLensBlock[],
  marks: readonly LensMark[],
): PositionedMark[] {
  const positioned: PositionedMark[] = [];
  for (const mark of marks) {
    const block = blocks[mark.block];
    if (!block) continue;
    const from = posFor(block, mark.start);
    const to = posFor(block, mark.end);
    if (from < to) positioned.push({ from, to, mark });
  }
  return positioned;
}

function sentenceAtPos(doc: PMNode, pos: number): string {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const $pos = doc.resolve(clamped);
  if (!$pos.parent.isTextblock) return "";
  const block = blockFromTextblock($pos.parent, $pos.before());
  if (!block) return "";
  const offset = offsetFor(block, clamped);
  const sentence = block.sentences.find((entry) => offset >= entry.start && offset <= entry.end);
  return sentence?.text ?? block.text.trim();
}

function visibleBlockIndices(
  editor: Editor,
  scrollContainer: HTMLElement | null,
  blocks: readonly DocLensBlock[],
): Set<number> {
  const visible = new Set<number>();
  if (!blocks.length) return visible;

  const viewport = scrollContainer?.getBoundingClientRect();
  if (!viewport || viewport.height === 0) {
    for (let i = 0; i < blocks.length; i++) visible.add(i);
    return visible;
  }

  const { doc } = editor.state;
  for (let i = 0; i < blocks.length; i++) {
    const firstRun = blocks[i].runs[0];
    if (!firstRun || firstRun.from > doc.content.size) continue;
    const blockPos = doc.resolve(firstRun.from).before();
    const dom = editor.view.nodeDOM(blockPos);
    if (!(dom instanceof HTMLElement)) {
      visible.add(i);
      continue;
    }
    const rect = dom.getBoundingClientRect();
    if (rect.height === 0 && rect.top === 0 && rect.bottom === 0) {
      visible.add(i);
      continue;
    }
    if (rect.bottom >= viewport.top && rect.top <= viewport.bottom) {
      visible.add(i);
    }
  }
  return visible;
}

export function ReadingLensToggle() {
  const { readingLens, setReadingLens } = useAgent();
  return (
    <Tooltip content={readingLens ? "Reading lens (on)" : "Reading lens"}>
      <IconButton
        aria-label="Reading lens"
        aria-pressed={readingLens}
        variant={readingLens ? "secondary" : "ghost"}
        onClick={() => setReadingLens(!readingLens)}
      >
        <EyeIcon className="w-4.5 h-4.5 stroke-[1.5]" />
      </IconButton>
    </Tooltip>
  );
}

export function NoteReadingLens({
  editor,
  noteId,
  scrollContainerRef,
}: {
  editor: Editor;
  noteId: string;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}) {
  const agent = useAgent();
  if (!agent.readingLens) return null;
  return (
    <ActiveNoteReadingLens
      editor={editor}
      noteId={noteId}
      scrollContainerRef={scrollContainerRef}
      agent={agent}
    />
  );
}

export function canLabelMeaning({
  labelsAllowed,
  engineRoomReady,
  labeller,
  modelInstalled,
}: {
  labelsAllowed: boolean;
  engineRoomReady: boolean;
  labeller: LensLabeller;
  modelInstalled: boolean;
}): boolean {
  return labelsAllowed && (engineRoomReady || (labeller === "local" && modelInstalled));
}

function ActiveNoteReadingLens({
  editor,
  noteId,
  scrollContainerRef,
  agent,
}: {
  editor: Editor;
  noteId: string;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  agent: AgentContextValue;
}) {
  const conversationItems = agent.conversation?.items ?? EMPTY_ITEMS;
  const itemsKey = useMemo(() => backingItemsKey(conversationItems), [conversationItems]);
  const labelsAllowed = agent.lensLabels;
  const engineRoomReady = agent.engineRoomStatus?.status === "ready";
  const labeller = agent.lensLabeller ?? DEFAULT_LENS_LABELLER;
  const modelInstalled = Boolean(agent.lensModelStatus?.installed);
  const canLabel = canLabelMeaning({ labelsAllowed, engineRoomReady, labeller, modelInstalled });
  const canLabelRoles = labelsAllowed && engineRoomReady;
  const localReady = labeller === "local" && modelInstalled;
  const canCheck =
    !agent.conversation?.runId &&
    !agent.pendingQuestion &&
    typeof agent.send === "function";

  const [counts, setCounts] = useState<LensCounts>(EMPTY_COUNTS);
  const [meaningStatus, setMeaningStatus] = useState<MeaningStatus>("off");
  const [popover, setPopover] = useState<PopoverState | null>(null);

  const itemsRef = useRef(conversationItems);
  itemsRef.current = conversationItems;
  const canLabelRef = useRef(canLabel);
  canLabelRef.current = canLabel;
  const labelModeRef = useRef({ labeller, modelInstalled });
  labelModeRef.current = { labeller, modelInstalled };
  const blocksRef = useRef<DocLensBlock[]>([]);
  const backingRef = useRef<LensMark[]>([]);
  const meaningRef = useRef<LensMark[]>([]);
  const rolesRef = useRef<PositionedMark[]>([]);
  const docRef = useRef<PMNode | null>(null);
  const loadedForNoteRef = useRef<string | null>(null);
  const lastItemsKeyRef = useRef(itemsKey);
  const lastDocChangeAtRef = useRef<number>(Date.now());
  const backingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const meaningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const syncCounts = useCallback(() => {
    setCounts(
      countMarks(blocksRef.current, backingRef.current, meaningRef.current, rolesRef.current),
    );
  }, []);

  const applyPluginMarks = useCallback(() => {
    const positioned = [
      ...positionMarks(blocksRef.current, [
        ...backingRef.current,
        ...meaningRef.current,
      ]),
      ...rolesRef.current,
    ];
    setReadingLensMarks(editor, positioned);
    syncCounts();
  }, [editor, syncCounts]);

  const recomputeBacking = useCallback(() => {
    if (editor.isDestroyed || !noteMatches(editor, noteId)) {
      blocksRef.current = [];
      backingRef.current = [];
      meaningRef.current = [];
      rolesRef.current = [];
      docRef.current = null;
      setReadingLensMarks(editor, []);
      setCounts(EMPTY_COUNTS);
      return;
    }
    const doc = editor.state.doc;
    const blocks = blocksInDoc(doc);
    const backing = backingMarks(blocks, itemsRef.current as TranscriptItem[]);
    const meaning = canLabelRef.current
      ? cachedMeaningMarks(blocks, pickVocabulary(doc), labelModeRef.current)
      : [];
    blocksRef.current = blocks;
    backingRef.current = backing;
    meaningRef.current = meaning;
    docRef.current = doc;
    loadedForNoteRef.current = noteId;
    applyPluginMarks();
  }, [editor, noteId, applyPluginMarks]);

  const runMeaning = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (!canLabelRef.current || editor.isDestroyed || !noteMatches(editor, noteId)) return;

    const doc = editor.state.doc;
    const blocks = docRef.current === doc ? blocksRef.current : blocksInDoc(doc);
    if (docRef.current !== doc) {
      blocksRef.current = blocks;
      backingRef.current = backingMarks(blocks, itemsRef.current as TranscriptItem[]);
      docRef.current = doc;
      loadedForNoteRef.current = noteId;
    }

    const totalSentences = blocks.reduce((sum, block) => sum + block.sentences.length, 0);
    if (totalSentences < MIN_REPLY_SENTENCES) {
      meaningRef.current = [];
      setMeaningStatus("ready");
      applyPluginMarks();
      return;
    }

    const vocabulary = pickVocabulary(doc);
    const mode = labelModeRef.current;
    const visible = visibleBlockIndices(editor, scrollContainerRef?.current ?? null, blocks);
    if (!hasUncachedSentences(blocks, vocabulary, visible, mode)) {
      meaningRef.current = cachedMeaningMarks(blocks, vocabulary, mode);
      setMeaningStatus("ready");
      applyPluginMarks();
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    let reportedError: string | null = null;
    setMeaningStatus("loading");

    void labelBlocks(blocks, vocabulary, {
      signal: controller.signal,
      visibleBlocks: visible,
      labeller: mode.labeller,
      modelInstalled: mode.modelInstalled,
      onError: (message) => {
        reportedError = message;
      },
    }).then((marks) => {
      if (controller.signal.aborted || editor.isDestroyed || editor.state.doc !== doc) return;
      if (abortRef.current === controller) abortRef.current = null;
      meaningRef.current = marks;
      setMeaningStatus(reportedError ? { error: reportedError } : "ready");
      applyPluginMarks();
    });
  }, [editor, noteId, scrollContainerRef, applyPluginMarks]);

  const scheduleMeaning = useCallback(
    (minDelayMs: number) => {
      if (meaningTimerRef.current) clearTimeout(meaningTimerRef.current);
      meaningTimerRef.current = null;
      if (!canLabelRef.current) return;
      const elapsed = Date.now() - lastDocChangeAtRef.current;
      const delay = Math.max(minDelayMs, MEANING_IDLE_MS - elapsed);
      meaningTimerRef.current = setTimeout(() => {
        meaningTimerRef.current = null;
        runMeaning();
      }, delay);
    },
    [runMeaning],
  );

  const handleMarkClick = useCallback(
    (hit: PositionedMark, coords: { x: number; y: number }) => {
      if (editor.isDestroyed) return;
      const sentenceText = sentenceAtPos(editor.state.doc, hit.from);
      let secondaryMark: LensMark | null = null;
      if (hit.mark.kind === "role") {
        const marks = readingLensKey.getState(editor.state)?.marks ?? [];
        let best: PositionedMark | null = null;
        let bestRank = -1;
        for (const entry of marks) {
          if (entry.mark.kind !== "meaning") continue;
          if (entry.from < hit.to && entry.to > hit.from) {
            const rank = markRank(entry.mark);
            if (rank > bestRank) {
              best = entry;
              bestRank = rank;
            }
          }
        }
        secondaryMark = best?.mark ?? null;
      }
      setPopover({ mark: hit.mark, secondaryMark, sentenceText, x: coords.x, y: coords.y });
    },
    [editor],
  );
  const clickRef = useRef(handleMarkClick);
  clickRef.current = handleMarkClick;

  // Register the ProseMirror plugin while the lens is active; clear and unregister on unmount.
  useEffect(() => {
    if (editor.isDestroyed) return;
    editor.registerPlugin(
      createReadingLensPlugin({
        onMarkClick: (hit, coords) => clickRef.current(hit, coords),
      }),
    );
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(readingLensKey);
    };
  }, [editor]);

  // Recompute backing on mount, note load, and 400 ms after doc changes; reset meaning idle timer.
  useEffect(() => {
    setPopover(null);
    abortRef.current?.abort();
    abortRef.current = null;
    if (backingTimerRef.current) clearTimeout(backingTimerRef.current);
    backingTimerRef.current = null;
    if (meaningTimerRef.current) clearTimeout(meaningTimerRef.current);
    meaningTimerRef.current = null;
    loadedForNoteRef.current = null;
    lastDocChangeAtRef.current = Date.now();
    lastItemsKeyRef.current = itemsKey;

    recomputeBacking();

    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      setPopover(null);
      abortRef.current?.abort();
      abortRef.current = null;
      lastDocChangeAtRef.current = Date.now();

      if (loadedForNoteRef.current !== noteId && noteMatches(editor, noteId)) {
        if (backingTimerRef.current) clearTimeout(backingTimerRef.current);
        backingTimerRef.current = null;
        recomputeBacking();
      } else {
        if (backingTimerRef.current) clearTimeout(backingTimerRef.current);
        backingTimerRef.current = setTimeout(() => {
          backingTimerRef.current = null;
          recomputeBacking();
        }, BACKING_DEBOUNCE_MS);
      }

      scheduleMeaning(0);
    };

    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
      if (backingTimerRef.current) clearTimeout(backingTimerRef.current);
      backingTimerRef.current = null;
      if (meaningTimerRef.current) clearTimeout(meaningTimerRef.current);
      meaningTimerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
    // `itemsKey` is handled by the conversation effect below so new reads don't reset doc timers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, noteId, recomputeBacking, scheduleMeaning]);

  // Recompute backing marks immediately when conversation reads or writer messages change.
  useEffect(() => {
    if (lastItemsKeyRef.current === itemsKey) return;
    lastItemsKeyRef.current = itemsKey;
    if (loadedForNoteRef.current !== noteId || editor.isDestroyed || !noteMatches(editor, noteId)) {
      return;
    }
    backingRef.current = backingMarks(blocksRef.current, itemsRef.current as TranscriptItem[]);
    applyPluginMarks();
  }, [editor, noteId, itemsKey, applyPluginMarks]);

  // Manage meaning labelling schedule and scroll rechecks.
  useEffect(() => {
    if (!canLabel) {
      abortRef.current?.abort();
      abortRef.current = null;
      if (meaningTimerRef.current) clearTimeout(meaningTimerRef.current);
      meaningTimerRef.current = null;
      meaningRef.current = [];
      setMeaningStatus("off");
      if (loadedForNoteRef.current === noteId && !editor.isDestroyed) {
        applyPluginMarks();
      }
      return;
    }

    if (
      loadedForNoteRef.current === noteId &&
      !editor.isDestroyed &&
      docRef.current === editor.state.doc
    ) {
      meaningRef.current = cachedMeaningMarks(
        blocksRef.current,
        pickVocabulary(editor.state.doc),
        { labeller, modelInstalled },
      );
      applyPluginMarks();
    }

    scheduleMeaning(0);

    const scrollContainer = scrollContainerRef?.current;
    const onScroll = () => scheduleMeaning(SCROLL_DEBOUNCE_MS);
    scrollContainer?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollContainer?.removeEventListener("scroll", onScroll);
      if (meaningTimerRef.current) clearTimeout(meaningTimerRef.current);
      meaningTimerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [editor, noteId, canLabel, labeller, modelInstalled, scrollContainerRef, applyPluginMarks, scheduleMeaning]);

  const handleRolesUpdated = useCallback(() => {
    if (loadedForNoteRef.current === noteId && !editor.isDestroyed) {
      applyPluginMarks();
    }
  }, [editor, noteId, applyPluginMarks]);

  const { eligibility: roleEligibility, error: rolesError } = useLensRoles({
    editor,
    noteId,
    canLabel: canLabelRoles,
    rolesRef,
    noteMatches,
    positionMarks,
    onRolesUpdated: handleRolesUpdated,
    onSurvivingRolesDropped: syncCounts,
  });

  const handleEnableLabels = useCallback(() => {
    agent.setLensLabels(true);
  }, [agent]);

  const handleClosePopover = useCallback(() => setPopover(null), []);

  const handleCheck = useCallback(
    (sentenceText: string) => {
      const message = `Check this against a source: ${sentenceText}`;
      if (!agent.open) agent.focusPanel?.();
      void agent.send(message, undefined, "coedit");
    },
    [agent],
  );

  const argumentMapOpen = Boolean(agent.argumentMap);

  return (
    <>
      <LensSummary
        counts={counts}
        meaning={meaningStatus}
        roleEligibility={roleEligibility}
        rolesError={rolesError}
        labelsAllowed={labelsAllowed}
        engineRoomReady={engineRoomReady}
        localReady={localReady}
        onEnableLabels={handleEnableLabels}
      />
      {!argumentMapOpen && (
        <LensGutter
          editor={editor}
          scrollContainerRef={scrollContainerRef}
          onMarkClick={handleMarkClick}
        />
      )}
      {popover && (
        <NoteLensPopover
          mark={popover.mark}
          secondaryMark={popover.secondaryMark}
          sentenceText={popover.sentenceText}
          x={popover.x}
          y={popover.y}
          canCheck={canCheck}
          onCheck={handleCheck}
          onClose={handleClosePopover}
        />
      )}
    </>
  );
}
