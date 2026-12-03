// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import { expect, it, vi } from "vitest";
import { resolveNoteView } from "../../../lib/agent/ui/noteView";
import { NoteViewSummary, SourceReadingView } from "./NoteView";

it("keeps a reading choice when the editor rebuilds the view, without editing Markdown", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const editor = new Editor({
    extensions: [StarterKit, TableKit, Markdown],
    contentType: "markdown",
    content:
      "## API\n\n| Kind | Caller | Identity |\n| --- | --- | --- |\n| Wrapper | Pass | Fail |",
  });
  const original = editor.getMarkdown();
  const view = resolveNoteView(editor.state.doc, {
    heading: "API",
    kind: "checks",
    choices: [],
  })!;
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <>
          <SourceReadingView {...view} />
          <SourceReadingView {...view} />
        </>,
      ),
    );
    const boxes = host.querySelectorAll<HTMLInputElement>("input");
    expect(host.querySelectorAll("li b")[0].textContent).toBe("Excluded");
    act(() => boxes[1].click());
    expect(boxes[3].checked).toBe(false);
    expect(
      [...host.querySelectorAll("li b")].map((node) => node.textContent),
    ).toEqual(["Meets checks", "Meets checks"]);
    expect(editor.getMarkdown()).toBe(original);
  } finally {
    act(() => root.unmount());
    editor.destroy();
    vi.unstubAllGlobals();
  }
});

it("records what a view rests on in chat without offering its controls", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const editor = new Editor({
    extensions: [StarterKit, TableKit, Markdown],
    contentType: "markdown",
    content: "## Revisions\n\nPassed on abc. Failed on def.",
  });
  const view = resolveNoteView(editor.state.doc, {
    heading: "Revisions",
    kind: "passages",
    choices: [
      { label: "Before", quote: "Passed on abc." },
      { label: "After", quote: "Failed on def." },
    ],
  })!;
  const onShow = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <>
          <NoteViewSummary
            heading="Revisions"
            data={view.data}
            onShow={onShow}
          />
          <NoteViewSummary heading="Gone" data={null} onShow={onShow} />
        </>,
      ),
    );
    const [summary, missing] = host.querySelectorAll("section");
    expect(summary.querySelector("select, input")).toBeNull();
    expect(summary.textContent).toContain("rests on 2 sentences from the note");
    expect(summary.textContent).toContain("nothing ran");
    act(() => summary.querySelector("button")!.click());
    expect(onShow).toHaveBeenCalledOnce();
    expect(missing.textContent).toContain("no matching source");
    expect(missing.querySelector("button")).toBeNull();
  } finally {
    act(() => root.unmount());
    editor.destroy();
    vi.unstubAllGlobals();
  }
});
