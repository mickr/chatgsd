import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { useAgent, type AgentContextValue, type TranscriptItem } from "../../context/AgentContext";
import { DEFAULT_LENS_LABELLER, type LensLabeller } from "../../services/agent";
import { SOURCE_READS } from "../../lib/agent/citations";
import { backingMarks } from "../../lib/agent/lens/backing";
import { curatedMarks } from "../../lib/agent/lens/curate";
import { blocksInDoc, headingsInDoc, offsetFor, posFor, type DocLensBlock } from "../../lib/agent/lens/docBlocks";
import {
  loadLineVerdicts,
  onLineVerdictsChange,
  recordGeneration,
  recordLine,
  verdictFor,
  type LineVerdict,
  type MarkedLine,
  type RatedLine,
} from "../../lib/agent/lens/feedback";
import {
  cachedMeaningMarks,
  hasUncachedSentences,
  labelBlocks,
  MIN_REPLY_SENTENCES,
  pickVocabulary,
} from "../../lib/agent/lens/meaning";
import { noteLines, placeAt, ratedLine, type NoteLines } from "../../lib/agent/lens/roles";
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
  drawnRoles,
  lensMarkAt,
  markRank,
  readingLensKey,
  readingLensRoleMarks,
  setReadingLensMarks,
  standingLensRoles,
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
  /** The mark clicked, or null for a line with nothing drawn. */
  mark: LensMark | null;
  secondaryMark: LensMark | null;
  line: RatedLine;
  /** The line's range in the doc the popover opened on. Any edit closes the popover. */
  from: number;
  to: number;
  verdict: LineVerdict | null;
  error: string | null;
  x: number;
  y: number;
}

/** The writer's thumb on the role marks of one roles pass. */
interface MarksRating {
  pass: number;
  verdict: LineVerdict | null;
  error: string | null;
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
  let risks = 0;
  for (const entry of roles) {
    if (entry.mark.kind === "risk") risks++;
    if (entry.mark.kind !== "role") continue;
    byRole[entry.mark.role] = (byRole[entry.mark.role] ?? 0) + 1;
  }
  const byLabel: Partial<Record<LensLabel, number>> = {};
  for (const mark of meaning) {
    if (mark.kind !== "meaning" || mark.certainty !== "solid") continue;
    byLabel[mark.label] = (byLabel[mark.label] ?? 0) + 1;
  }
  const sentences = blocks.reduce((total, block) => total + block.sentences.length, 0);
  return { missing, unknown, found, roles: byRole, risks, meaning: byLabel, sentences };
}

function sameCounts(a: LensCounts, b: LensCounts): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

/** The index in `blocks` of the prose block holding `pos`, or -1. */
function blockIndexAt(doc: PMNode, blocks: readonly DocLensBlock[], pos: number): number {
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  if (!$pos.parent.isTextblock) return -1;
  const start = $pos.start();
  const end = $pos.end();
  return blocks.findIndex((block) => block.runs[0].from >= start && block.runs[0].from <= end);
}

/** The place in `lines` of the line at `pos`, or -1 outside prose. */
function placeAtPos(
  doc: PMNode,
  blocks: readonly DocLensBlock[],
  lines: NoteLines,
  pos: number,
): number {
  const block = blockIndexAt(doc, blocks, pos);
  return block < 0 ? -1 : placeAt(lines, block, offsetFor(blocks[block], pos));
}

/** The highest-ranked risk or meaning mark overlapping a role mark. */
function overlappingDetail(marks: readonly PositionedMark[], hit: PositionedMark): LensMark | null {
  let best: PositionedMark | null = null;
  for (const entry of marks) {
    if ((entry.mark.kind !== "meaning" && entry.mark.kind !== "risk") || entry.from >= hit.to || entry.to <= hit.from) continue;
    if (!best || markRank(entry.mark) > markRank(best.mark)) best = entry;
  }
  return best?.mark ?? null;
}

function roleMarkWithin(roles: readonly PositionedMark[], from: number, to: number): LensMark | null {
  return roles.find((entry) => entry.mark.kind === "role" && entry.from >= from && entry.to <= to)?.mark ?? null;
}

/**
 * The popover as the note stands now: the role mark drawn on its line, if any,
 * the writer's verdict, and `line`, which carries what the lens makes of it.
 */
