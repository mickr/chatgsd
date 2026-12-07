// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { Frontmatter } from "../../../components/editor/Frontmatter";
import { Wikilink } from "../../../components/editor/Wikilink";
import { ScratchBlockMath } from "../../../components/editor/MathExtensions";
import { lowlight } from "../../../components/editor/lowlight";
import { blocksInDoc, headingsInDoc, offsetFor, posFor } from "./docBlocks";

const editors: Editor[] = [];

function openDoc(markdown: string): Editor {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ codeBlock: false, link: false }),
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
  editors.push(editor);
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

it("retains headings at their sentence boundary without tagging headings or code", () => {
  const editor = openDoc("# Service design\n\n## Chosen approach\n\nThe service keeps a second copy of each record.\n\n```text\n# Not a heading\n```\n\n## Remaining questions");
  const blocks = blocksInDoc(editor.state.doc);
  expect(headingsInDoc(editor.state.doc, blocks)).toEqual([
    { before: 0, level: 1, text: "Service design" },
    { before: 0, level: 2, text: "Chosen approach" },
    { before: 1, level: 2, text: "Remaining questions" },
  ]);
});

describe("blocksInDoc and posFor", () => {
  it("maps offsets to exact document positions across bold, italic, inline code, and link marks", () => {
    const editor = openDoc(
      "Monthly **churn** fell to *3.2%* in [May report](https://example.com/may) with `p99` at 240 seconds. The team kept the new tier live.",
    );
    const { doc } = editor.state;
    const blocks = blocksInDoc(doc);
    expect(blocks).toHaveLength(1);

    const [block] = blocks;
    expect(block.text).toBe(
      "Monthly churn fell to 3.2% in May report with p99 at 240 seconds. The team kept the new tier live.",
    );
    expect(block.sentences).toHaveLength(2);

    for (const phrase of ["churn", "3.2%", "May report", "p99", "240 seconds", "The team kept the new tier live."]) {
      const start = block.text.indexOf(phrase);
      const end = start + phrase.length;
      const from = posFor(block, start);
      const to = posFor(block, end);
      expect(doc.textBetween(from, to)).toBe(phrase);
      expect(offsetFor(block, from)).toBe(start);
      expect(offsetFor(block, to)).toBe(end);
    }
  });

  it("inserts a space with no run for wikilinks and hard breaks so sentences stay separate", () => {
    const editor = openDoc(
      "See [[Billing Q2]] for the 4.4% drop.\n\nFirst sentence ends cleanly.  \nSecond sentence starts after a hard break.",
    );
    const { doc } = editor.state;
    const blocks = blocksInDoc(doc);
    expect(blocks).toHaveLength(2);

    // First paragraph has a wikilink between two text runs.
    const [wikiBlock, breakBlock] = blocks;
    expect(wikiBlock.text).toBe("See   for the 4.4% drop.");
    const figureStart = wikiBlock.text.indexOf("4.4%");
    const figureFrom = posFor(wikiBlock, figureStart);
    const figureTo = posFor(wikiBlock, figureStart + 4);
    expect(doc.textBetween(figureFrom, figureTo)).toBe("4.4%");

    // Second paragraph has a hard break separating two sentences.
    expect(breakBlock.sentences.map((s) => s.text)).toEqual([
      "First sentence ends cleanly.",
      "Second sentence starts after a hard break.",
    ]);
    for (const sentence of breakBlock.sentences) {
      const from = posFor(breakBlock, sentence.start);
      const to = posFor(breakBlock, sentence.end);
      expect(doc.textBetween(from, to)).toBe(sentence.text);
    }
  });

  it("collects prose blocks inside list items, blockquotes, and table cells", () => {
    const editor = openDoc(
      [
        "- Bullet item reports 18% growth this quarter.",
        "- Second bullet notes 42 new accounts signed.",
        "",
        "> Quoted paragraph claims latency dropped to 120 ms.",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        "| Monthly churn | Fell from 4.1% to 3.2% in May. |",
      ].join("\n"),
    );
    const { doc } = editor.state;
    const blocks = blocksInDoc(doc);
    const texts = blocks.map((b) => b.text);

    expect(texts).toContain("Bullet item reports 18% growth this quarter.");
    expect(texts).toContain("Second bullet notes 42 new accounts signed.");
    expect(texts).toContain("Quoted paragraph claims latency dropped to 120 ms.");
    expect(texts).toContain("Fell from 4.1% to 3.2% in May.");

    const cellBlock = blocks.find((b) => b.text.includes("3.2%"))!;
    const start = cellBlock.text.indexOf("3.2%");
    expect(doc.textBetween(posFor(cellBlock, start), posFor(cellBlock, start + 4))).toBe("3.2%");
  });

  it("says which blocks sit in a list item, at any depth", () => {
    const editor = openDoc("Opening line of prose.\n\n- A bullet.\n  - A bullet inside it.\n\n- [ ] A task.\n\n> A quote.");

    expect(blocksInDoc(editor.state.doc).map((block) => [block.text, block.listed])).toEqual([
      ["Opening line of prose.", false],
      ["A bullet.", true],
      ["A bullet inside it.", true],
      ["A task.", true],
      ["A quote.", false],
    ]);
  });

  it("counts the headings and rules before each block as its section", () => {
    const editor = openDoc("Before any heading.\n\n# One\n\n- A bullet.\n- Another.\n\n---\n\nAfter the rule.\n\n## Two\n\nLast line.");

    expect(blocksInDoc(editor.state.doc).map((block) => [block.text, block.section])).toEqual([
      ["Before any heading.", 0],
      ["A bullet.", 1],
      ["Another.", 1],
      ["After the rule.", 2],
      ["Last line.", 3],
    ]);
  });

  it("skips headings, code blocks, frontmatter, and block math", () => {
    const editor = openDoc(
      [
        "---",
        "title: Q2 Review",
        "revenue: 999999",
        "---",
        "",
        "# Heading with 99% should be skipped",
        "",
        "## Subheading with 88% should also be skipped",
        "",
        "Prose paragraph with 4.4% stays in the lens.",
        "",
        "```ts",
        "const churn = 12345;",
        "```",
        "",
        "$$",
        "x = 42 + 100",
        "$$",
        "",
        "Closing paragraph confirms 12 days remaining.",
      ].join("\n"),
    );

    const blocks = blocksInDoc(editor.state.doc);
    expect(blocks.map((b) => b.text)).toEqual([
      "Prose paragraph with 4.4% stays in the lens.",
      "Closing paragraph confirms 12 days remaining.",
    ]);
  });
});
