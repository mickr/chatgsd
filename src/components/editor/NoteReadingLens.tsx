import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { useAgent, type AgentContextValue, type TranscriptItem } from "../../context/AgentContext";
import { DEFAULT_LENS_LABELLER, type LensLabeller } from "../../services/agent";
import { SOURCE_READS } from "../../lib/agent/citations";
import { inlineAgentPrompt } from "../../lib/agent/inlineDecision";
import {
  cardActions,
  leavesModeOpen,
  risksInMap,
  workThroughRisksInstruction,
  type LensCardAction,
} from "../../lib/agent/lens/actions";
import { backingMarks } from "../../lib/agent/lens/backing";
import { curatedMarks } from "../../lib/agent/lens/curate";
import { blocksInDoc, headingsInDoc, offsetFor, posFor, type DocLensBlock } from "../../lib/agent/lens/docBlocks";
import {
  labelsFor,
  loadLineLabels,
  loadLineVerdicts,
  onLineFeedbackChange,
  recordGeneration,
  recordLabels,
  recordLines,
  recordRisk,
  riskVerdictFor,
  verdictFor,
  type LabelledLine,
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
import { lensMap, type MapFinding } from "../../lib/agent/lens/map";
import { noteLines, placeAt, ratedLine, type NoteLines } from "../../lib/agent/lens/roles";
import type { LensLabel, LensMark, LensRole, WriterLabel } from "../../lib/agent/lens/types";
import {
  LensSummary,
  type LensCounts,
  type MeaningStatus,
} from "../agent/lens/LensSummary";
import { LensSelectionBar } from "../agent/lens/LensSelectionBar";
import { EyeIcon } from "../icons";
import { IconButton, Tooltip } from "../ui";
import { attachRange, detachSelection } from "./AgentChanges";
import { LensGutter } from "./LensGutter";
import { LensMap } from "./LensMap";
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
  /** Whether the popover was opened directly on a risk mark (drawn or turned off). */
  openedOnRisk: boolean;
  line: LabelledLine;
  /** The line's range in the doc the popover opened on. Any edit closes the popover. */
  from: number;
  to: number;
  /** The full range and text an action targets (covers a multi-line gutter run when clicked). */
  actionFrom: number;
  actionTo: number;
  actionText: string;
  verdict: LineVerdict | null;
  riskVerdict: LineVerdict | null;
  /** The writer's labels on the line, at most one per family. */
  labels: WriterLabel[];
  error: string | null;
  x: number;
  y: number;
}

/** The bar over the writer's selection, and the lines it rates or labels. */
interface SelectionState {
  lines: LabelledLine[];
  anchor: { top: number; bottom: number; x: number };
  error: string | null;
  saved: boolean;
}

/** How long a selection holds still before the bar offers to label it. */
const SELECTION_SETTLE_MS = 220;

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

/** The highest-ranked risk or meaning mark overlapping `[from, to]`. */
function overlappingDetail(marks: readonly PositionedMark[], from: number, to: number): LensMark | null {
  let best: PositionedMark | null = null;
  for (const entry of marks) {
    if ((entry.mark.kind !== "meaning" && entry.mark.kind !== "risk") || entry.from >= to || entry.to <= from) continue;
    if (!best || markRank(entry.mark) > markRank(best.mark)) best = entry;
  }
  return best?.mark ?? null;
}

function roleMarkWithin(roles: readonly PositionedMark[], from: number, to: number): LensMark | null {
  return roles.find((entry) => entry.mark.kind === "role" && entry.from >= from && entry.to <= to)?.mark ?? null;
}

function riskMarkWithin(marks: readonly PositionedMark[], from: number, to: number): LensMark | null {
  return marks.find((entry) => entry.mark.kind === "risk" && entry.from >= from && entry.to <= to)?.mark ?? null;
}

function writerMarkWithin(marks: readonly PositionedMark[], from: number, to: number): LensMark | null {
  return marks.find(({ mark, ...range }) => mark.kind !== "backing" && mark.writer && range.from >= from && range.to <= to)?.mark ?? null;
}

function nonRiskWriterMarkWithin(marks: readonly PositionedMark[], from: number, to: number): LensMark | null {
  return marks.find(
    ({ mark, ...range }) =>
      mark.kind !== "backing" && mark.kind !== "risk" && mark.writer && range.from >= from && range.to <= to,
  )?.mark ?? null;
}