function describedNow(
  popover: PopoverState,
  roles: readonly PositionedMark[],
  line: RatedLine,
): PopoverState {
  const mark =
    popover.mark === null || popover.mark.kind === "role"
      ? roleMarkWithin(roles, popover.from, popover.to)
      : popover.mark;
  const verdict = verdictFor(popover.line.sentence);
  const sameLens = JSON.stringify(line.lens) === JSON.stringify(popover.line.lens);
  if (mark === popover.mark && verdict === popover.verdict && sameLens) return popover;
  return { ...popover, mark, verdict, line: sameLens ? popover.line : line };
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
  const rolesReady = agent.status?.status === "ready" && Boolean(agent.status.account?.planNoticeSeen);
  const labeller = agent.lensLabeller ?? DEFAULT_LENS_LABELLER;
  const modelInstalled = Boolean(agent.lensModelStatus?.installed);
  const canLabel = canLabelMeaning({ labelsAllowed, engineRoomReady, labeller, modelInstalled });
  const canLabelRoles = labelsAllowed && rolesReady;
  const localReady = labeller === "local" && modelInstalled;
  const canCheck =
    !agent.conversation?.runId &&
    !agent.pendingQuestion &&
    typeof agent.send === "function";

  const [counts, setCounts] = useState<LensCounts>(EMPTY_COUNTS);
  const [meaningStatus, setMeaningStatus] = useState<MeaningStatus>("off");
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [marksRating, setMarksRating] = useState<MarksRating | null>(null);

  const itemsRef = useRef(conversationItems);
  itemsRef.current = conversationItems;
  const canLabelRef = useRef(canLabel);
  canLabelRef.current = canLabel;
  const labelModeRef = useRef({ labeller, modelInstalled });
  labelModeRef.current = { labeller, modelInstalled };
  const blocksRef = useRef<DocLensBlock[]>([]);
  const backingRef = useRef<LensMark[]>([]);
  const meaningRef = useRef<LensMark[]>([]);
  const docRef = useRef<PMNode | null>(null);
  const loadedForNoteRef = useRef<string | null>(null);
  const lastItemsKeyRef = useRef(itemsKey);
  const lastDocChangeAtRef = useRef<number>(Date.now());
  const backingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const meaningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const syncCounts = useCallback(() => {
    if (editor.isDestroyed) return;
    const roles = readingLensRoleMarks(editor.state);
    const next = countMarks(blocksRef.current, backingRef.current, meaningRef.current, roles);
    setCounts((previous) => (sameCounts(previous, next) ? previous : next));
  }, [editor]);

  /**
   * Draws the marks `curatedMarks` keeps of backing and meaning, and the role marks the
   * lens gave, from `lensRoles` when a pass just arrived and otherwise from
   * those still standing in the plugin, after the writer's verdicts.
   */
  const applyPluginMarks = useCallback(
    (lensRoles?: readonly PositionedMark[]) => {
      if (editor.isDestroyed) return;
      const doc = editor.state.doc;
      // Role marks are positioned in the doc as it is now, which `blocksRef` can trail by a debounce.
      const blocks = docRef.current === doc ? blocksRef.current : blocksInDoc(doc);
      const roles = drawnRoles(blocks, lensRoles ?? standingLensRoles(editor.state));
      const positioned = curatedMarks(blocksRef.current, [
        ...positionMarks(blocksRef.current, [...backingRef.current, ...meaningRef.current]),
        ...roles.drawn,
      ]);
      setReadingLensMarks(editor, positioned, roles.turnedOff);
      syncCounts();
      const drawn = readingLensRoleMarks(editor.state);
      const standing = standingLensRoles(editor.state);
      setPopover((current) => {
        if (!current) return current;
        // A roles pass can land while the popover is open, and a rating should record the lens's view as it is then.
        const lines = noteLines(blocks, headingsInDoc(doc, blocks));
        const { place, sentence } = current.line;
        const line =
          lines.sentences[place]?.sentence.text === sentence
            ? ratedLine(noteId, lines, place, roleMarkWithin(standing, current.from, current.to))
            : current.line;
        return describedNow(current, drawn, line);
      });
    },
    [editor, noteId, syncCounts],
  );

  const recomputeBacking = useCallback(
    (lensRoles?: readonly PositionedMark[]) => {
      if (editor.isDestroyed || !noteMatches(editor, noteId)) {
        blocksRef.current = [];
        backingRef.current = [];
        meaningRef.current = [];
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
      applyPluginMarks(lensRoles);
    },
    [editor, noteId, applyPluginMarks],
  );

  /** Redraws on the doc as it is now, loading the note into the lens first when it isn't. */
  const redraw = useCallback(
    (lensRoles?: readonly PositionedMark[]) => {
      if (editor.isDestroyed) return;
      if (loadedForNoteRef.current === noteId && docRef.current === editor.state.doc) {
        applyPluginMarks(lensRoles);
      } else {
        recomputeBacking(lensRoles);
      }
    },
    [editor, noteId, applyPluginMarks, recomputeBacking],
  );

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

  const openPopover = useCallback(
    (pos: number, hit: PositionedMark | null, coords: { x: number; y: number }) => {
      if (editor.isDestroyed || !noteMatches(editor, noteId)) return;
      const doc = editor.state.doc;
      const blocks = docRef.current === doc ? blocksRef.current : blocksInDoc(doc);
      const lines = noteLines(blocks, headingsInDoc(doc, blocks));
      const place = placeAtPos(doc, blocks, lines, pos);
      if (place < 0) return;
      const { block, sentence } = lines.sentences[place];
      const from = posFor(blocks[block], sentence.start);
      const to = posFor(blocks[block], sentence.end);
      const standing = roleMarkWithin(standingLensRoles(editor.state), from, to);
      const line = ratedLine(noteId, lines, place, standing);
      const marks = readingLensKey.getState(editor.state)?.marks ?? [];
      setPopover({
        mark: hit?.mark ?? null,
        secondaryMark: hit?.mark.kind === "role" ? overlappingDetail(marks, hit) : null,
        line,
        from,
        to,
        verdict: verdictFor(line.sentence),
        error: null,
        x: coords.x,
        y: coords.y,
      });
    },
    [editor, noteId],
  );

  const handleMarkClick = useCallback(
    (hit: PositionedMark, coords: { x: number; y: number }) => openPopover(hit.from, hit, coords),
    [openPopover],
  );
  const handleAltClick = useCallback(
    (pos: number, coords: { x: number; y: number }) => {
      if (editor.isDestroyed) return;
      openPopover(pos, lensMarkAt(editor.state, pos), coords);
    },
    [editor, openPopover],
  );
  const clickRef = useRef(handleMarkClick);
  clickRef.current = handleMarkClick;
  const altClickRef = useRef(handleAltClick);
  altClickRef.current = handleAltClick;

  // The writer's verdicts decide what role marks draw, so read them as the lens opens.
  useEffect(() => {
    void loadLineVerdicts();
  }, []);

  // Redraw whenever a verdict changes or the saved ones finish loading.
  useEffect(() => onLineVerdictsChange(() => redraw()), [redraw]);

  // Register the ProseMirror plugin while the lens is active; clear and unregister on unmount.
  useEffect(() => {
    if (editor.isDestroyed) return;
    editor.registerPlugin(
      createReadingLensPlugin({
        onMarkClick: (hit, coords) => clickRef.current(hit, coords),
        onAltClick: (pos, coords) => altClickRef.current(pos, coords),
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
        // The plugin drops a role mark whose sentence was edited, so count what it still draws.
        syncCounts();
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
  }, [editor, noteId, recomputeBacking, scheduleMeaning, syncCounts]);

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

  const {
    eligibility: roleEligibility,
    error: rolesError,
    pass: rolesPass,
  } = useLensRoles({
    editor,
    noteId,
    canLabel: canLabelRoles,
    noteMatches,
    positionMarks,
    onLensRoles: redraw,
  });

  /** Records the writer's verdict on the popover's line. What draws follows through `onLineVerdictsChange`. */
  const rateLine = useCallback((open: PopoverState, verdict: LineVerdict | null) => {
    // The popover's line is rebuilt when a roles pass lands, so its place in the doc says whether it is still this one.
    const showError = (error: string | null) =>
      setPopover((current) => (current?.from === open.from ? { ...current, error } : current));
    showError(null);
    void recordLine(open.line, verdict).then((error) => {
      if (error !== null) showError(error);
    });
  }, []);

  const rateMarks = useCallback(
    (verdict: LineVerdict | null) => {
      if (rolesPass === null || editor.isDestroyed) return;
      const doc = editor.state.doc;
      const blocks = blocksInDoc(doc);
      const lines = noteLines(blocks, headingsInDoc(doc, blocks));
      const marked: MarkedLine[] = readingLensRoleMarks(editor.state).flatMap((entry) => {
        if (entry.mark.kind !== "role") return [];
        const place = placeAtPos(doc, blocks, lines, entry.from);
        if (place < 0) return [];
        return [{ sentence: lines.sentences[place].sentence.text, place, role: entry.mark.role }];
      });
      const previous = marksRating?.pass === rolesPass ? marksRating.verdict : null;
      setMarksRating({ pass: rolesPass, verdict, error: null });
      const rated = { note: noteId, size: lines.sentences.length, listed: lines.listed, marked };
      void recordGeneration(rated, verdict).then((error) => {
        if (error === null) return;
        setMarksRating((current) =>
          current?.pass === rolesPass && current.verdict === verdict
            ? { pass: rolesPass, verdict: previous, error }
            : current,
        );
      });
    },
    [editor, noteId, rolesPass, marksRating],
  );
  const currentRating = marksRating?.pass === rolesPass ? marksRating : null;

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
        rolesError={rolesError ?? currentRating?.error ?? null}
        rating={
          rolesPass === null
            ? undefined
            : { verdict: currentRating?.verdict ?? null, onRate: rateMarks }
        }
        labelsAllowed={labelsAllowed}
        engineRoomReady={engineRoomReady}
        rolesReady={rolesReady}
        rolesLoading={canLabelRoles && roleEligibility === "ok" && rolesPass === null && !rolesError}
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
          sentenceText={popover.line.sentence}
          lensMarked={Boolean(popover.line.lens?.role)}
          verdict={popover.verdict}
          error={popover.error}
          x={popover.x}
          y={popover.y}
          canCheck={canCheck}
          onCheck={handleCheck}
          onRate={(verdict) => rateLine(popover, verdict)}
          onClose={handleClosePopover}
        />
      )}
    </>
  );
}
