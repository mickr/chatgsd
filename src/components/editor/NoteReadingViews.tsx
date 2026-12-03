import { useEffect, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { useAgent } from "../../context/AgentContext";
import { renderableSpec, splitReply } from "../../lib/agent/ui/content";
import {
  noteViewProps,
  resolveNoteView,
  type NoteViewRequest,
} from "../../lib/agent/ui/noteView";
import { SourceReadingView } from "../agent/ui/NoteView";

const key = new PluginKey<DecorationSet>("note-reading-views");
const sourceIds = new WeakMap<PMNode, number>();
let nextSourceId = 0;

function decorations(doc: PMNode, requests: NoteViewRequest[]) {
  const widgets: Decoration[] = [];
  for (const request of requests) {
    const view = resolveNoteView(doc, request);
    if (!view) continue;
    // A replacement with identical text still owns a different shared control state.
    if (!sourceIds.has(view.anchor)) sourceIds.set(view.anchor, ++nextSourceId);
    let root: Root | undefined;
    widgets.push(
      Decoration.widget(
        view.pos,
        () => {
          const box = document.createElement("details");
          box.className = "note-reading-widget";
          box.dataset.noteView = request.heading;
          box.contentEditable = "false";
          const title = document.createElement("summary");
          title.textContent = {
            checks: "Explore the recorded checks",
            passages: "Compare passages",
          }[view.data.kind];
          const host = document.createElement("div");
          box.append(title, host);
          root = createRoot(host);
          root.render(
            <SourceReadingView data={view.data} anchor={view.anchor} />,
          );
          return box;
        },
        {
          key: JSON.stringify([
            sourceIds.get(view.anchor),
            request.heading,
            view.data,
          ]),
          side: -1,
          ignoreSelection: true,
          stopEvent: () => true,
          destroy: () => {
            const mounted = root;
            queueMicrotask(() => mounted?.unmount());
          },
        },
      ),
    );
  }
  return DecorationSet.create(doc, widgets);
}

export function NoteReadingViews({
  editor,
  noteId,
}: {
  editor: Editor;
  noteId: string;
}) {
  const { conversation } = useAgent();
  // Stable across streamed prose and tool events so using the chat doesn't reset an open view.
  const encoded = useMemo(() => {
    const chosen = new Map<string, NoteViewRequest>();
    for (const item of conversation.items) {
      if (item.type !== "text" || !item.text.includes("NoteView")) continue;
      for (const segment of splitReply(item.text, true)) {
        if (segment.type !== "spec" || !segment.complete) continue;
        const spec = renderableSpec(segment.spec);
        const root = spec?.elements[spec.root];
        if (root?.type !== "NoteView") continue;
        const parsed = noteViewProps.safeParse(root.props);
        if (parsed.success) chosen.set(parsed.data.heading, parsed.data);
      }
    }
    return JSON.stringify([...chosen.values()]);
  }, [conversation.items]);
  useEffect(() => {
    const requests: NoteViewRequest[] = JSON.parse(encoded);
    if (!requests.length || editor.isDestroyed) return;
    const resolve = (doc: PMNode) =>
      editor.storage.scratchDocument.noteId === noteId
        ? decorations(doc, requests)
        : DecorationSet.empty;
    editor.registerPlugin(
      new Plugin({
        key,
        state: {
          init: (_, state) => resolve(state.doc),
          apply: (tr, prior) => (tr.docChanged ? resolve(tr.doc) : prior),
        },
        props: { decorations: (state) => key.getState(state) },
      }),
    );
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(key);
    };
  }, [editor, noteId, encoded]);
  return null;
}
