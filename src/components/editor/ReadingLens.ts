import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { blockFromTextblock, offsetFor } from "../../lib/agent/lens/docBlocks";
import type { LensMark } from "../../lib/agent/lens/types";

export interface PositionedMark {
  from: number;
  to: number;
  mark: LensMark;
}

interface RoleSnapshot {
  expected: string;
  wholeSentence: boolean;
}

export interface ReadingLensState {
  marks: PositionedMark[];
  decorations: DecorationSet;
  roleSnapshots: (RoleSnapshot | null)[];
}

export type MarkClickHandler = (
  hit: PositionedMark,
  coords: { x: number; y: number },
) => void;

export interface ReadingLensPluginOptions {
  onMarkClick?: MarkClickHandler;
}

interface ReadingLensMeta {
  marks?: PositionedMark[];
  onMarkClick?: MarkClickHandler | null;
}

export const readingLensKey = new PluginKey<ReadingLensState>("reading-lens");

export function markRank(mark: LensMark): number {
  if (mark.kind === "backing") {
    if (mark.verdict === "missing") return 7;
    if (mark.verdict === "unknown") return 6;
    return 5;
  }
  if (mark.kind === "role") {
    return mark.certainty === "solid" ? 4 : 3;
  }
  return mark.certainty === "solid" ? 2 : 1;
}

function markClass(mark: LensMark): string {
  if (mark.kind === "backing") return `lens-mark lens-${mark.verdict}`;
  if (mark.kind === "role") return `lens-mark lens-role-${mark.role}-${mark.certainty}`;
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
  if (entry.mark.kind !== "role") return null;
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
): { marks: PositionedMark[]; roleSnapshots: (RoleSnapshot | null)[]; dropped: boolean } {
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
  return { marks: mapped, roleSnapshots: nextSnapshots, dropped };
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

/** Returns all surviving whole-note role marks currently mapped in plugin state. */
export function readingLensRoleMarks(state: EditorState): PositionedMark[] {
  const pluginState = readingLensKey.getState(state);
  if (!pluginState?.marks.length) return [];
  return pluginState.marks.filter((entry) => entry.mark.kind === "role");
}

/** Creates the ProseMirror plugin that draws reading-lens inline decorations on the note. */
export function createReadingLensPlugin(
  options: ReadingLensPluginOptions = {},
): Plugin<ReadingLensState> {
  let onMarkClick: MarkClickHandler | undefined = options.onMarkClick;

  return new Plugin<ReadingLensState>({
    key: readingLensKey,
    state: {
      init: () => ({ marks: [], decorations: DecorationSet.empty, roleSnapshots: [] }),
      apply(tr, previous) {
        const meta = tr.getMeta(readingLensKey) as ReadingLensMeta | undefined;
        if (meta && "onMarkClick" in meta) {
          onMarkClick = meta.onMarkClick ?? undefined;
        }
        if (meta?.marks !== undefined) {
          const marks = validMarksForDoc(tr.doc, meta.marks);
          const roleSnapshots = marks.map((entry) => snapshotRole(tr.doc, entry));
          return { marks, decorations: buildDecorations(tr.doc, marks), roleSnapshots };
        }
        if (!tr.docChanged || !previous.marks.length) return previous;
        const { marks, roleSnapshots, dropped } = mapMarks(
          previous.marks,
          previous.roleSnapshots,
          tr,
        );
        return {
          marks,
          roleSnapshots,
          decorations: dropped
            ? buildDecorations(tr.doc, marks)
            : previous.decorations.map(tr.mapping, tr.doc),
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
        const hit = lensMarkAt(view.state, pos);
        if (hit) {
          onMarkClick?.(hit, { x: event.clientX, y: event.clientY });
        }
        return false;
      },
    },
  });
}

/** Replaces the marks currently drawn by the reading-lens plugin without touching undo history. */
export function setReadingLensMarks(editor: Editor, marks: PositionedMark[]): void {
  if (editor.isDestroyed || !readingLensKey.getState(editor.state)) return;
  editor.view.dispatch(
    editor.state.tr.setMeta(readingLensKey, { marks }).setMeta("addToHistory", false),
  );
}
