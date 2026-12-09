import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { blockFromTextblock, offsetFor, posFor, type DocLensBlock } from "../../lib/agent/lens/docBlocks";
import { LABEL_FAMILY, labelsFor, riskVerdictFor, shownRole, verdictFor } from "../../lib/agent/lens/feedback";
import type { LensMark, PositionedMark, WriterLabel } from "../../lib/agent/lens/types";

export type { PositionedMark };

interface RoleSnapshot {
  expected: string;
  wholeSentence: boolean;
}

export interface ReadingLensState {
  marks: PositionedMark[];
  decorations: DecorationSet;
  roleSnapshots: (RoleSnapshot | null)[];
  /**
   * Role marks the lens gave that the writer turned off. They follow edits
   * exactly as drawn role marks do, so withdrawing the verdict can draw them
   * again, but are never drawn, counted or clicked.
   */
  turnedOff: PositionedMark[];
  turnedOffSnapshots: (RoleSnapshot | null)[];
}

export type MarkClickHandler = (
  hit: PositionedMark,
  coords: { x: number; y: number },
) => void;

export type LineClickHandler = (pos: number, coords: { x: number; y: number }) => void;

export interface ReadingLensPluginOptions {
  onMarkClick?: MarkClickHandler;
  /** Called on ⌥-click anywhere in the note, marked or not, in place of `onMarkClick`. */
  onAltClick?: LineClickHandler;
}

interface ReadingLensMeta {
  marks?: PositionedMark[];
  turnedOff?: PositionedMark[];
  onMarkClick?: MarkClickHandler | null;
}

export const readingLensKey = new PluginKey<ReadingLensState>("reading-lens");

export function markRank(mark: LensMark): number {
  if (mark.kind === "backing") {
    if (mark.verdict === "missing") return 7;
    if (mark.verdict === "unknown") return 6;
    return 5;
  }
  if (mark.kind === "risk") return mark.certainty === "solid" ? 2.75 : 2.5;
  if (mark.kind === "role") {
    return mark.certainty === "solid" ? 4 : 3;
  }
  return mark.certainty === "solid" ? 2 : 1;
}

function markClass(mark: LensMark): string {
  if (mark.kind === "backing") return `lens-mark lens-${mark.verdict}`;
  if (mark.kind === "role") return `lens-mark lens-role-${mark.role}-${mark.certainty}`;
  if (mark.kind === "risk") return `lens-mark lens-risk-${mark.certainty}`;
  // A run is drawn by its bracket in the gutter, not by underlining every line.
  if (mark.run) return `lens-mark lens-run lens-run-${mark.label}`;
  return `lens-mark lens-${mark.label}-${mark.certainty}`;
}

function exactSentenceAt(doc: PMNode, from: number, to: number): string | null {
  if (from < 0 || to > doc.content.size || from >= to) return null;
  const $from = doc.resolve(from);
  if (!$from.parent.isTextblock) return null;
  const blockStart = $from.before();
  if (to > blockStart + 1 + $from.parent.content.size) return null;
  const block = blockFromTextblock($from.parent, blockStart);
  if (!block) return null;
  const start = offsetFor(block, from);
  const end = offsetFor(block, to);
  const match = block.sentences.find(
    (sentence) => sentence.start === start && sentence.end === end,
  );
  return match ? match.text : null;
}

function snapshotRole(doc: PMNode, entry: PositionedMark): RoleSnapshot | null {
  if (entry.mark.kind !== "role" && entry.mark.kind !== "risk") return null;
  const sentence = exactSentenceAt(doc, entry.from, entry.to);
  if (sentence !== null) return { expected: sentence, wholeSentence: true };
  return {
    expected: doc.textBetween(entry.from, entry.to, "\n", " "),
    wholeSentence: false,
  };
}

function roleMatchesSnapshot(
  doc: PMNode,
  from: number,
  to: number,
  snapshot: RoleSnapshot,
): boolean {
  if (snapshot.wholeSentence) {
    return exactSentenceAt(doc, from, to) === snapshot.expected;
  }
  return doc.textBetween(from, to, "\n", " ") === snapshot.expected;
}

function validMarksForDoc(doc: PMNode, marks: readonly PositionedMark[]): PositionedMark[] {
  const size = doc.content.size;
  return marks.filter((entry) => entry.from >= 0 && entry.to <= size && entry.from < entry.to);
}

function buildDecorations(doc: PMNode, marks: readonly PositionedMark[]): DecorationSet {
  const decorations = marks.map((entry) =>
    Decoration.inline(
      entry.from,
      entry.to,
      { class: markClass(entry.mark) },
      { inclusiveStart: false, inclusiveEnd: false },
    ),
  );
  return DecorationSet.create(doc, decorations);
}

