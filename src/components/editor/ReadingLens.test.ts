// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { blocksInDoc, posFor, type DocLensBlock } from "../../lib/agent/lens/docBlocks";
import { loadLineLabels, loadLineVerdicts, resetLineLabels, resetLineVerdicts } from "../../lib/agent/lens/feedback";
import type { LensModelRole } from "../../lib/agent/lens/types";
import {
  createReadingLensPlugin,
  drawnRoles,
  lensMarkAt,
  lensMarksAt,
  readingLensKey,
  readingLensRoleMarks,
  setReadingLensMarks,
  standingLensRoles,
  type MarkClickHandler,
  type PositionedMark,
  type ReadingLensPluginOptions,
} from "./ReadingLens";

// The writer's saved verdicts and labels, read by `loadLineVerdicts` and `loadLineLabels`.
const savedVerdicts = vi.hoisted(() => ({ current: {} as Record<string, boolean> }));
const savedLabels = vi.hoisted(() => ({
  current: {} as Record<string, { role: string | null; risk: boolean | "risk" | "not_risk" | null; meaning: string | null }>,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string) =>
    command === "lens_feedback_verdicts" ? savedVerdicts.current : command === "lens_feedback_labels" ? savedLabels.current : undefined,
}));

const editors: Editor[] = [];

function createEditor(content: string, handlers?: MarkClickHandler | ReadingLensPluginOptions) {
  const element = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element,
    extensions: [StarterKit],
    content,
  });
  const options = typeof handlers === "function" ? { onMarkClick: handlers } : (handlers ?? {});
  editor.registerPlugin(createReadingLensPlugin(options));
  editors.push(editor);
  return { editor, element };
}

beforeEach(() => {
  savedVerdicts.current = {};
  savedLabels.current = {};
  resetLineVerdicts();
  resetLineLabels();
});

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const parent = editor.view.dom.parentElement;
    editor.destroy();
    parent?.remove();
  }
});

/** The lens's role mark over sentence `sentence` of block `block`, positioned in `blocks`' doc. */
function lensRole(
  blocks: readonly DocLensBlock[],
  block: number,
  sentence: number,
  role: LensModelRole,
  certainty: "solid" | "dotted" = "solid",
): PositionedMark {
  const { start, end } = blocks[block].sentences[sentence];
  return {
    from: posFor(blocks[block], start),
    to: posFor(blocks[block], end),
    mark: { kind: "role", block, start, end, role, certainty },
  };
}

const textOf = (editor: Editor, entries: readonly PositionedMark[]) =>
  entries.map((entry) => [
    editor.state.doc.textBetween(entry.from, entry.to),
    entry.mark.kind === "role" ? entry.mark.role : entry.mark.kind,
    entry.mark.kind === "role" ? entry.mark.certainty : null,
  ]);

