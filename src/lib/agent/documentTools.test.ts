// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { Frontmatter } from "../../components/editor/Frontmatter";
import { Wikilink } from "../../components/editor/Wikilink";
import { ScratchBlockMath } from "../../components/editor/MathExtensions";
import { lowlight } from "../../components/editor/lowlight";
import {
  AgentChanges,
  ScratchDocument,
  agentChangesKey,
  setChangeMeta,
} from "../../components/editor/AgentChanges";
import {
  captureRunBinding,
  clearDocumentHistory,
  applyTrackedDocuments,
  editedDocuments,
  executeDocumentTool,
  parseDocument,
  quickReplySnapshot,
  serializeDocument,
  trimTrailingEmptyParagraph,
  releaseRunBinding,
} from "./documentTools";

const editors: Editor[] = [];

/** The markdown-relevant extensions of the app's editor (Editor.tsx), so
 * parsing here matches parsing there, custom tokenizers included. */
function openNote(markdown: string): Editor {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      ScratchDocument,
      AgentChanges,
      StarterKit.configure({ codeBlock: false }),
      CodeBlockLowlight.configure({ lowlight, defaultLanguage: null }),
      Link.configure({ openOnClick: false }),
      Image.configure({ inline: false, allowBase64: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit,
      Frontmatter,
      Markdown,
      Wikilink,
      ScratchBlockMath,
    ],
  });
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  Object.assign(editor.storage.scratchDocument, {
    noteId: "note",
    title: "Note",
    session: 1,
  });
  editors.push(editor);
  return editor;
}

function hunks(editor: Editor) {
  return agentChangesKey.getState(editor.state)?.hunks ?? [];
}

async function edit(
  editor: Editor,
  edits: Array<{ old_text: string; new_text: string }>,
) {
  const binding = captureRunBinding(editor, "run");
  if (!binding) throw new Error("No note is open");
  return executeDocumentTool(editor, binding, "edit_document", { edits });
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("captures a small unsaved draft exactly as read_document does without moving the cursor", async () => {
  const editor = openNote("The **pilot** worked.");
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, " Only in Design.");
  const binding = captureRunBinding(editor, "run")!;
  const { doc, selection } = editor.state;
  const snapshot = quickReplySnapshot(editor, binding);
  expect(snapshot).toContain("The **pilot** worked. Only in Design.");
  expect(snapshot).toBe((await executeDocumentTool(editor, binding, "read_document", {})).output);
  expect(editor.state.doc).toBe(doc);
  expect(editor.state.selection).toBe(selection);
  editor.storage.scratchDocument.session++;
  expect(quickReplySnapshot(editor, binding)).toBeUndefined();
});

it("leaves a large document for the normal read after dispatch", () => {
  const editor = openNote("A longer sentence. ".repeat(1000));
  expect(quickReplySnapshot(editor, captureRunBinding(editor, "run")!)).toBeUndefined();
});

it("checks memory anchors against the bound live note without changing prose or selection", async () => {
  const editor = openNote("The **pilot** starts today. The pilot ends Friday.");
  const binding = captureRunBinding(editor, "run")!;
  const { doc, selection } = editor.state;
  const check = (quote: string) => executeDocumentTool(editor, binding, "validate_memory_anchor", { quote });
  expect((await check("The pilot starts today.")).ok).toBe(true);
  expect((await check("The pilot")).ok).toBe(false);
  expect((await check("The pilot was canceled.")).ok).toBe(false);
  editor.storage.scratchDocument.session++;
  expect((await check("The pilot starts today.")).ok).toBe(false);
  expect(editor.state.doc.eq(doc)).toBe(true);
  expect(editor.state.selection.eq(selection)).toBe(true);
});

describe("serializeDocument", () => {
  it("preserves the managed hypothesis prefix when a writer appends a review", () => {
    const prefix = "# Hypothesis: Buyers will pay.\n\n[Source note](../Draft%20%231.md)\n\n```json\n{\n  \"claim\": \"Buyers will pay.\"\n}\n```\n";
    const markdown = prefix + "\nMy review";
    expect(trimTrailingEmptyParagraph(serializeDocument(openNote(markdown)))).toBe(markdown);
  });

  it("writes empty table cells as spaces and reloads them as empty", () => {
    const editor = openNote("| A | B |\n| --- | --- |\n| x |  |\n");
    const saved = trimTrailingEmptyParagraph(serializeDocument(editor));
    expect(saved).not.toContain("&nbsp;");
    expect(openNote(saved).getJSON()).toEqual(editor.getJSON());
  });

  it("leaves table-like lines inside fenced code untouched", () => {
    const code = "```md\n| &nbsp; | y |\n```";
    const nested = "- item\n\n  ```\n  | &nbsp; |\n  ```";
    const markdown = serializeDocument(openNote(`${code}\n\n${nested}\n`));
    expect(markdown).toContain("| &nbsp; | y |");
    expect(markdown).toContain("  | &nbsp; |");
  });

  it("keeps a table cell whose text is literally &nbsp;", () => {
    const editor = openNote("| A |\n| --- |\n| x |\n");
    editor.commands.command(({ tr, state }) => {
      let cellText = -1;
      state.doc.descendants((node, pos) => {
        if (node.isText && node.text === "x") cellText = pos;
      });
      tr.insertText("&nbsp;", cellText, cellText + 1);
      return true;
    });
    expect(serializeDocument(editor)).toContain("&nbsp;");
  });

  it("does not let an unrelated agent edit change a code example", async () => {
    const editor = openNote("Intro line.\n\n```md\n| &nbsp; | y |\n```\n");
    const result = await edit(editor, [
      { old_text: "Intro line.", new_text: "Opening line." },
    ]);
    expect(result.ok).toBe(true);
    expect(serializeDocument(editor)).toContain("```md\n| &nbsp; | y |\n```");
  });
});

describe("trimTrailingEmptyParagraph", () => {
  it("drops only the trailing empty paragraph", () => {
    expect(trimTrailingEmptyParagraph("> Quote\n\n&nbsp;")).toBe("> Quote");
    expect(trimTrailingEmptyParagraph("A\n\n&nbsp;\n\nB")).toBe(
      "A\n\n&nbsp;\n\nB",
    );
  });
});

