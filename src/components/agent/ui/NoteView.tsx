import { useSyncExternalStore } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { useEditorState } from "@tiptap/react";
import { useAgent } from "../../../context/AgentContext";
import { useAgentDocument } from "../../../context/AgentDocumentContext";
import {
  noteViewProps,
  resolveNoteView,
  type NoteViewData,
  type NoteViewRequest,
} from "../../../lib/agent/ui/noteView";
import "./NoteView.css";

// A ProseMirror source node is shared by both renderers and replaced when edited.
// View controls live only as long as their source, outside document and chat history.
function selection<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
const checkSelections = new WeakMap<
  PMNode,
  ReturnType<typeof selection<string[]>>
>();
const passageSelections = new WeakMap<
  PMNode,
  Map<string, ReturnType<typeof selection<number>>>
>();
function Checks({
  anchor,
  columns,
  rows,
}: Extract<NoteViewData, { kind: "checks" }> & { anchor: PMNode }) {
  let store = checkSelections.get(anchor);
  if (!store) {
    store = selection(columns.slice(1));
    checkSelections.set(anchor, store);
  }
  const required = useSyncExternalStore(store.subscribe, store.get);
  return (
    <div>
      <fieldset>
        <legend>Required checks</legend>
        {columns.slice(1).map((name) => (
          <label key={name}>
            <input
              type="checkbox"
              checked={required.includes(name)}
              onChange={(event) => {
                const checked = event.target.checked;
                store.set(
                  checked
                    ? [...required, name]
                    : required.filter((c) => c !== name),
                );
              }}
            />
            {name}
          </label>
        ))}
      </fieldset>
      <ul>
        {rows.map((row, i) => (
          <li key={i}>
            <span>{row[0]}</span>
            <b>
              {required.length
                ? required.every(
                    (c) => row[columns.indexOf(c)]?.toLowerCase() === "pass",
                  )
                  ? "Meets checks"
                  : "Excluded"
                : "—"}
            </b>
          </li>
        ))}
      </ul>
    </div>
  );
}
function Passages({
  anchor,
  choices,
}: Extract<NoteViewData, { kind: "passages" }> & { anchor: PMNode }) {
  let selections = passageSelections.get(anchor);
  if (!selections) {
    selections = new Map();
    passageSelections.set(anchor, selections);
  }
  const key = JSON.stringify(choices);
  let store = selections.get(key);
  if (!store) {
    store = selection(0);
    selections.set(key, store);
  }
  const index = useSyncExternalStore(store.subscribe, store.get);
  return (
    <div>
      <label>
        Compare passages{" "}
        <select
          value={index}
          onChange={(e) => store.set(Number(e.target.value))}
        >
          {choices.map((c, i) => (
            <option key={i} value={i}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <blockquote>{choices[index].quote}</blockquote>
    </div>
  );
}
export function SourceReadingView({
  data,
  anchor,
}: {
  data: NoteViewData;
  anchor: PMNode;
}) {
  return (
    <div className="note-reading-view">
      {data.kind === "checks" ? (
        <Checks anchor={anchor} {...data} />
      ) : (
        <Passages anchor={anchor} {...data} />
      )}
    </div>
  );
}
function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/** The chat's record of a reading view: what was added, what it rests on, and that nothing ran. */
export function NoteViewSummary({
  heading,
  data,
  onShow,
}: {
  heading: string;
  data: NoteViewData | null;
  onShow: () => void;
}) {
  if (!data)
    return (
      <section className="note-view-summary">
        <small>no matching source for “{heading}” in the current note</small>
      </section>
    );
  const what =
    data.kind === "checks"
      ? `Filter over the Pass/Fail table: ${plural(data.rows.length, "row")}, ${plural(data.columns.length - 1, "check")}`
      : `Comparison of ${plural(data.choices.length, "quoted passage")}`;
  return (
    <section className="note-view-summary">
      <b>Added beside “{heading}”</b>
      <span>{what}</span>
      {data.kind === "passages" && (
        <details>
          <summary>
            rests on {plural(data.choices.length, "sentence")} from the note
          </summary>
          {data.choices.map((choice) => (
            <blockquote key={choice.quote}>{choice.quote}</blockquote>
          ))}
        </details>
      )}
      <small>
        read from the note · nothing ran
        <button type="button" onClick={onShow}>
          Show
        </button>
      </small>
    </section>
  );
}
export function ChatNoteView({ request }: { request: NoteViewRequest }) {
  const { editor } = useAgent();
  const { currentNote } = useAgentDocument();
  const parsed = noteViewProps.safeParse(request);
  const doc = useEditorState({
    editor,
    selector: ({ editor: ed }) => ed?.state.doc ?? null,
  });
  const view =
    doc &&
    editor?.storage.scratchDocument.noteId === currentNote?.id &&
    parsed.success
      ? resolveNoteView(doc, parsed.data)
      : null;
  const heading = parsed.success ? parsed.data.heading : "Note view";
  // Opens the widget without touching the editor's selection, document, or history.
  const show = () => {
    const widget = [
      ...(editor?.view.dom.querySelectorAll<HTMLDetailsElement>(
        "details.note-reading-widget",
      ) ?? []),
    ].find((element) => element.dataset.noteView === heading);
    if (!widget) return;
    widget.open = true;
    widget.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  return (
    <NoteViewSummary
      heading={heading}
      data={view?.data ?? null}
      onShow={show}
    />
  );
}