it("draws main and risk together, preserves risk across an importance verdict, and removes both after their sentence changes", async () => {
  const text = "The service loses acknowledged writes during failover.";
  const { editor, element } = createEditor(`<p>${text}</p>`);
  const blocks = blocksInDoc(editor.state.doc);
  const main = lensRole(blocks, 0, 0, "main");
  const risk: PositionedMark = {
    from: main.from, to: main.to,
    mark: { kind: "risk", block: 0, start: 0, end: text.length, certainty: "dotted" },
  };
  const first = drawnRoles(blocks, [main, risk]);
  setReadingLensMarks(editor, first.drawn);
  expect(element.querySelector(".lens-role-main-solid.lens-risk-dotted")?.textContent).toBe(text);
  savedVerdicts.current = { [text]: false };
  await loadLineVerdicts();
  const rated = drawnRoles(blocks, [main, risk]);
  expect(rated.drawn).toEqual([risk]);
  expect(rated.turnedOff).toEqual([main]);
  setReadingLensMarks(editor, rated.drawn, rated.turnedOff);
  editor.commands.insertContentAt(main.from + 4, "never ");
  expect(readingLensRoleMarks(editor.state)).toEqual([]);
  expect(standingLensRoles(editor.state)).toEqual([]);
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

  it("hands ⌥-clicks anywhere to onAltClick instead of the mark under them, and leaves plain clicks alone", () => {
    const onMarkClick = vi.fn();
    const onAltClick = vi.fn();
    const { editor } = createEditor("<p>Monthly churn fell to 4.4% in May.</p><p>Nothing marked here.</p>", {
      onMarkClick,
      onAltClick,
    });
    const pctFrom = 1 + "Monthly churn fell to ".length;
    setReadingLensMarks(editor, [
      {
        from: pctFrom,
        to: pctFrom + 4,
        mark: { kind: "backing", block: 0, start: pctFrom - 1, end: pctFrom + 3, specific: "4.4%", verdict: "missing", readId: null },
      },
    ]);
    const click = (pos: number, altKey: boolean) => {
      let handled = false;
      editor.view.someProp("handleClick", (fn) => {
        handled = Boolean(fn(editor.view, pos, new MouseEvent("mouseup", { button: 0, altKey, clientX: 30, clientY: 40 })));
        return handled;
      });
      return handled;
    };
    const unmarkedPos = editor.state.doc.content.size - 4;

    expect(click(pctFrom + 1, true)).toBe(false);
    expect(click(unmarkedPos, true)).toBe(false);
    expect(onAltClick.mock.calls).toEqual([
      [pctFrom + 1, { x: 30, y: 40 }],
      [unmarkedPos, { x: 30, y: 40 }],
    ]);
    expect(onMarkClick).not.toHaveBeenCalled();

    click(pctFrom + 1, false);
    click(unmarkedPos, false);
    expect(onMarkClick).toHaveBeenCalledOnce();
    expect(onAltClick).toHaveBeenCalledTimes(2);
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

describe("role marks the writer turned off", () => {
  const first = "First paragraph sets context for readers.";
  const second = "Main thesis carries the whole note forward.";
  const third = "Closing paragraph wraps things up today.";

  it("are carried through edits like drawn role marks but never drawn, hit, or listed as drawn", () => {
    const { editor, element } = createEditor(`<p>${first}</p><p>${second}</p><p>${third}</p>`);
    const blocks = blocksInDoc(editor.state.doc);
    const main = lensRole(blocks, 1, 0, "main");
    const keyFact = lensRole(blocks, 2, 0, "key_fact", "dotted");

    setReadingLensMarks(editor, [keyFact], [main]);

    expect(element.querySelector(".lens-role-main-solid")).toBeNull();
    expect(element.querySelector(".lens-role-key_fact-dotted")?.textContent).toBe(third);
    expect(lensMarksAt(editor.state, main.from + 3)).toEqual([]);
    expect(lensMarkAt(editor.state, main.from + 3)).toBeNull();
    expect(textOf(editor, readingLensRoleMarks(editor.state))).toEqual([[third, "key_fact", "dotted"]]);
    expect(textOf(editor, standingLensRoles(editor.state))).toEqual([
      [third, "key_fact", "dotted"],
      [second, "main", "solid"],
    ]);

    // An edit elsewhere maps it along.
    editor.view.dispatch(editor.state.tr.insertText("Added ", 1));
    expect(textOf(editor, standingLensRoles(editor.state))).toContainEqual([second, "main", "solid"]);
    expect(element.querySelector(".lens-role-main-solid")).toBeNull();

    // An edit inside its sentence drops it.
    const shifted = readingLensKey.getState(editor.state)!.turnedOff[0];
    editor.view.dispatch(editor.state.tr.insertText("really ", shifted.from + 12));
    expect(readingLensKey.getState(editor.state)!.turnedOff).toEqual([]);
    expect(textOf(editor, standingLensRoles(editor.state))).toEqual([[third, "key_fact", "dotted"]]);
  });

  it("are replaced with the drawn marks, and cleared when none are given", () => {
    const { editor } = createEditor(`<p>${first}</p><p>${second}</p>`);
    const blocks = blocksInDoc(editor.state.doc);

    setReadingLensMarks(editor, [], [lensRole(blocks, 1, 0, "main")]);
    setReadingLensMarks(editor, [lensRole(blocks, 0, 0, "cornerstone")]);

    expect(readingLensKey.getState(editor.state)!.turnedOff).toEqual([]);
    expect(textOf(editor, standingLensRoles(editor.state))).toEqual([[first, "cornerstone", "solid"]]);
  });

  it("leave the writer's picks out of what the lens gave", () => {
    const { editor } = createEditor(`<p>${first}</p><p>${second}</p>`);
    const blocks = blocksInDoc(editor.state.doc);
    const { start, end } = blocks[0].sentences[0];
    const pick: PositionedMark = {
      from: posFor(blocks[0], start),
      to: posFor(blocks[0], end),
      mark: { kind: "role", block: 0, start, end, role: "picked", certainty: "solid" },
    };

    setReadingLensMarks(editor, [pick, lensRole(blocks, 1, 0, "main")]);

    expect(textOf(editor, readingLensRoleMarks(editor.state))).toEqual([
      [first, "picked", "solid"],
      [second, "main", "solid"],
    ]);
    expect(textOf(editor, standingLensRoles(editor.state))).toEqual([[second, "main", "solid"]]);
  });
});

describe("drawnRoles", () => {
  const sentences = [
    "Alpha line comes first.",
    "Beta line comes second.",
    "Gamma line stands alone.",
    "Delta line closes the note.",
  ];

  async function noteWith(verdicts: Record<string, boolean>) {
    savedVerdicts.current = verdicts;
    await loadLineVerdicts();
    const { editor } = createEditor(`<p>${sentences[0]} ${sentences[1]}</p><p>${sentences[2]}</p><p>${sentences[3]}</p>`);
    return { editor, blocks: blocksInDoc(editor.state.doc) };
  }

  it("draws the lens's roles as given, certainty kept, when the writer has no verdict or wants the line", async () => {
    const { editor, blocks } = await noteWith({ [sentences[1]]: true });
    const lens = [lensRole(blocks, 0, 0, "main"), lensRole(blocks, 0, 1, "cornerstone", "dotted")];

    const { drawn, turnedOff } = drawnRoles(blocks, lens);

    expect(drawn).toEqual(lens);
    expect(turnedOff).toEqual([]);
    expect(textOf(editor, drawn)).toEqual([
      [sentences[0], "main", "solid"],
      [sentences[1], "cornerstone", "dotted"],
    ]);
  });

  it("turns off the lens's mark on a line the writer turned down, keeping it whole to draw again", async () => {
    const { blocks } = await noteWith({ [sentences[2]]: false });
    const keyFact = lensRole(blocks, 1, 0, "key_fact", "dotted");
    const main = lensRole(blocks, 0, 0, "main");

    const { drawn, turnedOff } = drawnRoles(blocks, [main, keyFact]);

    expect(drawn).toEqual([main]);
    expect(turnedOff).toEqual([keyFact]);
  });

  it("draws a solid pick over exactly a line the writer wants that the lens left unmarked", async () => {
    const { editor, blocks } = await noteWith({ [sentences[3]]: true, [sentences[1]]: true });

    const { drawn, turnedOff } = drawnRoles(blocks, []);

    expect(textOf(editor, drawn)).toEqual([
      [sentences[1], "picked", "solid"],
      [sentences[3], "picked", "solid"],
    ]);
    expect(drawn[1].mark).toEqual({
      kind: "role",
      block: 2,
      start: blocks[2].sentences[0].start,
      end: blocks[2].sentences[0].end,
      role: "picked",
      certainty: "solid",
    });
    expect(turnedOff).toEqual([]);
  });

  it("draws nothing on an unmarked line with no verdict or a turned-down one", async () => {
    const { blocks } = await noteWith({ [sentences[0]]: false });

    expect(drawnRoles(blocks, [])).toEqual({ drawn: [], turnedOff: [], labelled: [] });
  });

  it("keeps drawing a lens mark that covers no whole sentence, whatever the verdicts", async () => {
    const { blocks } = await noteWith({ [sentences[0]]: false });
    const whole = lensRole(blocks, 0, 0, "main");
    const partial: PositionedMark = { ...whole, to: whole.to - 1 };

    const { drawn, turnedOff } = drawnRoles(blocks, [partial]);

    expect(drawn).toEqual([partial]);
    expect(turnedOff).toEqual([]);
  });

  it("matches verdicts by exact sentence text", async () => {
    const { blocks } = await noteWith({ [sentences[0].toLowerCase()]: true, [`${sentences[2]} `]: false });
    const gamma = lensRole(blocks, 1, 0, "key_fact");

    expect(drawnRoles(blocks, [gamma])).toEqual({ drawn: [gamma], turnedOff: [], labelled: [] });
  });

  it("draws a writer's label over the lens's mark of its own family only, and gives that mark back once it is taken off", async () => {
    // On the lens's main point the writer says padding (meaning) and not a risk is wrong: it is a risk; a key fact elsewhere is theirs.
    savedLabels.current = {
      [sentences[0]]: { role: null, risk: true, meaning: "padding" },
      [sentences[2]]: { role: "key_fact", risk: false, meaning: null },
    };
    await loadLineLabels();
    const { blocks } = await noteWith({});
    const main = lensRole(blocks, 0, 0, "main");
    const gamma = lensRole(blocks, 1, 0, "cornerstone");
    const lensRisk: PositionedMark = { ...main, mark: { kind: "risk", block: 0, start: 0, end: sentences[0].length, certainty: "dotted" } };

    const { drawn, turnedOff, labelled } = drawnRoles(blocks, [main, gamma, lensRisk]);

    expect(labelled.map((entry) => entry.mark)).toEqual([
      { kind: "meaning", block: 0, start: 0, end: sentences[0].length, label: "padding", certainty: "solid", writer: true },
    ]);
    // A meaning label leaves the lens's main point standing; a role label replaces the lens's role; a risk label its risk.
    expect(drawn.map((entry) => entry.mark)).toEqual([
      { kind: "risk", block: 0, start: 0, end: sentences[0].length, certainty: "solid", writer: true },
      main.mark,
      { kind: "role", block: 1, start: 0, end: sentences[2].length, role: "key_fact", certainty: "solid", writer: true },
    ]);
    expect(turnedOff).toEqual([gamma, lensRisk]);

    resetLineLabels();
    savedLabels.current = {};
    await loadLineLabels();
    expect(drawnRoles(blocks, [main, ...turnedOff])).toEqual({ drawn: [main, gamma, lensRisk], turnedOff: [], labelled: [] });

    // A negative risk verdict turns off only the risk mark and keeps the main point drawn.
    resetLineLabels();
    savedLabels.current = { [sentences[0]]: { role: null, risk: "not_risk", meaning: null } };
    await loadLineLabels();
    expect(drawnRoles(blocks, [main, lensRisk])).toEqual({ drawn: [main], turnedOff: [lensRisk], labelled: [] });
  });
});
