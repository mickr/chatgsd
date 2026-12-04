// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  createReadingLensPlugin,
  lensMarkAt,
  readingLensKey,
  setReadingLensMarks,
  type MarkClickHandler,
  type PositionedMark,
} from "./ReadingLens";

const editors: Editor[] = [];

function createEditor(content: string, onMarkClick?: MarkClickHandler) {
  const element = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element,
    extensions: [StarterKit],
    content,
  });
  editor.registerPlugin(createReadingLensPlugin({ onMarkClick }));
  editors.push(editor);
  return { editor, element };
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const parent = editor.view.dom.parentElement;
    editor.destroy();
    parent?.remove();
  }
});

describe("ReadingLens ProseMirror plugin", () => {
  it("draws inline decorations with expected backing and meaning classes", () => {
    const { editor, element } = createEditor(
      "<p>Monthly churn fell to 4.4% in May. Revenue may stabilize soon.</p>",
    );
    const fullText = editor.state.doc.textBetween(1, editor.state.doc.content.size - 1);
    const pctPos = 1 + fullText.indexOf("4.4%");
    const firstSentenceEnd = 1 + fullText.indexOf("May.") + 4;
    const secondStart = 1 + fullText.indexOf("Revenue");
    const secondEnd = 1 + fullText.length;

    const marks: PositionedMark[] = [
      {
        from: 1,
        to: firstSentenceEnd,
        mark: { kind: "meaning", block: 0, start: 0, end: firstSentenceEnd - 1, label: "claim", certainty: "solid" },
      },
      {
        from: pctPos,
        to: pctPos + 4,
        mark: { kind: "backing", block: 0, start: pctPos - 1, end: pctPos + 3, specific: "4.4%", verdict: "missing", readId: null },
      },
      {
        from: secondStart,
        to: secondEnd,
        mark: { kind: "meaning", block: 0, start: secondStart - 1, end: secondEnd - 1, label: "hedge", certainty: "dotted" },
      },
    ];

    setReadingLensMarks(editor, marks);

    expect(element.querySelector(".lens-mark.lens-missing")?.textContent).toBe("4.4%");
    expect(element.querySelector(".lens-mark.lens-claim-solid")).not.toBeNull();
    expect(element.querySelector(".lens-mark.lens-hedge-dotted")?.textContent).toBe(
      "Revenue may stabilize soon.",
    );
  });

  it("shifts marks when typing before them, leaves them alone elsewhere, and drops them when deleted", () => {
    const { editor, element } = createEditor("<p>Alpha 4.4% omega.</p><p>Second paragraph.</p>");
    const pctFrom = 1 + "Alpha ".length;
    const pctTo = pctFrom + "4.4%".length;

    setReadingLensMarks(editor, [
      {
        from: pctFrom,
        to: pctTo,
        mark: { kind: "backing", block: 0, start: 6, end: 10, specific: "4.4%", verdict: "missing", readId: null },
      },
    ]);

    // Typing before the mark shifts it cleanly.
    editor.view.dispatch(editor.state.tr.insertText("Prefix ", 1));
    const shifted = readingLensKey.getState(editor.state)!.marks[0];
    expect(shifted.from).toBe(pctFrom + 7);
    expect(shifted.to).toBe(pctTo + 7);
    expect(editor.state.doc.textBetween(shifted.from, shifted.to)).toBe("4.4%");

    // Typing right at the boundaries must not smear the mark onto new text.
    editor.view.dispatch(editor.state.tr.insertText("!", shifted.to));
    const afterEnd = readingLensKey.getState(editor.state)!.marks[0];
    expect(editor.state.doc.textBetween(afterEnd.from, afterEnd.to)).toBe("4.4%");
    expect(element.querySelector(".lens-missing")?.textContent).toBe("4.4%");

    // Typing in another paragraph leaves the mark untouched.
    const secondParaStart = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.insertText(" More.", secondParaStart));
    const afterElsewhere = readingLensKey.getState(editor.state)!.marks[0];
    expect(afterElsewhere.from).toBe(afterEnd.from);
    expect(afterElsewhere.to).toBe(afterEnd.to);

    // Deleting the mark's text collapses and drops it.
    editor.view.dispatch(editor.state.tr.delete(afterElsewhere.from, afterElsewhere.to));
    expect(readingLensKey.getState(editor.state)!.marks).toEqual([]);
    expect(element.querySelector(".lens-missing")).toBeNull();
  });

  it("ranks backing verdicts above meaning labels at overlapping positions", () => {
    const { editor } = createEditor("<p>Monthly churn fell to 4.4% in May.</p>");
    const pctFrom = 1 + "Monthly churn fell to ".length;
    const pctTo = pctFrom + 4;
    const end = editor.state.doc.content.size - 1;

    setReadingLensMarks(editor, [
      {
        from: 1,
        to: end,
        mark: { kind: "meaning", block: 0, start: 0, end: end - 1, label: "claim", certainty: "solid" },
      },
      {
        from: 1,
        to: end,
        mark: { kind: "meaning", block: 0, start: 0, end: end - 1, label: "hedge", certainty: "dotted" },
      },
      {
        from: pctFrom,
        to: pctTo,
        mark: { kind: "backing", block: 0, start: pctFrom - 1, end: pctTo - 1, specific: "4.4%", verdict: "missing", readId: null },
      },
    ]);

    expect(lensMarkAt(editor.state, pctFrom + 1)?.mark).toMatchObject({
      kind: "backing",
      verdict: "missing",
    });
    expect(lensMarkAt(editor.state, 3)?.mark).toMatchObject({
      kind: "meaning",
      label: "claim",
      certainty: "solid",
    });
  });

  it("reports clicks on marks via onMarkClick and returns false so the caret still moves", () => {
    const onMarkClick = vi.fn();
    const { editor } = createEditor("<p>Monthly churn fell to 4.4% in May.</p>", onMarkClick);
    const pctFrom = 1 + "Monthly churn fell to ".length;

    setReadingLensMarks(editor, [
      {
        from: pctFrom,
        to: pctFrom + 4,
        mark: { kind: "backing", block: 0, start: pctFrom - 1, end: pctFrom + 3, specific: "4.4%", verdict: "missing", readId: null },
      },
    ]);

    const clickEvent = new MouseEvent("mouseup", { button: 0, clientX: 120, clientY: 85 });
    let handled = false;
    editor.view.someProp("handleClick", (fn) => {
      handled = Boolean(fn(editor.view, pctFrom + 1, clickEvent));
      return handled;
    });

    expect(handled).toBe(false);
    expect(onMarkClick).toHaveBeenCalledTimes(1);
    expect(onMarkClick).toHaveBeenCalledWith(
      expect.objectContaining({
        from: pctFrom,
        to: pctFrom + 4,
        mark: expect.objectContaining({ kind: "backing", verdict: "missing", specific: "4.4%" }),
      }),
      { x: 120, y: 85 },
    );
  });

  it("draws role tints alongside meaning underlines, ranks missing > unknown > found > role > meaning, and drops edited role marks", () => {
    const first = "First paragraph sets context for readers.";
    const second = "Main thesis carries the whole note forward.";
    const { editor, element } = createEditor(`<p>${first}</p><p>${second}</p>`);
    const secondFrom = 1 + first.length + 2;
    const secondTo = secondFrom + second.length;

    setReadingLensMarks(editor, [
      {
        from: secondFrom,
        to: secondTo,
        mark: { kind: "meaning", block: 1, start: 0, end: second.length, label: "claim", certainty: "solid" },
      },
      {
        from: secondFrom,
        to: secondTo,
        mark: { kind: "role", block: 1, start: 0, end: second.length, role: "main", certainty: "solid" },
      },
      {
        from: secondFrom,
        to: secondFrom + 4,
        mark: { kind: "backing", block: 1, start: 0, end: 4, specific: "Main", verdict: "found", readId: "r1" },
      },
    ]);

    expect(element.querySelector(".lens-mark.lens-role-main-solid")).not.toBeNull();
    expect(element.querySelector(".lens-mark.lens-claim-solid")).not.toBeNull();
    // Found outranks role, role outranks meaning.
    expect(lensMarkAt(editor.state, secondFrom + 1)?.mark).toMatchObject({ kind: "backing", verdict: "found" });
    expect(lensMarkAt(editor.state, secondFrom + 10)?.mark).toMatchObject({ kind: "role", role: "main" });

    // Editing another paragraph keeps the role mark mapped in place.
    editor.view.dispatch(editor.state.tr.insertText("Added ", 1));
    const shiftedRole = readingLensKey
      .getState(editor.state)!
      .marks.find((entry) => entry.mark.kind === "role");
    expect(shiftedRole).toBeDefined();
    expect(editor.state.doc.textBetween(shiftedRole!.from, shiftedRole!.to)).toBe(second);

    // Editing inside the role sentence drops the role mark and its decoration immediately.
    editor.view.dispatch(editor.state.tr.insertText("really ", shiftedRole!.from + 12));
    expect(
      readingLensKey.getState(editor.state)!.marks.some((entry) => entry.mark.kind === "role"),
    ).toBe(false);
    expect(element.querySelector(".lens-role-main-solid")).toBeNull();
  });
});
