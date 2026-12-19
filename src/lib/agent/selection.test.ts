// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import {
  AgentChanges,
  ScratchDocument,
  activeFocusRange,
  attachRange,
  attachedRange,
  detachSelection,
} from "../../components/editor/AgentChanges";
import { captureRunBinding, executeDocumentTool, releaseRunBinding } from "./documentTools";
import { clipPreview, summarizeRange } from "./selection";

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function openNote(markdown: string): Editor {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
  });
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  editors.push(editor);
  return editor;
}

/** Document positions of the first occurrence of `text`, within one text node. */
function find(editor: Editor, text: string) {
  let found: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    const index = node.isText ? node.text!.indexOf(text) : -1;
    if (!found && index >= 0)
      found = { from: pos + index, to: pos + index + text.length };
  });
  if (!found) throw new Error(`${text} isn't in the note`);
  return found as { from: number; to: number };
}

const NOTE = "# Trip\n\n## Packing\n\nBring a rain jacket and a power bank.\n\n- Passport\n- Charger\n";

describe("summarizeRange", () => {
  it("keeps marked words in the same paragraph as the rest of the claim", () => {
    const editor = openNote("Buyers **will** pay.");
    const { from } = find(editor, "Buyers");
    const { to } = find(editor, "pay.");
    expect(summarizeRange(editor, from, to)?.markdown).toBe("Buyers **will** pay.");
  });

  it("previews the selection as markdown with its section and word count", () => {
    const editor = openNote(NOTE);
    const { from } = find(editor, "rain jacket");
    const { to } = find(editor, "Charger");
    const summary = summarizeRange(editor, from, to)!;
    expect(summary.section).toBe("Packing");
    expect(summary.words).toBe(8);
    expect(summary.markdown).toContain("rain jacket and a power bank.");
    expect(summary.markdown).toContain("- Passport");
    expect(summary.clipped).toBe(false);
  });

  it("places a selection that starts with a heading under that heading's parent", () => {
    const editor = openNote(
      "# Guide\n\n## Entry 3\n\nThree.\n\n## Entry 4\n\nFour.\n\n### Detail\n\nMore.\n",
    );
    const range = (start: string, end: string) =>
      summarizeRange(editor, find(editor, start).from, find(editor, end).to)!;
    expect(range("Entry 4", "Four.").section).toBe("Guide");
    expect(range("Four.", "Four.").section).toBe("Entry 4");
    expect(range("Detail", "More.").section).toBe("Entry 4");
    expect(range("More.", "More.").section).toBe("Detail");
  });
});

describe("clipPreview", () => {
  it("cuts long text at a word boundary and marks it", () => {
    const { markdown, clipped } = clipPreview("word ".repeat(200), 50);
    expect(clipped).toBe(true);
    expect(markdown).toMatch(/word…$/);
    expect(markdown.length).toBeLessThanOrEqual(51);
  });
});