function mapMarks(
  marks: readonly PositionedMark[],
  snapshots: readonly (RoleSnapshot | null)[],
  tr: Transaction,
): { marks: PositionedMark[]; snapshots: (RoleSnapshot | null)[]; dropped: boolean } {
  const mapped: PositionedMark[] = [];
  const nextSnapshots: (RoleSnapshot | null)[] = [];
  let dropped = false;

  for (let i = 0; i < marks.length; i++) {
    const entry = marks[i];
    const from = tr.mapping.map(entry.from, 1);
    const to = tr.mapping.map(entry.to, -1);
    if (from >= to) {
      dropped = true;
      continue;
    }
    const snapshot = snapshots[i] ?? null;
    if (snapshot && !roleMatchesSnapshot(tr.doc, from, to, snapshot)) {
      dropped = true;
      continue;
    }
    mapped.push({ ...entry, from, to });
    nextSnapshots.push(snapshot);
  }
  return { marks: mapped, snapshots: nextSnapshots, dropped };
}

/** Returns all reading-lens marks covering `pos`, ranked highest first. */
export function lensMarksAt(state: EditorState, pos: number): PositionedMark[] {
  const pluginState = readingLensKey.getState(state);
  if (!pluginState?.marks.length) return [];

  const hits = pluginState.marks.filter((entry) => pos >= entry.from && pos <= entry.to);
  hits.sort((a, b) => markRank(b.mark) - markRank(a.mark));
  return hits;
}

/** Returns the highest-ranked reading-lens mark covering `pos`, or null if none does. */
export function lensMarkAt(state: EditorState, pos: number): PositionedMark | null {
  return lensMarksAt(state, pos)[0] ?? null;
}

/** Returns all surviving whole-note role marks currently drawn, the writer's picks included. */
export function readingLensRoleMarks(state: EditorState): PositionedMark[] {
  const pluginState = readingLensKey.getState(state);
  if (!pluginState?.marks.length) return [];
  return pluginState.marks.filter((entry) => entry.mark.kind === "role" || entry.mark.kind === "risk");
}

/** The role marks the lens gave this note that still stand after edits, drawn or turned off, without the writer's picks or labels. */
export function standingLensRoles(state: EditorState): PositionedMark[] {
  const pluginState = readingLensKey.getState(state);
  if (!pluginState) return [];
  const drawn = pluginState.marks.filter(
    ({ mark }) => (mark.kind === "risk" || (mark.kind === "role" && mark.role !== "picked")) && !mark.writer,
  );
  return [...drawn, ...pluginState.turnedOff];
}

/** The mark a writer's label draws on a sentence. */
function labelMark(label: WriterLabel, block: number, start: number, end: number): LensMark {
  if (label === "risk") return { kind: "risk", block, start, end, certainty: "solid", writer: true };
  if (label === "main" || label === "cornerstone" || label === "key_fact") {
    return { kind: "role", block, start, end, role: label, certainty: "solid", writer: true };
  }
  return { kind: "meaning", block, start, end, label, certainty: "solid", writer: true };
}

/**
 * Splits the lens's role and risk marks into what draws and what the writer
 * turned off, by the writer's labels and verdict on each sentence of `blocks`,
 * the prose of the doc the marks are positioned in.
 *
 * - A label draws over what the lens made of its line in the label's family
 *   only: a role label turns off the lens's role, a risk label its risk.
 *   Role and risk labels draw in `drawn`, meaning labels in `labelled`.
 * - A line the writer wants that the lens left unmarked draws as a solid pick.
 * - A lens mark that covers no whole sentence keeps drawing.
 */