describe("nested emphasis", () => {
  // The parser doubles the mark for `**a **b** c**`, an invalid document that
  // made every edit to such a note fail with "Invalid collection of marks".
  const boldMarks = (doc: ReturnType<typeof parseDocument>) => {
    const counts: number[] = [];
    doc.descendants((node) => {
      if (node.isText) counts.push(node.marks.filter((m) => m.type.name === "bold").length);
    });
    return counts;
  };

  it("parses doubled emphasis as single emphasis without losing text", () => {
    const editor = openNote("");
    const doc = parseDocument(editor, "**a **b** c** and __**x**__ and ****y****");
    expect(doc.textContent).toBe("a b c and x and y");
    expect(Math.max(...boldMarks(doc))).toBe(1);
  });

  // openNote loads without normalizeMarks, like notes opened before it
  // existed, so these live notes already hold the doubled marks.
  it("edits far from a doubled mark already in the live note", async () => {
    const editor = openNote(
      "Intro **a **b** c** end.\n\n| **k **v** w** | z |\n| --- | --- |\n| r | s |\n\nMiddle.\n\nMore.\n\nSecond paragraph.",
    );
    const far = await edit(editor, [{ old_text: "Second paragraph.", new_text: "Second line." }]);
    expect(far).toMatchObject({ ok: true });
    const near = await edit(editor, [{ old_text: "end.", new_text: "finish." }]);
    expect(near).toMatchObject({ ok: true });
    const text = editor.state.doc.textContent;
    expect(text).toContain("Intro a b c finish.");
    expect(text).toContain("k v w");
    expect(text).toContain("Second line.");
  });

  it("applies an agent's own edit that nests emphasis", async () => {
    const editor = openNote("Plain intro.\n\nPlain end.");
    const result = await edit(editor, [
      { old_text: "Plain intro.", new_text: "**Rollout **must** stay staged.**" },
    ]);
    expect(result).toMatchObject({ ok: true });
    expect(editor.state.doc.textContent).toBe("Rollout must stay staged.Plain end.");
    expect(() => editor.state.doc.check()).not.toThrow();
  });
});

describe("edit_document", () => {
  it("keeps table-cell changes in one gutter marker outside the scrolling table", async () => {
    const editor = openNote("| Day | Plan |\n| --- | --- |\n| Friday | Walk |");
    await edit(editor, [
      { old_text: "Friday", new_text: "Saturday" },
      { old_text: "Walk", new_text: "Picnic" },
    ]);
    const markers = editor.view.dom.querySelectorAll(".agent-line-marker");
    expect(markers).toHaveLength(1);
    expect(markers[0].parentElement).toBe(editor.view.dom);
    expect(markers[0].closest("table")).toBeNull();
    expect(agentChangesKey.getState(editor.state)!.lineChanges).toHaveLength(2);
  });

  it("maps gutter markers, combines edits in a turn, and removes stale markers after user edits", async () => {
    const editor = openNote("# Plan\n\nLeave Friday at 9.");
    await edit(editor, [{ old_text: "Friday", new_text: "Saturday" }]);
    await edit(editor, [{ old_text: "9", new_text: "10" }]);
    const state = () => agentChangesKey.getState(editor.state)!.lineChanges;
    expect(state()).toHaveLength(1);
    expect(state()[0]).toMatchObject({ before: "Leave Friday at 9.", after: "Leave Saturday at 10." });
    const beforePosition = state()[0].from;
    editor.commands.insertContentAt(1, "Our ");
    expect(state()[0].from).toBe(beforePosition + 4);
    editor.commands.insertContentAt(state()[0].from, "Now ");
    expect(state()).toHaveLength(0);
    expect(editor.view.dom.querySelector(".agent-line-marker")).toBeNull();
  });

  it("records only the applied operation, excluding earlier user edits and later undo", async () => {
    const editor = openNote("Leave Friday.\n\nMy own paragraph.");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " Added by me.");
    const result = await edit(editor, [{ old_text: "Friday", new_text: "Saturday" }]);
    expect(result.change).toEqual({
      noteTitle: "Note",
      hunks: [{ before: ["Leave Friday."], after: ["Leave Saturday."], line: 1 }],
    });
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe("Leave Friday.\n\nMy own paragraph. Added by me.");
    expect(result.change?.hunks[0].after).toEqual(["Leave Saturday."]);
  });

  it("records selection replacements from the live selection, including deletions", async () => {
    const editor = openNote("Leave Friday.");
    editor.commands.setTextSelection({ from: 7, to: 13 });
    const binding = captureRunBinding(editor, "selection-run")!;
    const result = await executeDocumentTool(editor, binding, "replace_selection", { new_text: "" });
    expect(result.ok).toBe(true);
    expect(result.change?.hunks).toEqual([
      { before: ["Leave Friday."], after: ["Leave ."], line: 1 },
    ]);
  });

  it("keeps review controls for external changes only", () => {
    const editor = openNote("First paragraph.\n\nLast paragraph.\n");
    applyTrackedDocuments(editor, [parseDocument(editor, "First paragraph.\n\nInserted paragraph.\n\nLast paragraph.")], "external", null);
    const controls = editor.view.dom.querySelector(".agent-change-controls");
    expect(controls?.closest("p")?.textContent).toContain("Inserted paragraph.");
  });

  it("tracks an external replacement as the whole word", () => {
    const editor = openNote("Leave **Friday** at 9am.\n");
    applyTrackedDocuments(editor, [parseDocument(editor, "Leave **Saturday** at 9am.\n")], "external", null);
    const [hunk] = hunks(editor);
    const { doc } = editor.state;
    expect(doc.textBetween(hunk.from, hunk.to)).toBe("Saturday");
    const old = hunk.oldSlice.content;
    expect(old.textBetween(0, old.size)).toBe("Friday");
  });

  it("applies a structural edit without highlights and supports normal undo", async () => {
    const editor = openNote("# Title\n\nBody.\n");
    const original = serializeDocument(editor);
    const result = await edit(editor, [
      { old_text: "# Title", new_text: "## Title" },
    ]);
    expect(result.ok).toBe(true);
    expect(serializeDocument(editor).startsWith("## Title")).toBe(true);
    expect(editor.view.dom.querySelector(".agent-change-controls, .agent-change-insert, .agent-change-delete, .agent-change-block, .agent-presence")).toBeNull();
    expect(editor.view.dom.querySelector(".agent-presence-caret")).not.toBeNull();
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe(original);
  });

  it("applies a structural edit second in a batch together with the first", async () => {
    const editor = openNote("# Title\n\nMore text.\n");
    const result = await edit(editor, [
      { old_text: "More text.", new_text: "More words." },
      { old_text: "# Title", new_text: "## Title" },
    ]);
    expect(result.ok).toBe(true);
    expect(hunks(editor)).toHaveLength(0);
    expect(serializeDocument(editor)).toBe("## Title\n\nMore words.");
  });

  it("applies nothing when any edit in the batch fails", async () => {
    const editor = openNote("Pack bags.\n\nDrive. Drive.\n");
    const before = editor.getJSON();
    const ambiguous = await edit(editor, [
      { old_text: "Pack", new_text: "Pack the" },
      { old_text: "Drive", new_text: "Fly" },
    ]);
    expect(ambiguous).toEqual({
      ok: false,
      output: "Edit 2 matches 2 places: include more surrounding text.",
    });
    expect(editor.getJSON()).toEqual(before);
    expect(hunks(editor)).toHaveLength(0);
  });
});