/** The sentence labeller's label on the sentence of `block` starting at `start`, or null. */
function meaningOf(marks: readonly LensMark[], block: number, start: number): LensLabel | null {
  for (const mark of marks) {
    if (mark.kind === "meaning" && mark.block === block && mark.start === start) return mark.label;
  }
  return null;
}

/** The value every item shares, or null when they differ. */
function shared<T>(values: readonly (T | null)[]): T | null {
  return values.every((value) => value === values[0]) ? (values[0] ?? null) : null;
}

/**
 * The popover as the note stands now: the writer's label or the role mark
 * drawn on its line, if any, the writer's verdict and label, and `line`, which
 * carries what the lens makes of it.
 */
function describedNow(
  popover: PopoverState,
  marks: readonly PositionedMark[],
  line: LabelledLine,
): PopoverState {
  let mark: LensMark | null;
  if (popover.openedOnRisk) {
    mark = riskMarkWithin(marks, popover.from, popover.to) ?? writerMarkWithin(marks, popover.from, popover.to);
  } else {
    const followsRoles =
      popover.mark === null ||
      popover.mark.kind === "role" ||
      Boolean(popover.mark.kind !== "backing" && popover.mark.writer);
    mark =
      nonRiskWriterMarkWithin(marks, popover.from, popover.to) ??
      (followsRoles ? roleMarkWithin(marks, popover.from, popover.to) : popover.mark) ??
      writerMarkWithin(marks, popover.from, popover.to);
  }
  const secondaryMark = mark?.kind === "role" ? overlappingDetail(marks, popover.from, popover.to) : null;
  const verdict = verdictFor(popover.line.sentence);
  const riskVerdict = riskVerdictFor(popover.line.sentence);
  const labels = labelsFor(popover.line.sentence);
  const sameLabels = labels.join() === popover.labels.join();
  const sameLens =
    JSON.stringify(line.lens) === JSON.stringify(popover.line.lens) && line.meaning === popover.line.meaning;
  if (
    mark === popover.mark &&
    secondaryMark === popover.secondaryMark &&
    verdict === popover.verdict &&
    riskVerdict === popover.riskVerdict &&
    sameLabels &&
    sameLens
  ) {
    return popover;
  }
  return {
    ...popover,
    mark,
    secondaryMark,
    verdict,
    riskVerdict,
    labels: sameLabels ? popover.labels : labels,
    line: sameLens ? popover.line : line,
  };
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
  return labelsAllowed && (labeller === "local" ? modelInstalled : engineRoomReady);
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
  const labeller = agent.lensLabeller ?? DEFAULT_LENS_LABELLER;
  // Whole-note roles use ChatGPT even when sentence labels run on the CPU.
  // Local mode must not schedule either remote path, even during a reinstall.
  const localOnly = labeller === "local";
  const engineRoomReady = !localOnly && agent.engineRoomStatus?.status === "ready";
  const rolesReady = !localOnly && agent.status?.status === "ready" && Boolean(agent.status.account?.planNoticeSeen);
  const modelInstalled = Boolean(agent.lensModelStatus?.installed);
  const canLabel = canLabelMeaning({ labelsAllowed, engineRoomReady, labeller, modelInstalled });
  const canLabelRoles = labelsAllowed && rolesReady;
  const localReady = localOnly && modelInstalled;
  const writerRun = Boolean(agent.conversation?.runId) && !agent.companionChecking;
  const canCheck =
    !writerRun &&
    !agent.pendingQuestion &&
    typeof agent.send === "function";

  const [counts, setCounts] = useState<LensCounts>(EMPTY_COUNTS);
  const [meaningStatus, setMeaningStatus] = useState<MeaningStatus>("off");
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [marksRating, setMarksRating] = useState<MarksRating | null>(null);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  // Bumped when a verdict or label changes, so the selection bar shows what its lines now share.
  const [, setFeedbackTick] = useState(0);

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

  /** `line` at `place` with the sentence labeller's label for it, when the labels are of `doc`. */
  const labelledLine = useCallback(
    (doc: PMNode, lines: NoteLines, place: number, line: RatedLine): LabelledLine => {
      const { block, sentence } = lines.sentences[place];
      const meaning = docRef.current === doc ? meaningOf(meaningRef.current, block, sentence.start) : null;
      return { ...line, meaning };
    },
    [],
  );

  /**
   * Draws the marks `curatedMarks` keeps of backing and meaning, and the role marks the
   * lens gave, from `lensRoles` when a pass just arrived and otherwise from
   * those still standing in the plugin, after the writer's labels and verdicts.
   * A line the writer labelled draws their label and nothing the lens made of it.
   */
  const applyPluginMarks = useCallback(
    (lensRoles?: readonly PositionedMark[]) => {
      if (editor.isDestroyed) return;
      const doc = editor.state.doc;
      // Role marks are positioned in the doc as it is now, which `blocksRef` can trail by a debounce.
      const blocks = docRef.current === doc ? blocksRef.current : blocksInDoc(doc);
      const roles = drawnRoles(blocks, lensRoles ?? standingLensRoles(editor.state));
      const lensMarks = positionMarks(blocksRef.current, [...backingRef.current, ...meaningRef.current]).filter(
        (entry) =>
          entry.mark.kind === "backing" ||
          !roles.labelled.some((label) => entry.from < label.to && entry.to > label.from),
      );
      const positioned = [...curatedMarks(blocksRef.current, [...lensMarks, ...roles.drawn]), ...roles.labelled];
      setReadingLensMarks(editor, positioned, roles.turnedOff);
      syncCounts();
      const marks = readingLensKey.getState(editor.state)?.marks ?? [];
      const standing = standingLensRoles(editor.state);
      setPopover((current) => {
        if (!current) return current;
        // A roles pass can land while the popover is open, and a rating should record the lens's view as it is then.
        const lines = noteLines(blocks, headingsInDoc(doc, blocks));
        const { place, sentence } = current.line;
        const line =
          lines.sentences[place]?.sentence.text === sentence
            ? labelledLine(
                doc,
                lines,
                place,
                ratedLine(
                  noteId,
                  lines,
                  place,
                  roleMarkWithin(standing, current.from, current.to),
                  riskMarkWithin(standing, current.from, current.to),
                ),
              )
            : current.line;
        return describedNow(current, marks, line);
      });
    },
    [editor, noteId, syncCounts, labelledLine],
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
        ? cachedMeaningMarks(blocks, pickVocabulary(doc, labelModeRef.current.labeller), labelModeRef.current)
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

    const mode = labelModeRef.current;
    const vocabulary = pickVocabulary(doc, mode.labeller);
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
      const standingMarks = standingLensRoles(editor.state);
      const standing = roleMarkWithin(standingMarks, from, to);
      const standingRisk = riskMarkWithin(standingMarks, from, to);
      const line = labelledLine(doc, lines, place, ratedLine(noteId, lines, place, standing, standingRisk));
      const marks = readingLensKey.getState(editor.state)?.marks ?? [];
      const riskVerdict = riskVerdictFor(line.sentence);
      const openedOnRisk =
        hit?.mark.kind === "risk" ||
        (hit === null && !standing && Boolean(standingRisk) && riskVerdict === "unwanted");
      const isMultiLineRun = hit?.mark.kind === "meaning" && (hit.mark.run ?? 0) > 1;
      const actionFrom = isMultiLineRun ? hit.from : from;
      const actionTo = isMultiLineRun ? hit.to : to;
      const actionText = isMultiLineRun ? doc.textBetween(actionFrom, actionTo, " ") : line.sentence;
      setSelection(null);
      setPopover({
        mark: hit?.mark ?? null,
        secondaryMark: hit?.mark.kind === "role" ? overlappingDetail(marks, hit.from, hit.to) : null,
        openedOnRisk,
        line,
        from,
        to,
        actionFrom,
        actionTo,
        actionText,
        verdict: verdictFor(line.sentence),
        riskVerdict,
        labels: labelsFor(line.sentence),
        error: null,
        x: coords.x,
        y: coords.y,
      });
    },
    [editor, noteId, labelledLine],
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

  // The writer's verdicts and labels decide what draws, so read them as the lens opens.
  useEffect(() => {
    void loadLineVerdicts();
    void loadLineLabels();
  }, []);

  // Redraw whenever a verdict or label changes or the saved ones finish loading.
  useEffect(
    () =>
      onLineFeedbackChange(() => {
        redraw();
        setFeedbackTick((tick) => tick + 1);
      }),
    [redraw],
  );

  /** The lines under the writer's selection and where it sits on screen, or null when it holds no prose. */
  const readSelection = useCallback((): SelectionState | null => {
    if (editor.isDestroyed || !noteMatches(editor, noteId)) return null;
    const { from, to, empty } = editor.state.selection;
    if (empty || !editor.view.hasFocus()) return null;
    const doc = editor.state.doc;
    const blocks = docRef.current === doc ? blocksRef.current : blocksInDoc(doc);
    const lines = noteLines(blocks, headingsInDoc(doc, blocks));
    const standing = standingLensRoles(editor.state);
    const picked: LabelledLine[] = [];
    lines.sentences.forEach(({ block, sentence }, place) => {
      const start = posFor(blocks[block], sentence.start);
      const end = posFor(blocks[block], sentence.end);
      if (start >= to || end <= from) return;
      picked.push(
        labelledLine(
          doc,
          lines,
          place,
          ratedLine(noteId, lines, place, roleMarkWithin(standing, start, end), riskMarkWithin(standing, start, end)),
        ),
      );
    });
    if (!picked.length) return null;
    const head = editor.view.coordsAtPos(from);
    const tail = editor.view.coordsAtPos(to);
    const box = editor.view.dom.getBoundingClientRect();
    const oneLine = Math.abs(head.top - tail.top) < 2;
    return {
      lines: picked,
      anchor: {
        top: Math.min(head.top, tail.top),
        bottom: Math.max(head.bottom, tail.bottom),
        x: oneLine ? (head.left + tail.left) / 2 : box.left + box.width / 2,
      },
      error: null,
      saved: false,
    };
  }, [editor, noteId, labelledLine]);

  // Offer the selection bar once a selection holds still, and never while the writer is still dragging it.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dragging = false;
    const settle = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!dragging) setSelection(readSelection());
      }, delay);
    };
    const onSelectionUpdate = () => {
      if (editor.state.selection.empty) {
        clearTimeout(timer);
        setSelection(null);
        return;
      }
      settle(SELECTION_SETTLE_MS);
    };
    const onPointerDown = () => {
      dragging = true;
    };
    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      settle(0);
    };
    const onBlur = () => {
      // A click on the bar keeps focus in the note, so a blur means the writer went elsewhere.
      clearTimeout(timer);
      setSelection(null);
    };
    const dom = editor.view.dom;
    editor.on("selectionUpdate", onSelectionUpdate);
    editor.on("blur", onBlur);
    dom.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      clearTimeout(timer);
      editor.off("selectionUpdate", onSelectionUpdate);
      editor.off("blur", onBlur);
      dom.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [editor, readSelection]);

  // The bar follows the selection's place on screen as the note scrolls.
  useEffect(() => {
    if (!selection) return;
    const scrollContainer = scrollContainerRef?.current;
    const onScroll = () => {
      const next = readSelection();
      setSelection((current) => (current && next ? { ...current, anchor: next.anchor } : next));
    };
    scrollContainer?.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollContainer?.removeEventListener("scroll", onScroll);
  }, [selection !== null, scrollContainerRef, readSelection]); // eslint-disable-line react-hooks/exhaustive-deps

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
      setSelection(null);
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
        pickVocabulary(editor.state.doc, labeller),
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

  /** Saves a rating or label of the popover's line. What draws follows through `onLineFeedbackChange`. */
  const savePopover = useCallback(
    (open: PopoverState, save: (lines: readonly LabelledLine[]) => Promise<string | null>) => {
      // The popover's line is rebuilt when a roles pass lands, so its place in the doc says whether it is still this one.
      const showError = (error: string | null) =>
        setPopover((current) => (current?.from === open.from ? { ...current, error } : current));
      showError(null);
      void save([open.line]).then((error) => {
        if (error !== null) showError(error);
      });
    },
    [],
  );

  /** Saves a rating or label of every line under the selection bar, then says whether it all saved. */
  const saveSelection = useCallback(
    (save: (lines: readonly LabelledLine[]) => Promise<string | null>) => {
      if (!selection) return;
      const { lines } = selection;
      setSelection((current) => current && { ...current, error: null, saved: false });
      void save(lines).then((error) => {
        setSelection((current) => (current?.lines === lines ? { ...current, error, saved: error === null } : current));
      });
    },
    [selection],
  );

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
        // A line the writer labelled with a role is theirs, as a pick is.
        return [{ sentence: lines.sentences[place].sentence.text, place, role: entry.mark.writer ? "picked" : entry.mark.role }];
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

  const handleMapOpen = useCallback(
    (finding: MapFinding) => {
      if (editor.isDestroyed) return;
      const hit = readingLensRoleMarks(editor.state)
        .filter((entry) => entry.from === finding.from && entry.to === finding.to)
        .sort((a, b) => markRank(b.mark) - markRank(a.mark))[0];
      if (!hit) return;
      const { left, bottom } = editor.view.coordsAtPos(finding.from);
      openPopover(finding.from, hit, { x: left, y: bottom });
    },
    [editor, openPopover],
  );

  const handleCheck = useCallback(
    (sentenceText: string) => {
      const message = `Check this against a source: ${sentenceText}`;
      if (!agent.open) agent.focusPanel?.();
      void agent.send(message, undefined, "coedit");
    },
    [agent],
  );

  const handleCardAction = useCallback(
    (target: PopoverState, action: LensCardAction) => {
      if (editor.isDestroyed) return;
      if (action.attachSelection === false) {
        detachSelection(editor);
      } else {
        attachRange(editor, { from: target.actionFrom, to: target.actionTo });
      }
      const prompt = inlineAgentPrompt(editor, action.instruction, action.mode);
      if (!agent.open) agent.focusPanel?.();
      void agent.send(prompt, undefined, "coedit", { openRequest: leavesModeOpen(action.mode) });
    },
    [agent, editor],
  );

  const handleWorkThroughRisks = useCallback(() => {
    if (editor.isDestroyed) return;
    const risks = risksInMap(lensMap(editor.state.doc, readingLensRoleMarks(editor.state)));
    if (!risks.length) return;
    setPopover(null);
    detachSelection(editor);
    const prompt = inlineAgentPrompt(editor, workThroughRisksInstruction(risks));
    if (!agent.open) agent.focusPanel?.();
    void agent.send(prompt, undefined, "coedit", { openRequest: true });
  }, [agent, editor]);

  const argumentMapOpen = Boolean(agent.argumentMap);
  // What every line under the selection shares, so the bar can show it pressed.
  const selectionVerdict = selection && shared(selection.lines.map((line) => verdictFor(line.sentence)));
  const selectionLabels = selection
    ? labelsFor(selection.lines[0].sentence).filter((label) =>
        selection.lines.every((line) => labelsFor(line.sentence).includes(label)),
      )
    : [];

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
        localOnly={localOnly}
        canWorkThroughRisks={canCheck}
        onWorkThroughRisks={handleWorkThroughRisks}
        onEnableLabels={handleEnableLabels}
      />
      {!argumentMapOpen && (
        <>
          <LensGutter
            editor={editor}
            scrollContainerRef={scrollContainerRef}
            onMarkClick={handleMarkClick}
          />
          <LensMap
            editor={editor}
            scrollContainerRef={scrollContainerRef}
            onOpen={handleMapOpen}
            canAct={canCheck}
            onWorkThroughRisks={handleWorkThroughRisks}
          />
        </>
      )}
      {popover && (
        <NoteLensPopover
          mark={popover.mark}
          secondaryMark={popover.secondaryMark}
          sentenceText={popover.line.sentence}
          lensMarked={Boolean(popover.line.lens?.role)}
          lensRiskMarked={(popover.line.lens?.riskAgreeing ?? 0) >= 2}
          verdict={popover.verdict}
          riskVerdict={popover.riskVerdict}
          labels={popover.labels}
          error={popover.error}
          x={popover.x}
          y={popover.y}
          canCheck={canCheck}
          onCheck={handleCheck}
          actions={cardActions({
            mark: popover.mark,
            secondaryMark: popover.secondaryMark,
            passageText: popover.actionText,
            place: popover.line.place,
          })}
          onAction={(action) => handleCardAction(popover, action)}
          onRate={(verdict) => savePopover(popover, (lines) => recordLines(lines, verdict))}
          onRateRisk={(verdict) => savePopover(popover, (lines) => recordRisk(lines, verdict))}
          onLabel={(change) => savePopover(popover, (lines) => recordLabels(lines, change))}
          onClose={handleClosePopover}
        />
      )}
      {selection && !popover && (
        <LensSelectionBar
          lines={selection.lines.length}
          verdict={selectionVerdict}
          labels={selectionLabels}
          error={selection.error}
          saved={selection.saved}
          anchor={selection.anchor}
          onRate={(verdict) => saveSelection((lines) => recordLines(lines, verdict))}
          onLabel={(change) => saveSelection((lines) => recordLabels(lines, change))}
        />
      )}
    </>
  );
}