export function drawnRoles(
  blocks: readonly DocLensBlock[],
  lens: readonly PositionedMark[],
): { drawn: PositionedMark[]; turnedOff: PositionedMark[]; labelled: PositionedMark[] } {
  const unmatched = new Map(lens.filter((entry) => entry.mark.kind === "role").map((entry) => [`${entry.from}:${entry.to}`, entry]));
  const drawn: PositionedMark[] = [];
  const turnedOff: PositionedMark[] = [];
  const labelled: PositionedMark[] = [];
  const riskLabelled: { from: number; to: number }[] = [];
  blocks.forEach((block, index) => {
    for (const sentence of block.sentences) {
      const from = posFor(block, sentence.start);
      const to = posFor(block, sentence.end);
      const key = `${from}:${to}`;
      const lensMark = unmatched.get(key) ?? null;
      unmatched.delete(key);
      let roleLabelled = false;
      for (const label of labelsFor(sentence.text)) {
        const entry = { from, to, mark: labelMark(label, index, sentence.start, sentence.end) };
        (entry.mark.kind === "meaning" ? labelled : drawn).push(entry);
        if (LABEL_FAMILY[label] === "role") roleLabelled = true;
        if (LABEL_FAMILY[label] === "risk") riskLabelled.push({ from, to });
      }
      if (riskVerdictFor(sentence.text) === "unwanted") {
        riskLabelled.push({ from, to });
      }
      if (roleLabelled) {
        if (lensMark) turnedOff.push(lensMark);
        continue;
      }
      const lensRole =
        lensMark?.mark.kind === "role" && lensMark.mark.role !== "picked" ? lensMark.mark.role : null;
      const role = shownRole(lensRole, verdictFor(sentence.text));
      if (role === "picked") {
        const { start, end } = sentence;
        drawn.push({ from, to, mark: { kind: "role", block: index, start, end, role, certainty: "solid" } });
      } else if (role && lensMark) {
        drawn.push(lensMark);
      } else if (lensMark) {
        turnedOff.push(lensMark);
      }
    }
  });
  for (const entry of lens) {
    if (entry.mark.kind !== "risk") continue;
    const covered = riskLabelled.some((range) => entry.from < range.to && entry.to > range.from);
    (covered ? turnedOff : drawn).push(entry);
  }
  return { drawn: [...drawn, ...unmatched.values()], turnedOff, labelled };
}

/** Creates the ProseMirror plugin that draws reading-lens inline decorations on the note. */
export function createReadingLensPlugin(
  options: ReadingLensPluginOptions = {},
): Plugin<ReadingLensState> {
  let onMarkClick: MarkClickHandler | undefined = options.onMarkClick;
  const { onAltClick } = options;

  return new Plugin<ReadingLensState>({
    key: readingLensKey,
    state: {
      init: () => ({
        marks: [],
        decorations: DecorationSet.empty,
        roleSnapshots: [],
        turnedOff: [],
        turnedOffSnapshots: [],
      }),
      apply(tr, previous) {
        const meta = tr.getMeta(readingLensKey) as ReadingLensMeta | undefined;
        if (meta && "onMarkClick" in meta) {
          onMarkClick = meta.onMarkClick ?? undefined;
        }
        if (meta?.marks !== undefined) {
          const marks = validMarksForDoc(tr.doc, meta.marks);
          const turnedOff = validMarksForDoc(tr.doc, meta.turnedOff ?? []);
          return {
            marks,
            decorations: buildDecorations(tr.doc, marks),
            roleSnapshots: marks.map((entry) => snapshotRole(tr.doc, entry)),
            turnedOff,
            turnedOffSnapshots: turnedOff.map((entry) => snapshotRole(tr.doc, entry)),
          };
        }
        if (!tr.docChanged || (!previous.marks.length && !previous.turnedOff.length)) {
          return previous;
        }
        const drawn = mapMarks(previous.marks, previous.roleSnapshots, tr);
        const off = mapMarks(previous.turnedOff, previous.turnedOffSnapshots, tr);
        return {
          marks: drawn.marks,
          roleSnapshots: drawn.snapshots,
          decorations: drawn.dropped
            ? buildDecorations(tr.doc, drawn.marks)
            : previous.decorations.map(tr.mapping, tr.doc),
          turnedOff: off.marks,
          turnedOffSnapshots: off.snapshots,
        };
      },
    },
    props: {
      decorations(state) {
        return readingLensKey.getState(state)?.decorations ?? DecorationSet.empty;
      },
      handleClick(view, pos, event) {
        if (event.button !== 0) return false;
        if (event.target instanceof Element && event.target.closest("a, button")) {
          return false;
        }
        const coords = { x: event.clientX, y: event.clientY };
        if (event.altKey && onAltClick) {
          onAltClick(pos, coords);
          return false;
        }
        const hit = lensMarkAt(view.state, pos);
        if (hit) {
          onMarkClick?.(hit, coords);
        }
        return false;
      },
    },
  });
}

/**
 * Replaces the marks drawn by the reading-lens plugin, and the lens's role
 * marks the writer turned off, without touching undo history.
 */
export function setReadingLensMarks(
  editor: Editor,
  marks: PositionedMark[],
  turnedOff: PositionedMark[] = [],
): void {
  if (editor.isDestroyed || !readingLensKey.getState(editor.state)) return;
  const meta: ReadingLensMeta = { marks, turnedOff };
  editor.view.dispatch(editor.state.tr.setMeta(readingLensKey, meta).setMeta("addToHistory", false));
}