describe("editedDocuments", () => {
  const NOTE = [
    "# Trip notes",
    "",
    "Intro paragraph with **bold** text.",
    "",
    "- tight one",
    "- tight two",
    "",
    "1. first",
    "2. second",
    "",
    "```js",
    "const a = 1;",
    "",
    "const b = 2;",
    "```",
    "",
    "> A quote",
    "> over lines",
    "",
    "| Day | Plan |",
    "| --- | --- |",
    "| Mon | Hike |",
    "",
    "---",
    "",
    "## Packing",
    "",
    "- loose one",
    "",
    "- loose two",
    "",
    "Closing paragraph.",
  ].join("\n");

  const EDITS: Array<[string, string]> = [
    ["bold", "strong"],
    ["Intro paragraph with **bold** text.", "Intro paragraph.\n\n- now a list item"],
    ["- tight two", "- tight two\n- tight three"],
    ["- tight two\n", ""],
    ["const a = 1;\n", "const a = 1;\n\n\nconst z = 0;\n"],
    ["> over lines", "> over lines\n\nNot a quote"],
    ["| Mon | Hike |", "| Mon | Hike |\n| Tue | Swim |"],
    ["---\n\n## Packing", "## Packing"],
    ["## Packing", "Packing\n======="],
    ["Closing paragraph.", "Closing paragraph.\n\n- appended item"],
    ["# Trip notes\n\nIntro", "# Trip notes\nIntro"],
    ["2. second\n\n```js", "2. second\n3. third\n\n```js"],
  ];

  it("matches a full parse for every kind of block edit", () => {
    const editor = openNote(NOTE);
    const markdown = serializeDocument(editor);
    for (const [oldText, newText] of EDITS) {
      const [local] = editedDocuments(editor, markdown, [
        { old_text: oldText, new_text: newText },
      ]);
      const full = parseDocument(editor, markdown.replace(oldText, () => newText));
      expect(local.toJSON(), `${oldText} → ${newText}`).toEqual(full.toJSON());
    }
  });

  it("matches a full parse across a sequential batch", () => {
    const editor = openNote(NOTE);
    const markdown = serializeDocument(editor);
    const batch = [
      { old_text: "Intro paragraph", new_text: "Opening paragraph" },
      { old_text: "- tight two", new_text: "- tight two\n- tight three" },
      { old_text: "- tight three", new_text: "- tight 3" },
      { old_text: "Closing paragraph.", new_text: "Closing.\n\nPostscript." },
      { old_text: "Postscript.", new_text: "P.S." },
    ];
    let expected = markdown;
    const documents = editedDocuments(editor, markdown, batch);
    batch.forEach((edit, index) => {
      expected = expected.replace(edit.old_text, () => edit.new_text);
      expect(documents[index].toJSON()).toEqual(
        parseDocument(editor, expected).toJSON(),
      );
    });
  });

  // A construct left open (a fence, an HTML comment) runs past any local
  // window, so these edits must give exactly what a full parse gives.
  const PARAGRAPHS = "Alpha\n\nBravo\n\nCharlie\n\nDelta\n\nEcho\n\nFoxtrot\n";
  const sequential = (note: string, batch: Array<[string, string]>) => {
    const editor = openNote(note);
    const markdown = serializeDocument(editor);
    const edits = batch.map(([old_text, new_text]) => ({ old_text, new_text }));
    const documents = editedDocuments(editor, markdown, edits);
    let expected = markdown;
    edits.forEach((edit, index) => {
      // A replacer function keeps `$$` in new_text literal.
      expected = expected.replace(edit.old_text, () => edit.new_text);
      expect(documents[index].toJSON(), `after edit ${index + 1}`).toEqual(
        parseDocument(editor, expected).toJSON(),
      );
    });
  };

  it("opens a fence that runs to the end of the note, then closes it later", () => {
    sequential(PARAGRAPHS, [
      ["Bravo", "```text\nBravo"],
      ["Echo", "Echo\n```"],
    ]);
  });

  it("closes an existing code block early", () => {
    sequential("Intro\n\n```\nline one\n\nline two\n```\n\nAfter\n\nEnd\n", [
      ["line one", "line one\n```"],
    ]);
  });

  it("opens an HTML comment that swallows later blocks", () => {
    sequential(PARAGRAPHS, [["Bravo", "<!-- Bravo"]]);
  });

  it("adds a link reference that later blocks use", () => {
    sequential("See [docs].\n\nMiddle\n\nMore\n\nEnd\n", [["End", "End\n\n[docs]: https://example.com"]]);
  });

  it("notices a link reference completed by a partial replacement", () => {
    sequential("See [docs].\n\nMiddle\n\nMore\n\n[docs] PENDING\n", [
      ["] PENDING", "]: https://example.com"],
    ]);
  });

  // Block math pairs `$$` with the next `$$` anywhere below, unless a single
  // `$` sits between them, so the closer can be far outside any window.
  it("pairs a new block math opener with a distant closer", () => {
    sequential("Alpha\n\nBravo\n\nCharlie\n\nDelta\n\n$$\n\nFoxtrot\n", [
      ["Bravo", "$$\nBravo"],
    ]);
  });

  it("re-pairs block math when a dollar sign between delimiters goes", () => {
    sequential("$$\n\nPrice $180\n\nMiddle\n\nMore\n\nLater\n\n$$\n\nEnd\n", [
      ["$180", "180"],
    ]);
  });

  it("keeps a horizontal rule mid-note from becoming frontmatter", () => {
    sequential("Intro\n\nOne\n\nTwo\n\n---\n\ntitle: x\n\n---\n\nEnd\n", [
      ["title: x", "title: y"],
    ]);
  });
});

