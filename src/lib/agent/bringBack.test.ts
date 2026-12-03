// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import type { TranscriptItem } from "../../context/AgentContext";
import { outsideReadHolding } from "./citations";
import { insertIntoNote, momentMarkdown, momentsMarkdown, sourceLink } from "./bringBack";
import type { ExternalSource } from "./ui/externalSource";

type Tool = Extract<TranscriptItem, { type: "tool" }>;
// A connected service returns a meeting as JSON, its summary one escaped string.
const meeting: Tool = {
  id: "call", type: "tool", name: "mcp_call", ok: true,
  input: { server: "notes-service", tool: "get_conversation_context", arguments: { conversation_id: "c1" } },
  output: JSON.stringify({ conversation: { title: "Repo cleanup sync", url: "https://example.test/c/1",
    provider_summary: "# Decisions\n\n- Work against sanitized clones with no history\n- Old fixture files \"must go\" before access" } }, null, 4),
};
const source: ExternalSource = {
  kind: "conversation", title: "Repo cleanup sync", key: null, url: "https://example.test/c/1", status: null,
  when: "Nov 18", people: ["Sam", "Priya"],
  moments: [
    { kind: "decision", text: "Work only on sanitized clones", quote: "Work against sanitized clones with no history", speaker: null, at: null, owner: null },
    { kind: "action", text: "Remove old fixture files", quote: null, speaker: null, at: null, owner: "Priya" },
    { kind: "quote", text: "Fixtures go first", quote: "Old fixture files \"must go\" before access", speaker: "Sam", at: "14:05", owner: null },
  ],
};

describe("what came back from outside the note", () => {
  it("finds a quote in a service's JSON result despite escapes and line breaks, and ignores the note's own reads", () => {
    expect(outsideReadHolding([meeting], ["Repo cleanup sync", 'Old fixture files "must go" before access'])).toBe(meeting);
    expect(outsideReadHolding([meeting], ["Work against sanitized\nclones with no history"])).toBe(meeting);
    const noteRead: Tool = { ...meeting, id: "note", name: "read_document" };
    expect(outsideReadHolding([noteRead], ["Repo cleanup sync"])).toBeNull();
    expect(outsideReadHolding([{ ...meeting, ok: false }], ["Repo cleanup sync"])).toBeNull();
    expect(outsideReadHolding([meeting], ["Repo cleanup sync", "a line nobody said"])).toBeNull();
  });
});

describe("bringing it back as Markdown", () => {
  it("keeps where each moment came from", () => {
    expect(sourceLink(source)).toBe("[Repo cleanup sync](https://example.test/c/1)");
    expect(sourceLink({ ...source, kind: "ticket", key: "OPS-12", url: null })).toBe("OPS-12 Repo cleanup sync");
    // An address can't close the link early and carry Markdown of its own into the note.
    expect(sourceLink({ ...source, url: "https://example.test/a b)[x](javascript:alert(1)" }))
      .toBe("[Repo cleanup sync](https://example.test/a%20b%29[x]%28javascript:alert%281%29)");
    expect(momentMarkdown(source, source.moments[1], false))
      .toBe("- [ ] Remove old fixture files (Priya) · [Repo cleanup sync](https://example.test/c/1)");
    expect(momentMarkdown(source, source.moments[2], true))
      .toBe('> Old fixture files "must go" before access\n>\n> — Sam, [Repo cleanup sync](https://example.test/c/1), 14:05');
  });

  it("never attributes a quote it can't vouch for", () => {
    expect(momentMarkdown(source, source.moments[2], false)).toBe("- Fixtures go first · [Repo cleanup sync](https://example.test/c/1)");
  });

  it("gathers decisions and actions under one source line", () => {
    expect(momentsMarkdown(source, ["decision", "action"])).toBe(
      "- **Decision:** Work only on sanitized clones\n- [ ] Remove old fixture files (Priya)\n\nFrom [Repo cleanup sync](https://example.test/c/1)",
    );
    expect(momentsMarkdown(source, ["risk"])).toBe("");
  });

  it("puts the result after the paragraph the writer was in, as one edit Undo removes", () => {
    const editor = new Editor({
      extensions: [StarterKit, Markdown, TaskList, TaskItem.configure({ nested: true })],
      contentType: "markdown",
      content: "# Plan\n\nWe need the repo access settled.\n\nNext steps follow.",
    });
    try {
      const before = editor.getMarkdown();
      editor.commands.setTextSelection(20);
      insertIntoNote(editor, momentsMarkdown(source, ["action"]), null);
      expect(editor.getMarkdown()).toBe(
        "# Plan\n\nWe need the repo access settled.\n\n- [ ] Remove old fixture files (Priya)\n\nFrom [Repo cleanup sync](https://example.test/c/1)\n\nNext steps follow.",
      );
      editor.commands.undo();
      expect(editor.getMarkdown()).toBe(before);
    } finally {
      editor.destroy();
    }
  });
});
