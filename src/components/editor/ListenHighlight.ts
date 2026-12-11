import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface ListenMarks {
  sentence: { from: number; to: number } | null;
  word: { from: number; to: number } | null;
}

export interface ListenHighlight {
  show: (marks: ListenMarks) => void;
  remove: () => void;
}

const listenKey = new PluginKey<DecorationSet>("listen-highlight");

function decorations(doc: PMNode, marks: ListenMarks): DecorationSet {
  const found: Decoration[] = [];
  if (marks.sentence && marks.sentence.to > marks.sentence.from) {
    found.push(Decoration.inline(marks.sentence.from, marks.sentence.to, { class: "listen-sentence" }));
  }
  if (marks.word && marks.word.to > marks.word.from) {
    found.push(Decoration.inline(marks.word.from, marks.word.to, { class: "listen-word" }));
  }
  return DecorationSet.create(doc, found);
}

/** Registers the spoken sentence and word highlight on `editor`. */
export function listenHighlight(editor: Editor): ListenHighlight {
  editor.registerPlugin(
    new Plugin<DecorationSet>({
      key: listenKey,
      state: {
        init: () => DecorationSet.empty,
        apply(tr, set) {
          const marks = tr.getMeta(listenKey) as ListenMarks | undefined;
          if (marks) return decorations(tr.doc, marks);
          return tr.docChanged ? set.map(tr.mapping, tr.doc) : set;
        },
      },
      props: {
        decorations: (state) => listenKey.getState(state),
      },
    }),
  );
  return {
    show(marks) {
      if (editor.isDestroyed) return;
      editor.view.dispatch(editor.state.tr.setMeta(listenKey, marks).setMeta("addToHistory", false));
    },
    remove() {
      if (!editor.isDestroyed) editor.unregisterPlugin(listenKey);
    },
  };
}
