// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { TableKit } from "@tiptap/extension-table";
import { HtmlComment, HtmlCommentLine } from "./HtmlComment";
import { serializeDocument, trimTrailingEmptyParagraph } from "../../lib/agent/documentTools";

let editor: Editor;

beforeAll(() => {
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit,
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit,
      HtmlComment,
      HtmlCommentLine,
      Markdown,
    ],
  });
});

afterAll(() => editor.destroy());

/** Loads a note the way Editor.tsx does, and returns what a save would write. */
function saved(markdown: string): string {
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  return written();
}

function written(): string {
  return trimTrailingEmptyParagraph(serializeDocument(editor));
}

function nodes(type: string, node: JSONContent = editor.getJSON()): JSONContent[] {
  return [...(node.type === type ? [node] : []), ...(node.content ?? []).flatMap((child) => nodes(type, child))];
}

describe("an HTML comment in a note", () => {
  it.each([
    ["after a task's text", "- [ ] alpha <!-- a.md#0 -->\n- [x] beta <!-- a.md#1 -->"],
    ["inside a sentence", "Ship it <!-- once legal agrees --> on Friday."],
    ["on a line of its own", "# Plan\n\n<!-- draft, do not send -->\n\nShip it on Friday."],
    ["opening a line of text", "<!-- owner: Ana --> Ship it on Friday."],
    ["across several lines", "<!--\nRemember to\nask Ana\n-->\n\nShip it on Friday."],
    ["in a bullet", "- one <!-- first -->\n- two"],
    ["in a quote", "> Ship it <!-- says who --> on Friday."],
    ["with nothing in it", "Ship it <!----> on Friday."],
    ["never closed", "Ship it on Friday.\n\n<!-- everything after this is hidden\n\nAsk Ana first."],
  ])("is in the file unchanged after a save: %s", (_place, markdown) => {
    expect(saved(markdown)).toBe(markdown);
  });

  it.each([
    ["under a line of text", "Ship it on Friday.\n<!-- once legal agrees -->", "Ship it on Friday.\n\n<!-- once legal agrees -->"],
    ["on its own line in a bullet", "- one\n\n  <!-- first -->\n- two", "- one\n  <!-- first -->\n- two"],
    ["across lines of a bullet", "- one <!-- first\n  of many -->\n- two", "- one <!-- first\nof many -->\n- two"],
  ])("keeps its words where the editor respaces the lines around it: %s", (_place, markdown, respaced) => {
    expect(saved(markdown)).toBe(respaced);
    expect(saved(respaced)).toBe(respaced);
  });

  it("stays in its table cell", () => {
    expect(saved("| Task | Owner |\n| --- | --- |\n| Ship <!-- soon --> | Ana |")).toContain("| Ship <!-- soon --> | Ana   |");
  });

  it("adds no paragraph of its own to the line it sits in", () => {
    saved("- [ ] alpha <!-- a.md#0 -->");

    const [item] = nodes("taskItem");
    expect(nodes("paragraph", item)).toHaveLength(1);
    expect(nodes("htmlComment", item).map((node) => node.attrs?.source)).toEqual(["<!-- a.md#0 -->"]);
  });

  it("leaves the words around it as the note's text", () => {
    saved("Ship it <!-- once legal agrees --> on Friday.");

    expect(editor.getText()).toBe("Ship it  on Friday.");
  });

  it("is not read as a comment inside code", () => {
    const markdown = "Write `<!-- like this -->` to hide a line.\n\n```\n<!-- or this -->\n```";

    expect(saved(markdown)).toBe(markdown);
    expect(nodes("htmlComment")).toHaveLength(0);
  });

  it("survives a copy of its line through HTML", () => {
    saved("Ship it <!-- once legal agrees --> on Friday.");

    editor.commands.setContent(editor.getHTML());

    expect(written()).toBe("Ship it <!-- once legal agrees --> on Friday.");
  });
});