describe("attached selection", () => {
  const highlight = (editor: Editor) =>
    Array.from(editor.view.dom.querySelectorAll(".agent-selection"), (node) => node.textContent).join("") || null;

  // Unique letters let us identify survivors independently of ProseMirror's position maps.
  const draft = "abcd";
  function* edits() {
    yield { start: 0, end: 0, insert: "" };
    for (let start = 0; start <= draft.length; start++) {
      for (let end = start; end <= draft.length; end++) {
        yield { start, end, insert: "X" };
        if (start < end) yield { start, end, insert: "" };
      }
    }
  }

  it.each(["keep", "cursor", "Escape", "clear"])(
    "checks the passage sent after every single edit with action %s",
    (action) => {
      const editor = openNote(draft);
      editor.storage.scratchDocument.noteId = "note";
      let cases = 0;
      for (let left = 0; left < draft.length; left++) {
        for (let right = left + 1; right <= draft.length; right++) {
          const selected = draft.slice(left, right);
          for (const { start, end, insert } of edits()) {
            const trace = `select "${selected}", replace [${start},${end}) with "${insert}", ${action}`;
            editor.commands.setContent(`<p>${draft}</p>`);
            editor.commands.setTextSelection({ from: left + 1, to: right + 1 });
            const { tr, schema } = editor.state;
            if (insert) tr.replaceWith(start + 1, end + 1, schema.text(insert));
            else if (start !== end) tr.delete(start + 1, end + 1);
            editor.view.dispatch(tr);

            const text = draft.slice(0, start) + insert + draft.slice(end);
            // A replacement belongs to the passage if all replaced letters did.
            // A pure insertion belongs only between two selected letters.
            const inside = start === end
              ? left < start && start < right
              : selected.includes(draft.slice(start, end));
            const passage = [...text].filter(char => char === "X" ? inside : selected.includes(char)).join("");
            const from = text.indexOf(passage) + 1;
            const range = passage ? { from, to: from + passage.length } : null;
            expect(attachedRange(editor), trace).toEqual(range);

            if (action === "cursor") editor.commands.setTextSelection(1);
            if (action === "clear") detachSelection(editor);
            if (action === "Escape")
              editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            editor.view.dom.dispatchEvent(new FocusEvent("blur"));
            const expected = action === "keep" && passage ? passage : null;
            expect(attachedRange(editor), trace).toEqual(action === "keep" ? range : null);
            expect(highlight(editor), trace).toBe(expected);
            const binding = captureRunBinding(editor, "run")!;
            expect(binding.selectionMarkdown?.trim() ?? null, trace).toBe(expected);
            expect(attachedRange(editor), trace).toBeNull();
            expect(!!binding.focusRangeId, trace).toBe(!!expected);
            releaseRunBinding(editor, binding);
            expect(attachedRange(editor), trace).toBeNull();
            cases++;
          }
        }
      }
      expect(cases).toBe(260);
    },
  );

  it("doesn't consume a backwards selection during background observation", () => {
    const editor = openNote(NOTE);
    editor.storage.scratchDocument.noteId = "trip";
    const range = find(editor, "rain jacket");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, range.to, range.from)));
    const observation = captureRunBinding(editor, "observe", false)!;
    expect(observation.selectionMarkdown).toBeNull();
    releaseRunBinding(editor, observation);
    expect(editor.state.selection.anchor).toBe(range.to);
    expect(attachedRange(editor)).toEqual(range);
    expect(captureRunBinding(editor, "writer")!.selectionMarkdown?.trim()).toBe("rain jacket");
  });

  it("keeps a new selection when the previous run finishes after dismissal", () => {
    const editor = openNote(NOTE);
    editor.storage.scratchDocument.noteId = "trip";
    editor.commands.setTextSelection(find(editor, "rain jacket"));
    const first = captureRunBinding(editor, "first")!;
    detachSelection(editor);
    expect(activeFocusRange(editor)?.cardDismissed).toBe(true);
    editor.commands.setTextSelection(find(editor, "Charger"));
    expect(activeFocusRange(editor)?.id).toBe(first.focusRangeId);
    releaseRunBinding(editor, first);
    expect(activeFocusRange(editor)).toBeNull();
    expect(captureRunBinding(editor, "next")!.selectionMarkdown?.trim()).toBe("Charger");
  });

  it("clears a pinned passage at a stationary cursor even on repeated dismissal", () => {
    const editor = openNote(NOTE);
    editor.storage.scratchDocument.noteId = "trip";
    const cursor = find(editor, "Charger").to;
    editor.commands.setTextSelection(cursor);
    attachRange(editor, find(editor, "rain jacket"));
    expect(highlight(editor)).toBe("rain jacket");
    detachSelection(editor);
    detachSelection(editor);
    expect(editor.state.selection.from).toBe(cursor);
    expect(captureRunBinding(editor, "run")!.selectionMarkdown).toBeNull();
  });

  it("stays attached when focus moves to the sidebar and maps through edits", () => {
    const editor = openNote(NOTE);
    const { from, to } = find(editor, "rain jacket");
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    editor.commands.setTextSelection({ from, to });
    // The browser paints a live selection in a focused editor.
    expect(highlight(editor)).toBeNull();

    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(highlight(editor)).toBe("rain jacket");

    editor.view.dispatch(editor.state.tr.insertText("My ", 1));
    expect(attachedRange(editor)).toEqual({ from: from + 3, to: to + 3 });
    expect(highlight(editor)).toBe("rain jacket");
  });

  it("clears the attachment when the user places the cursor elsewhere", () => {
    const editor = openNote(NOTE);
    Object.assign(editor.storage.scratchDocument, { noteId: "trip", title: "Trip", session: 1 });
    editor.commands.setTextSelection(find(editor, "rain jacket"));
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    editor.commands.setTextSelection(find(editor, "Charger").to);
    expect(attachedRange(editor)).toBeNull();
    expect(highlight(editor)).toBeNull();
    expect(captureRunBinding(editor, "run")!.selectionMarkdown).toBeNull();
  });

  it("dismisses a selection with Escape without reattaching on later transactions", () => {
    const editor = openNote(NOTE);
    editor.commands.setTextSelection(find(editor, "rain jacket"));
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(editor.state.selection.empty).toBe(true);
    expect(attachedRange(editor)).toBeNull();
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    editor.view.dispatch(editor.state.tr.insertText("My ", 1));
    expect(attachedRange(editor)).toBeNull();
    expect(highlight(editor)).toBeNull();
  });

  it("keeps editor focus when Escape dismisses an attachment before reaching app shortcuts", () => {
    const editor = openNote(NOTE);
    const container = editor.view.dom.parentElement!;
    document.body.append(container);
    const leaveEditor = (event: KeyboardEvent) => {
      if (event.key === "Escape") editor.view.dom.blur();
    };
    window.addEventListener("keydown", leaveEditor);
    try {
      editor.view.focus();
      editor.commands.setTextSelection(find(editor, "rain jacket"));
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(attachedRange(editor)).toBeNull();
      expect(document.activeElement).toBe(editor.view.dom);

      // With nothing attached, Escape still reaches the app's navigation shortcut.
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.activeElement).not.toBe(editor.view.dom);
    } finally {
      window.removeEventListener("keydown", leaveEditor);
      container.remove();
    }
  });

  it("clears both the live selection and highlight when the card is dismissed", () => {
    const editor = openNote(NOTE);
    editor.commands.setTextSelection(find(editor, "rain jacket"));
    detachSelection(editor);
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(attachedRange(editor)).toBeNull();
    expect(highlight(editor)).toBeNull();
  });

  it("lets go when its text is deleted", () => {
    const editor = openNote(NOTE);
    const range = find(editor, "rain jacket");
    editor.commands.setTextSelection(range);
    editor.commands.deleteRange(range);
    expect(attachedRange(editor)).toBeNull();
  });

  it("sends the attachment after focus moves to the composer", () => {
    const editor = openNote(NOTE);
    Object.assign(editor.storage.scratchDocument, { noteId: "trip", title: "Trip", session: 1 });
    editor.commands.setTextSelection(find(editor, "rain jacket"));
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    const binding = captureRunBinding(editor, "run")!;
    expect(binding.selectionMarkdown?.trim()).toBe("rain jacket");
    expect(attachedRange(editor)).toBeNull();
  });

  it.each(["click", "Escape", "outside click", "outside Escape", "cursor", "typing"])(
    "dismisses agent highlights after an edit with %s without losing the run target",
    async (action) => {
      const editor = openNote(NOTE);
      Object.assign(editor.storage.scratchDocument, { noteId: "trip", title: "Trip", session: 1 });
      editor.commands.setTextSelection(find(editor, "rain jacket"));
      const binding = captureRunBinding(editor, "run")!;
      const result = await executeDocumentTool(editor, binding, "replace_selection", { new_text: "warm coat" });
      expect(result.ok, result.output).toBe(true);
      expect(highlight(editor)).toBe("warm coat");
      expect(editor.view.dom.querySelector(".agent-working-range")).not.toBeNull();

      if (action === "click") {
        // Exercise the handlers without jsdom's missing coordinate hit testing.
        const event = new MouseEvent("mousedown", { button: 0 });
        editor.view.someProp("handleDOMEvents", (handlers) =>
          handlers.mousedown?.(editor.view, event));
      } else if (action.startsWith("outside")) {
        const composer = document.body.appendChild(document.createElement("textarea"));
        composer.focus();
        const event = action === "outside click"
          ? new MouseEvent("click", { button: 0, bubbles: true, cancelable: true })
          : new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        expect(composer.dispatchEvent(event)).toBe(true);
        expect(document.activeElement).toBe(composer);
        composer.remove();
      } else if (action === "Escape")
        editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      else if (action === "cursor")
        editor.commands.setTextSelection(find(editor, "Charger").to);
      else
        editor.view.dispatch(editor.state.tr.insertText("My ", 1));

      expect(highlight(editor)).toBeNull();
      expect(editor.view.dom.querySelector(".agent-working-range")).toBeNull();
      expect(editor.view.dom.querySelector(".agent-presence-caret")).not.toBeNull();
      expect(attachedRange(editor)).toBeNull();
      const target = activeFocusRange(editor)!;
      expect(editor.state.doc.textBetween(target.from, target.to)).toBe("warm coat");
      const followup = await executeDocumentTool(editor, binding, "replace_selection", { new_text: "winter coat" });
      expect(followup.ok, followup.output).toBe(true);
      expect(editor.state.doc.textContent).toContain("winter coat");
      expect(highlight(editor)).toBeNull();
      expect(editor.view.dom.querySelector(".agent-working-range")).toBeNull();
    },
  );

  it.each([true, false])("clears the working highlight at turn completion with a selected passage = %s", async (selected) => {
    const editor = openNote(NOTE);
    Object.assign(editor.storage.scratchDocument, { noteId: "trip", title: "Trip", session: 1 });
    if (selected) editor.commands.setTextSelection(find(editor, "rain jacket"));
    const binding = captureRunBinding(editor, "run")!;
    const result = await executeDocumentTool(editor, binding, "edit_document", { edits: [{ old_text: "rain jacket", new_text: "warm coat" }] });
    expect(result.ok, result.output).toBe(true);
    expect(editor.view.dom.querySelector(".agent-working-range")).not.toBeNull();
    const selection = editor.state.selection.toJSON();
    releaseRunBinding(editor, binding, true);
    expect(editor.state.selection.toJSON()).toEqual(selection);
    expect(highlight(editor)).toBeNull();
    expect(editor.view.dom.querySelector(".agent-working-range")).toBeNull();
    expect(editor.view.dom.querySelector(".agent-presence-caret")).not.toBeNull();
  });
});
