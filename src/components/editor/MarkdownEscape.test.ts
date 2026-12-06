// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { MarkdownEscape } from "./MarkdownEscape";
import { serializeDocument, trimTrailingEmptyParagraph } from "../../lib/agent/documentTools";

let editor: Editor;

beforeAll(() => {
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit, TaskList, TaskItem.configure({ nested: true }), MarkdownEscape, Markdown],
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

describe("a character the note escapes with a backslash", () => {
  it.each([
    ["an ampersand", "R\\&D budget"],
    ["asterisks that are not emphasis", "\\*not italic\\*"],
    ["a hash that is not a heading", "\\# not a heading"],
    ["a number that is not a list", "1\\. not a list"],
    ["an underscore", "snake \\_ case"],
    ["an angle bracket", "x \\< y"],
    ["a backslash", "C:\\\\Users"],
    ["two in a row", "\\*\\*not bold\\*\\*"],
    ["inside bold", "**five \\* six**"],
    ["in a heading", "# Issue \\#12"],
    ["in a task", "- [ ] ask about R\\&D"],
    ["in a link's text", "[the R\\&D plan](https://example.com)"],
  ])("is in the file unchanged after a save: %s", (_place, markdown) => {
    expect(saved(markdown)).toBe(markdown);
  });

  it("reads as the character alone", () => {
    saved("R\\&D budget and \\*stars\\*");

    expect(editor.getText()).toBe("R&D budget and *stars*");
  });

  it("is still plain text after a second load", () => {
    saved(saved("\\*not italic\\*"));

    expect(editor.getJSON().content?.[0].content?.some((node) => node.marks?.some((mark) => mark.type === "italic"))).toBe(false);
  });

  it("leaves what is typed after it unescaped", () => {
    saved("Issue \\#");

    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "12.");

    expect(written()).toBe("Issue \\#12.");
  });

  it("leaves a letter typed between two of them unescaped", () => {
    saved("\\*\\*");

    editor.commands.insertContentAt(2, "a");

    expect(written()).toBe("\\*a\\*");
  });

  it("is left alone inside code", () => {
    const markdown = "Write `\\*` for a star.\n\n```\n\\# not escaped here\n```";

    expect(saved(markdown)).toBe(markdown);
  });

  it("survives a copy of its line through HTML", () => {
    saved("R\\&D budget");

    editor.commands.setContent(editor.getHTML());

    expect(written()).toBe("R\\&D budget");
  });
});