describe("agent presence", () => {
  it("keeps the agent caret mapped but dismisses its range when the user types", async () => {
    const editor = openNote("User paragraph.\n\nTarget: original.");
    editor.commands.setTextSelection(4);
    const binding = captureRunBinding(editor, "pending:run")!;
    const result = await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "Target: original.", new_text: "Target: revised." }],
    });
    expect(result.ok).toBe(true);
    expect(editor.state.selection.from).toBe(4);
    const before = agentChangesKey.getState(editor.state)!.presence["agent"];
    expect(before).toBeDefined();
    expect(editor.state.doc.textBetween(before!.from, before!.to)).toContain("revised");
    editor.view.dispatch(editor.state.tr.insertText("abc", 1));
    const after = agentChangesKey.getState(editor.state)!.presence["agent"];
    expect(after).toEqual({ from: before!.to + 3, to: before!.to + 3 });
    releaseRunBinding(editor, binding, false);
    expect(agentChangesKey.getState(editor.state)!.presence["agent"]).toBeUndefined();
    expect(hunks(editor)).toHaveLength(0);
  });

  it("clears a deleted agent range and preserves an independent reading caret", async () => {
    const editor = openNote("User paragraph.\n\nTarget: original.");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    const binding = captureRunBinding(editor, "run")!;
    const startCaret = agentChangesKey.getState(editor.state)!.presence["agent"];
    await executeDocumentTool(editor, binding, "read_document", {});
    const readCaret = agentChangesKey.getState(editor.state)!.presence["agent"];
    expect(readCaret).toBeDefined();
    expect(readCaret).toEqual(startCaret);
    await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "original", new_text: "revised" }],
    });
    const range = agentChangesKey.getState(editor.state)!.presence["agent"];
    expect(range).toBeDefined();
    editor.view.dispatch(editor.state.tr.delete(range!.from, range!.to));
    expect(agentChangesKey.getState(editor.state)!.presence["agent"]).toBeUndefined();
    expect(serializeDocument(editor)).not.toContain("revised");
  });

  it("retains one caret across idle turns and leaves automatic-turn selections attached", async () => {
    const editor = openNote("User paragraph.\n\nTarget: original.");
    const binding = captureRunBinding(editor, "first")!;
    await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "original", new_text: "revised" }],
    });
    releaseRunBinding(editor, binding, true);
    expect(editor.view.dom.querySelectorAll(".agent-presence-caret")).toHaveLength(1);
    editor.commands.setTextSelection({ from: 1, to: 5 });
    const automatic = captureRunBinding(editor, "second", false)!;
    expect(automatic.selectionMarkdown).toBeNull();
    expect(automatic.focusRangeId).toBeNull();
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(5);
    expect(editor.view.dom.querySelectorAll(".agent-presence-caret")).toHaveLength(1);
    releaseRunBinding(editor, automatic);
    expect(editor.view.dom.querySelector(".agent-presence-caret")).toBeNull();
  });

  it("reveals text at the agent caret while saving atomically and preserving the user's selection", async () => {
    vi.useFakeTimers();
    const editor = openNote("My paragraph.\n\nOriginal.");
    const binding = captureRunBinding(editor, "run", false)!;
    editor.commands.setTextSelection({ from: 1, to: 3 });
    const selection = editor.state.selection.toJSON();
    await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "Original.", new_text: "A few newly written words." }],
    });
    const state = () => agentChangesKey.getState(editor.state)!;
    const caret = () => editor.view.posAtDOM(editor.view.dom.querySelector(".agent-presence-caret")!, 0);
    const start = caret();
    expect(serializeDocument(editor)).toBe("My paragraph.\n\nA few newly written words.");
    expect(state().arrival?.revealed).toBe(0);
    vi.advanceTimersByTime(60);
    expect(state().arrival!.revealed).toBeGreaterThan(0);
    expect(caret()).toBeGreaterThan(start);
    expect(caret()).toBeLessThan(state().presence.agent.to);
    expect(editor.view.dom.querySelector(".agent-text-pending")).not.toBeNull();
    expect(editor.state.selection.toJSON()).toEqual(selection);
    vi.advanceTimersByTime(1000);
    expect(editor.view.dom.querySelector(".agent-text-pending")).toBeNull();
    expect(caret()).toBe(state().presence.agent.to);
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe("My paragraph.\n\nOriginal.");
  });

  it("reveals graphemes intact and bounds the duration of long edits", async () => {
    vi.useFakeTimers();
    const editor = openNote("Original");
    await edit(editor, [{ old_text: "Original", new_text: "👩🏽‍💻é next" }]);
    vi.advanceTimersByTime(24);
    const arrival = agentChangesKey.getState(editor.state)!.arrival!;
    expect(editor.state.doc.textBetween(arrival.ranges[0].from, arrival.positions[arrival.revealed - 1])).toBe("👩🏽‍💻é");
    await edit(editor, [{ old_text: "👩🏽‍💻é next", new_text: "Long paragraph. ".repeat(500) }]);
    vi.advanceTimersByTime(500);
    expect(agentChangesKey.getState(editor.state)!.arrival).not.toBeNull();
    vi.advanceTimersByTime(520);
    expect(agentChangesKey.getState(editor.state)!.arrival).toBeNull();
  });

  it("does not split an emoji when the edit shares its prefix", async () => {
    vi.useFakeTimers();
    const editor = openNote("👩🏽‍💻 at work");
    await edit(editor, [{ old_text: "👩🏽‍💻", new_text: "👩🏽‍🔬" }]);
    const arrival = agentChangesKey.getState(editor.state)!.arrival!;
    expect(editor.state.doc.textBetween(arrival.ranges[0].from, arrival.positions[0])).toBe("👩🏽‍🔬");
    vi.advanceTimersByTime(24);
    expect(agentChangesKey.getState(editor.state)!.arrival).toBeNull();
    expect(serializeDocument(editor)).toBe("👩🏽‍🔬 at work");
  });

  it("reveals disjoint formatted edits in document order as one undo event", async () => {
    vi.useFakeTimers();
    const editor = openNote("First.\n\nSecond.");
    await edit(editor, [
      { old_text: "Second.", new_text: "Second with **strong words**." },
      { old_text: "First.", new_text: "First with *emphasis*." },
    ]);
    const arrival = agentChangesKey.getState(editor.state)!.arrival!;
    expect(arrival.positions).toEqual([...new Set(arrival.positions)].sort((a, b) => a - b));
    expect(editor.view.dom.querySelector("strong")).not.toBeNull();
    vi.advanceTimersByTime(120);
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe("First.\n\nSecond.");
    expect(agentChangesKey.getState(editor.state)!.arrival).toBeNull();
    vi.advanceTimersByTime(5000);
    expect(serializeDocument(editor)).toBe("First.\n\nSecond.");
  });

  it("finishes immediately when the user selects, types, pauses, or switches notes", async () => {
    vi.useFakeTimers();
    const editor = openNote("Original.");
    await edit(editor, [{ old_text: "Original.", new_text: "A few newly written words." }]);
    editor.commands.setTextSelection(4);
    expect(agentChangesKey.getState(editor.state)!.arrival).toBeNull();
    await edit(editor, [{ old_text: "newly", new_text: "freshly" }]);
    editor.view.dispatch(editor.state.tr.insertText("User: ", 1));
    expect(editor.view.dom.querySelector(".agent-text-pending")).toBeNull();
    expect(serializeDocument(editor)).toBe("User: A few freshly written words.");
    const binding = captureRunBinding(editor, "run")!;
    await edit(editor, [{ old_text: "freshly", new_text: "recently" }]);
    releaseRunBinding(editor, binding);
    expect(agentChangesKey.getState(editor.state)!.arrival).toBeNull();
    await edit(editor, [{ old_text: "recently", new_text: "newly" }]);
    editor.commands.setContent(parseDocument(editor, "Another note.").toJSON());
    vi.advanceTimersByTime(5000);
    expect(serializeDocument(editor)).toBe("Another note.");
    expect(editor.view.dom.querySelector(".agent-text-pending")).toBeNull();
  });

  it("skips progressive reveal for reduced motion", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const editor = openNote("Original.");
    await edit(editor, [{ old_text: "Original.", new_text: "A few newly written words." }]);
    expect(agentChangesKey.getState(editor.state)!.arrival).toBeNull();
    expect(editor.view.dom.querySelector(".agent-text-pending")).toBeNull();
    expect(serializeDocument(editor)).toBe("A few newly written words.");
  });

  it("does not let undo restore content from a different note", async () => {
    const editor = openNote("First note.");
    await edit(editor, [{ old_text: "First note.", new_text: "Edited first note." }]);
    editor.commands.setContent(parseDocument(editor, "Second note.").toJSON());
    clearDocumentHistory(editor);
    expect(editor.commands.undo()).toBe(false);
    expect(serializeDocument(editor)).toBe("Second note.");
    await edit(editor, [{ old_text: "Second note.", new_text: "Edited second note." }]);
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe("Second note.");
    expect(editor.commands.undo()).toBe(false);
  });

  it("keeps user typing and an agent edit in separate undo events", async () => {
    const editor = openNote("Start.");
    await edit(editor, [{ old_text: "Start.", new_text: "Revised." }]);
    editor.commands.setTextSelection(4);
    editor.commands.insertContent("user");
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe("Revised.");
    editor.commands.undo();
    expect(serializeDocument(editor)).toBe("Start.");
  });

  it("tracks multiple named colored swarm worker cursors simultaneously through concurrent edits", async () => {
    const editor = openNote("# Intro\n\nOpening paragraph here.\n\n# Details\n\nSecond section details.");
    const binding = captureRunBinding(editor, "swarm-run", false)!;

    const p1 = await executeDocumentTool(editor, binding, "worker_presence", {
      workerId: "w1",
      label: "Intro Editor",
      color: "#2563eb",
      quote: "Opening paragraph here.",
    });
    expect(p1.ok).toBe(true);

    const p2 = await executeDocumentTool(editor, binding, "worker_presence", {
      workerId: "w2",
      label: "Details Editor",
      color: "#059669",
      quote: "Second section details.",
    });
    expect(p2.ok).toBe(true);

    const beforeW2 = agentChangesKey.getState(editor.state)!.presence.w2;
    expect(beforeW2.label).toBe("Details Editor");
    expect(beforeW2.color).toBe("#059669");

    // Worker 1 edits the opening paragraph; Worker 2's cursor maps forward cleanly without disappearing.
    const edit1 = await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "Opening paragraph here.", new_text: "Much longer expanded opening paragraph right here." }],
      _actor: { id: "w1", label: "Intro Editor", color: "#2563eb" },
    });
    expect(edit1.ok).toBe(true);

    const stateAfter = agentChangesKey.getState(editor.state)!;
    expect(stateAfter.presence.w1.label).toBe("Intro Editor");
    expect(stateAfter.presence.w2.label).toBe("Details Editor");
    expect(stateAfter.presence.w2.from).toBeGreaterThan(beforeW2.from);
    expect(editor.view.dom.querySelectorAll(".agent-worker-caret").length).toBe(2);

    releaseRunBinding(editor, binding, false);
    expect(Object.keys(agentChangesKey.getState(editor.state)!.presence)).toEqual([]);
  });

  it("parses inline code nested inside emphasis without throwing invalid mark collection", async () => {
    const editor = openNote("- Open question about remotes.");
    const result = await edit(editor, [{
      old_text: "- Open question about remotes.",
      new_text: "- **`PreviewFile` nested remotes**: handle nested paths.",
    }]);
    expect(result.ok, result.output).toBe(true);
    expect(editor.getText()).toContain("PreviewFile nested remotes");
  });

  it("edits multi-row tables and adjacent sections without swallowing blocks into cells", async () => {
    const original = [
      "## Live Workflow Demos",
      "",
      "| Demo | What It Did | Verification |",
      "| --- | --- | --- |",
      "| COGS Roundup | Auto-invoked calculator | Checked math |",
      "| Formula Draft | Built base formula | Reviewed spec |",
      "",
      "### Full Starter Toolkit",
      "",
      "Beyond the five live demos, the starter library covers **Supplier Matrix**.",
    ].join("\n");
    const editor = openNote(original);
    const before = serializeDocument(editor);
    const replacement = [
      "| Demo | What It Did | Verification |",
      "| --- | --- | --- |",
      "| COGS Roundup | Auto-invoked Python script for COGS | Verified against master sheet |",
      "| Formula Draft | Drafted lemonade spec | Checked compliance |",
      "| Status Email | Drafted client update | Reviewed voice |",
      "",
      "### Full Starter Toolkit",
      "",
      "Beyond the live demos, the starter library covers **Supplier Matrix** and audits.",
    ].join("\n");
    const tableStart = before.indexOf("| Demo");
    const result = await edit(editor, [{
      old_text: before.slice(tableStart),
      new_text: replacement,
    }]);
    expect(result.ok, result.output).toBe(true);
    // Verify the table stays cleanly separate from the heading below it.
    const topLevelTypes: string[] = [];
    editor.state.doc.forEach((child) => topLevelTypes.push(child.type.name));
    expect(topLevelTypes).toEqual(["heading", "table", "heading", "paragraph"]);
    // Every table cell must contain exactly one paragraph (no swallowed headings/lists).
    editor.state.doc.descendants((node) => {
      if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
        expect(node.childCount).toBe(1);
        expect(node.firstChild?.type.name).toBe("paragraph");
      }
    });
  });

  it("repairs a corrupted multi-block table cell by breaking prose cleanly below the table", async () => {
    const editor = openNote("## Live Workflow Demos\n\n| Demo | What It Did | Verification |\n| --- | --- | --- |\n| COGS Roundup | Auto-invoked | Checked |\n");
    // Simulate a corrupted table whose row has nested multi-block content duplicated in columns 2 and 3.
    const corruptedCellContent = [
      { type: "paragraph", content: [{ type: "text", text: "Auto-invoked" }] },
      { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Full Starter Toolkit" }] },
      { type: "paragraph", content: [{ type: "text", text: "Beyond the five live demos, the starter library covers Supplier Matrix." }] },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Demo Lemonade practice files" }] }] }] },
    ];
    editor.commands.setContent({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Live Workflow Demos" }] },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Demo" }] }] },
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "What It Did" }] }] },
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Verification" }] }] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "COGS Roundup" }] }] },
                { type: "tableCell", content: corruptedCellContent },
                { type: "tableCell", content: corruptedCellContent },
              ],
            },
          ],
        },
      ],
    });
    const before = serializeDocument(editor);
    const tableStart = before.indexOf("| Demo");
    const result = await edit(editor, [{
      old_text: before.slice(tableStart),
      new_text: [
        "| Demo | What It Did | Verification |",
        "| --- | --- | --- |",
        "| COGS Roundup | Auto-invoked Python calculator | Checked against Ingredient Master |",
        "",
        "### Full Starter Toolkit",
        "",
        "Beyond the five live demos, the starter library covers Supplier Matrix.",
        "",
        "- Demo Lemonade practice files",
      ].join("\n"),
    }]);
    expect(result.ok, result.output).toBe(true);
    const nonEmptyTopLevelTypes: string[] = [];
    editor.state.doc.forEach((child) => {
      if (child.type.name === "paragraph" && child.content.size === 0) return;
      nonEmptyTopLevelTypes.push(child.type.name);
    });
    expect(nonEmptyTopLevelTypes).toEqual(["heading", "table", "heading", "paragraph", "bulletList"]);
    editor.state.doc.descendants((node) => {
      if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
        expect(node.childCount).toBe(1);
        expect(node.firstChild?.type.name).toBe("paragraph");
      }
    });
  });

  it("matches markdown table edits even when column padding spaces or dashes differ", async () => {
    const editor = openNote([
      "| Demo | Description |",
      "| --- | --- |",
      "| COGS Roundup | A very long description that forces wide column padding across every row of the table |",
    ].join("\n"));
    // Caller writes compact GFM pipes instead of counting 80+ padding spaces/dashes.
    const result = await edit(editor, [{
      old_text: [
        "| Demo | Description |",
        "| --- | --- |",
        "| COGS Roundup | A very long description that forces wide column padding across every row of the table |",
      ].join("\n"),
      new_text: [
        "| Demo | Description |",
        "| --- | --- |",
        "| COGS Roundup | Concise description |",
      ].join("\n"),
    }]);
    expect(result.ok, result.output).toBe(true);
    expect(editor.getText()).toContain("Concise description");
  });

  it("serializes multi-block table cells without leaking 0x1F unit separators or &nbsp;", () => {
    const editor = openNote("| Col A | Col B |\n| --- | --- |\n| one | two |");
    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Workflow" }] }] },
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Notes" }] }] },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    { type: "paragraph", content: [{ type: "text", text: "First line" }] },
                    { type: "paragraph" },
                    { type: "paragraph", content: [{ type: "text", text: "Second line" }] },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    { type: "paragraph" },
                    { type: "paragraph", content: [{ type: "text", text: "After empty" }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const saved = trimTrailingEmptyParagraph(serializeDocument(editor));
    expect(saved).not.toContain("\u001f");
    expect(saved).not.toContain("&nbsp;");
    expect(saved).toContain("First line Second line");
    expect(saved).toContain("After empty");
  });

  it("repairs the exact corrupted Boyle Brands table containing 0x1F separators under spaced, stripped, or raw old_text", async () => {
    const rawDuplicated = [
      "Full Starter Toolkit & Companion Materials",
      "Beyond the five live demos, the starter library covers **Supplier Matrix** generation (from a formula and the Ingredient Master) and **Ingredient Master checks** (auditing the shared sheet for gaps or unconfirmed entries).",
      "Companion materials in the client portal:",
      "- **Boyle Brands Claude workflow guide:** Reusable prompts, verification checklists, and approval responsibilities across all six skills.- **Demo Lemonade practice files** (`demo-data.zip`): Sanitized test files for safely practicing any workflow.",
    ].join("\u001f");
    const col2Raw = `Auto-invoked \u001f\u001f${rawDuplicated}`;
    const col3Raw = `&nbsp;\u001f\u001f${rawDuplicated}`;
    const corrupted = [
      "---",
      "",
      "## Live Workflow Demos (Demo Lemonade)",
      "",
      "",
      `| Workflow         | ${"What Was Demonstrated".padEnd(col2Raw.length)} | ${"Verification & Guardrail Check".padEnd(col3Raw.length)} |`,
      `| ---------------- | ${"-".repeat(col2Raw.length)} | ${"-".repeat(col3Raw.length)} |`,
      `| **COGS Roundup** | ${col2Raw} | ${col3Raw} |`,
      "",
      "",
      "---",
      "",
      "## Pain Points Addressed",
      "",
      "- Unverified compliance answers.",
    ].join("\n");
    const repairedSection = [
      "## Live Workflow Demos (Demo Lemonade)",
      "",
      "| Workflow | What Was Demonstrated | Verification & Guardrail Check |",
      "| --- | --- | --- |",
      "| **COGS Roundup** | Auto-invoked Python script calculating unit COGS from the formula and Ingredient Master. | Verified math deterministically and flagged unconfirmed prices. |",
      "",
      "### Full Starter Toolkit & Companion Materials",
      "",
      "Beyond the five live demos, the starter library covers **Supplier Matrix** generation (from a formula and the Ingredient Master) and **Ingredient Master checks** (auditing the shared sheet for gaps or unconfirmed entries).",
      "",
      "Companion materials in the client portal:",
      "",
      "- **Boyle Brands Claude workflow guide:** Reusable prompts, verification checklists, and approval responsibilities across all six skills.",
      "- **Demo Lemonade practice files** (`demo-data.zip`): Sanitized test files for safely practicing any workflow.",
    ].join("\n");

    const variants = [
      {
        label: "spaced 0x1F + dropped &nbsp;",
        c2: col2Raw.replace(/\u001f+/g, " ").replace(/  +/g, " "),
        c3: rawDuplicated.replace(/\u001f+/g, " "),
      },
      {
        label: "stripped 0x1F + dropped &nbsp;",
        c2: col2Raw.replace(/\u001f+/g, ""),
        c3: rawDuplicated.replace(/\u001f+/g, ""),
      },
      {
        label: "raw 0x1F + compact pipes",
        c2: col2Raw,
        c3: col3Raw,
      },
    ];

    for (const variant of variants) {
      const editor = openNote(corrupted);
      const result = await edit(editor, [{
        old_text: [
          "## Live Workflow Demos (Demo Lemonade)",
          "",
          "| Workflow | What Was Demonstrated | Verification & Guardrail Check |",
          "| --- | --- | --- |",
          `| **COGS Roundup** | ${variant.c2} | ${variant.c3} |`,
        ].join("\n"),
        new_text: repairedSection,
      }]);
      expect(result.ok, `${variant.label}: ${result.output}`).toBe(true);
      const saved = trimTrailingEmptyParagraph(serializeDocument(editor));
      expect(saved).toContain("### Full Starter Toolkit & Companion Materials");
      expect(saved).toContain("## Pain Points Addressed");
      expect(saved).not.toContain("\u001f");
      expect(saved).not.toContain("&nbsp;");
      editor.state.doc.descendants((node) => {
        if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
          expect(node.childCount).toBe(1);
          expect(node.firstChild?.type.name).toBe("paragraph");
        }
      });
    }
  });

  it("allows empty old_text when drafting into an empty note, and rejects it once nonempty", async () => {
    const editor = openNote("");
    const binding = captureRunBinding(editor, "run-empty")!;
    const presence = await executeDocumentTool(editor, binding, "worker_presence", {
      workerId: "w1",
      label: "Meeting Summary",
      color: "#2563eb",
      quote: "",
    });
    expect(presence.ok, presence.output).toBe(true);

    const draft = "# Meeting Summary\n\n- Aligned on schemas\n- Follow-up next week";
    const inserted = await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "", new_text: draft }],
    });
    expect(inserted.ok, inserted.output).toBe(true);
    expect(trimTrailingEmptyParagraph(serializeDocument(editor))).toBe(draft);

    // Once the note has content, empty old_text and empty worker_presence quotes must still fail.
    const secondEmpty = await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "", new_text: "Extra" }],
    });
    expect(secondEmpty.ok).toBe(false);
    expect(secondEmpty.output).toContain("old_text must not be empty");

    const badPresence = await executeDocumentTool(editor, binding, "worker_presence", {
      workerId: "w2",
      label: "Other",
      quote: "",
    });
    expect(badPresence.ok).toBe(false);

    // One atomic undo restores the empty note.
    editor.commands.undo();
    expect(trimTrailingEmptyParagraph(serializeDocument(editor)).trim()).toBe("");
  });

  it("keeps typing reveal alive when worker presence clears, and lets clear-then-insert batches succeed", async () => {
    const editor = openNote("Old paragraph.");
    const binding = captureRunBinding(editor, "run-worker-reveal")!;
    const res = await executeDocumentTool(editor, binding, "edit_document", {
      edits: [{ old_text: "Old paragraph.", new_text: "Freshly written words." }],
      _actor: { id: "w1", label: "Intro", color: "#2563eb" },
    });
    expect(res.ok, res.output).toBe(true);
    expect(agentChangesKey.getState(editor.state)?.arrival).not.toBeNull();

    // Clearing the finishing worker's presence must not abort the reveal.
    editor.view.dispatch(setChangeMeta(editor.state.tr, { clearPresence: "w1" }).setMeta("addToHistory", false));
    expect(agentChangesKey.getState(editor.state)?.arrival).not.toBeNull();
    editor.view.dispatch(setChangeMeta(editor.state.tr, { clearPresence: "all-workers" }).setMeta("addToHistory", false));
    expect(agentChangesKey.getState(editor.state)?.arrival).not.toBeNull();

    // Full "*" reset still cancels the reveal.
    editor.view.dispatch(setChangeMeta(editor.state.tr, { clearPresence: "*" }).setMeta("addToHistory", false));
    expect(agentChangesKey.getState(editor.state)?.arrival).toBeNull();

    // A batch that clears all text and then inserts with old_text "" must not crash editBlocks.
    const replaced = await edit(editor, [
      { old_text: "Freshly written words.", new_text: "" },
      { old_text: "", new_text: "# Rebuilt Note\n\nClean body." },
    ]);
    expect(replaced.ok, replaced.output).toBe(true);
    expect(trimTrailingEmptyParagraph(serializeDocument(editor))).toBe("# Rebuilt Note\n\nClean body.");
  });

  it("handles multi-blank, frontmatter-only, non-text-only, and positional edits", async () => {
    // 1. Multiple blank lines (&nbsp;\n\n&nbsp;) still count as empty.
    const multiBlank = openNote("&nbsp;\n\n&nbsp;");
    const resBlank = await edit(multiBlank, [{ old_text: "", new_text: "# Fresh Draft" }]);
    expect(resBlank.ok, resBlank.output).toBe(true);
    expect(trimTrailingEmptyParagraph(serializeDocument(multiBlank))).toBe("# Fresh Draft");

    // 2. Frontmatter-only note accepts old_text "" and preserves frontmatter.
    const fmOnly = openNote("---\ntitle: Standup\n---\n");
    const resFm = await edit(fmOnly, [{ old_text: "", new_text: "## Notes\n\n- Ready" }]);
    expect(resFm.ok, resFm.output).toBe(true);
    const fmSaved = trimTrailingEmptyParagraph(serializeDocument(fmOnly));
    expect(fmSaved).toContain("title: Standup");
    expect(fmSaved).toContain("## Notes");

    // 3. Positional prepend (after frontmatter), append, and replace_all.
    const bindingFm = captureRunBinding(fmOnly, "run-pos")!;
    const prepended = await executeDocumentTool(fmOnly, bindingFm, "edit_document", {
      edits: [{ old_text: "", new_text: "Top intro.", position: "start" }],
    });
    expect(prepended.ok, prepended.output).toBe(true);
    const appended = await executeDocumentTool(fmOnly, bindingFm, "edit_document", {
      edits: [{ old_text: "", new_text: "## Next Steps\n\n- Ship it", position: "end" }],
    });
    expect(appended.ok, appended.output).toBe(true);
    const afterPos = trimTrailingEmptyParagraph(serializeDocument(fmOnly));
    expect(afterPos.indexOf("title: Standup")).toBeLessThan(afterPos.indexOf("Top intro."));
    expect(afterPos.indexOf("Top intro.")).toBeLessThan(afterPos.indexOf("## Notes"));
    expect(afterPos.indexOf("## Notes")).toBeLessThan(afterPos.indexOf("## Next Steps"));

    const replacedAll = await executeDocumentTool(fmOnly, bindingFm, "edit_document", {
      edits: [{ old_text: "", new_text: "# One-Page Summary\n\nConcise.", position: "replace_all" }],
    });
    expect(replacedAll.ok, replacedAll.output).toBe(true);
    expect(trimTrailingEmptyParagraph(serializeDocument(fmOnly))).toBe("# One-Page Summary\n\nConcise.");

    // 4. Sentinel anchors and non-text-only notes work in worker_presence.
    const hrOnly = openNote("---\n");
    const hrBinding = captureRunBinding(hrOnly, "run-hr")!;
    expect((await executeDocumentTool(hrOnly, hrBinding, "worker_presence", { workerId: "w1", label: "A", quote: "---" })).ok).toBe(true);
    expect((await executeDocumentTool(fmOnly, bindingFm, "worker_presence", { workerId: "w2", label: "B", quote: "@end" })).ok).toBe(true);
    expect((await executeDocumentTool(fmOnly, bindingFm, "worker_presence", { workerId: "w3", label: "C", quote: "@all" })).ok).toBe(true);
  });

  it("preserves literal code and keeps partial heading replacements inline in replace_selection", async () => {
    const codeEditor = openNote("```python\nx = 1\n```");
    const initialChildCount = codeEditor.state.doc.childCount;
    // Select "x = 1" inside the code block.
    codeEditor.commands.setTextSelection({ from: 1, to: 6 });
    codeEditor.view.dispatch(setChangeMeta(codeEditor.state.tr, { focus: { id: "sel-1", from: 1, to: 6 } }));
    const codeBinding = captureRunBinding(codeEditor, "run-code")!;
    const codeRes = await executeDocumentTool(codeEditor, codeBinding, "replace_selection", {
      new_text: "# comment\n*ptr = 2",
    });
    expect(codeRes.ok, codeRes.output).toBe(true);
    expect(codeEditor.state.doc.childCount).toBe(initialChildCount);
    expect(codeEditor.state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(codeEditor.state.doc.firstChild?.textContent).toBe("# comment\n*ptr = 2");

    const headingEditor = openNote("# Old Title");
    const initialHeadingChildren = headingEditor.state.doc.childCount;
    // Select "Old" (partial selection inside the heading).
    headingEditor.commands.setTextSelection({ from: 1, to: 4 });
    headingEditor.view.dispatch(setChangeMeta(headingEditor.state.tr, { focus: { id: "sel-2", from: 1, to: 4 } }));
    const headingBinding = captureRunBinding(headingEditor, "run-heading")!;
    const headingRes = await executeDocumentTool(headingEditor, headingBinding, "replace_selection", {
      new_text: "# New",
    });
    expect(headingRes.ok, headingRes.output).toBe(true);
    expect(headingEditor.state.doc.childCount).toBe(initialHeadingChildren);
    expect(headingEditor.state.doc.firstChild?.type.name).toBe("heading");
    expect(headingEditor.state.doc.firstChild?.textContent).toBe("New Title");
  });
});
