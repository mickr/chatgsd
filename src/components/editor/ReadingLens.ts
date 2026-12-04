import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { LensMark } from "../../lib/agent/lens/types";

export interface PositionedMark {
  from: number;
  to: number;
  mark: LensMark;
}

export interface ReadingLensState {
  marks: PositionedMark[];
  decorations: DecorationSet;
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
    if (mark.verdict === "missing") return 5;
    if (mark.verdict === "unknown") return 4;
    return 3;
  }
  return mark.certainty === "solid" ? 2 : 1;
}

function markClass(mark: LensMark): string {
  if (mark.kind === "backing") return `lens-mark lens-${mark.verdict}`;
  return `lens-mark lens-${mark.label}-${mark.certainty}`;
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

function mapMarks(marks: readonly PositionedMark[], tr: Transaction): PositionedMark[] {
  const mapped: PositionedMark[] = [];
  for (const entry of marks) {
    const from = tr.mapping.map(entry.from, 1);
    const to = tr.mapping.map(entry.to, -1);
    if (from < to) mapped.push({ ...entry, from, to });
  }
  return mapped;
}

/** Returns the highest-ranked reading-lens mark covering `pos`, or null if none does. */
export function lensMarkAt(state: EditorState, pos: number): PositionedMark | null {
  const pluginState = readingLensKey.getState(state);
  if (!pluginState?.marks.length) return null;

  let best: PositionedMark | null = null;
  let bestRank = -1;
  for (const entry of pluginState.marks) {
    if (pos < entry.from || pos > entry.to) continue;
    const rank = markRank(entry.mark);
    if (rank > bestRank) {
      best = entry;
      bestRank = rank;
    }
  }
  return best;
}

/** Creates the ProseMirror plugin that draws reading-lens inline decorations on the note. */
export function createReadingLensPlugin(
  options: ReadingLensPluginOptions = {},
): Plugin<ReadingLensState> {
  let onMarkClick: MarkClickHandler | undefined = options.onMarkClick;

  return new Plugin<ReadingLensState>({
    key: readingLensKey,
    state: {
      init: () => ({ marks: [], decorations: DecorationSet.empty }),
      apply(tr, previous) {
        const meta = tr.getMeta(readingLensKey) as ReadingLensMeta | undefined;
        if (meta && "onMarkClick" in meta) {
          onMarkClick = meta.onMarkClick ?? undefined;
        }
        if (meta?.marks !== undefined) {
          const marks = validMarksForDoc(tr.doc, meta.marks);
          return { marks, decorations: buildDecorations(tr.doc, marks) };
        }
        if (!tr.docChanged || !previous.marks.length) return previous;
        return {
          marks: mapMarks(previous.marks, tr),
          decorations: previous.decorations.map(tr.mapping, tr.doc),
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
