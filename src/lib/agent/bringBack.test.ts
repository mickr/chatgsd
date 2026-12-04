// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import type { TranscriptItem } from "../../context/AgentContext";
import { outsideReadHolding, sourceReadHolding } from "./citations";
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

  it("vouches for quotes across adjacent segments by the same speaker and lookups keyed by ID", () => {
    const segmented: Tool = {
      id: "seg",
      type: "tool",
      name: "mcp_call",
      ok: true,
      input: { server: "granola", tool: "get_meeting_transcript", arguments: { meeting_id: "m-42" } },
      output: JSON.stringify({
        conversation: {
          title: "AI Artifact Hosting Discussion",
          transcript: [
            { speaker_name: "Them", text: "Like whatever Claude natively wants to generate," },
            { speaker_name: "Them", text: "we need to be able to natively render." },
            { speaker_name: "You", text: "I\u2019m lumping in the JavaScript and CSS." },
          ],
        },
      }),
    };
    expect(
      outsideReadHolding([segmented], [
        "Like whatever Claude natively wants to generate, we need to be able to natively render.",
      ]),
    ).toBe(segmented);
    expect(outsideReadHolding([segmented], ["I'm lumping in the JavaScript and CSS."])).toBe(segmented);
    // Never bridges words spoken by two different speakers.
    expect(
      outsideReadHolding([segmented], [
        "we need to be able to natively render. I'm lumping in the JavaScript",
      ]),
    ).toBeNull();

    const ticketRead: Tool = {
      id: "jira",
      type: "tool",
      name: "mcp_call",
      ok: true,
      input: { server: "jira", tool: "get_issue", arguments: { key: "OPS-12" } },
      output: JSON.stringify({ key: "OPS-12", title: "Rotate signing keys", url: "https://jira.example.test/browse/OPS-12" }),
    };
    expect(
      sourceReadHolding([ticketRead], {
        title: "Rotate signing keys",
        key: "OPS-12",
        url: "https://jira.example.test/browse/OPS-12",
      }),
    ).toBe(ticketRead);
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

  it("places decisions, actions, and risks into their matching sections and merges into existing lists", () => {
    const editor = new Editor({
      extensions: [StarterKit, Markdown, TaskList, TaskItem.configure({ nested: true })],
      contentType: "markdown",
      content: [
        "# AI Artifact Hosting",
        "",
        "Overview of native rendering.",
        "",
        "## Decisions",
        "",
        "- Keep sandboxing strict",
        "",
        "## Action items",
        "",
        "- [ ] Review CSP policy",
        "",
        "## Security & risks",
        "",
        "- Watch third-party scripts",
      ].join("\n"),
    });
    try {
      // Default selection after load sits inside `# AI Artifact Hosting` at position 1.
      editor.commands.setTextSelection(1);
      const decision: ExternalSource["moments"][number] = {
        kind: "decision",
        text: "Match what Claude natively generates",
        quote: null,
        speaker: null,
        at: null,
        owner: null,
      };
      const action: ExternalSource["moments"][number] = {
        kind: "action",
        text: "Kick off the SLC process",
        quote: null,
        speaker: null,
        at: null,
        owner: "Mick",
      };
      const risk: ExternalSource["moments"][number] = {
        kind: "risk",
        text: "Malicious inline-JS phishing pages",
        quote: null,
        speaker: null,
        at: null,
        owner: null,
      };
      insertIntoNote(editor, momentMarkdown(source, decision, false), null, {
        kind: "decision",
        topic: [decision.text],
      });
      insertIntoNote(editor, momentMarkdown(source, action, false), null, {
        kind: "action",
        topic: [action.text],
      });
      insertIntoNote(editor, momentMarkdown(source, risk, false), null, {
        kind: "risk",
        topic: [risk.text],
      });
      const md = editor.getMarkdown();
      expect(md).toContain(
        "## Decisions\n\n- Keep sandboxing strict\n- **Decision:** Match what Claude natively generates · [Repo cleanup sync](https://example.test/c/1)",
      );
      expect(md).toContain(
        "## Action items\n\n- [ ] Review CSP policy\n- [ ] Kick off the SLC process (Mick) · [Repo cleanup sync](https://example.test/c/1)",
      );
      expect(md).toContain(
        "## Security & risks\n\n- Watch third-party scripts\n- **Risk:** Malicious inline-JS phishing pages · [Repo cleanup sync](https://example.test/c/1)",
      );
      // Each insertion is its own undo step.
      editor.commands.undo();
      expect(editor.getMarkdown()).not.toContain("Malicious inline-JS phishing pages");
      expect(editor.getMarkdown()).toContain("Kick off the SLC process");
    } finally {
      editor.destroy();
    }
  });

  it("matches topical sections and paragraphs when no dedicated kind heading exists, and deduplicates repeat adds", () => {
    const editor = new Editor({
      extensions: [StarterKit, Markdown, TaskList, TaskItem.configure({ nested: true })],
      contentType: "markdown",
      content: [
        "# AI Artifact Hosting",
        "",
        "## Phase 0",
        "",
        "Tailwind and third-party CSS hosts are still open in Phase 0.",
        "",
        "Bundle size stays under budget.",
        "",
        "## Staffing",
        "",
        "Pod staffing starts Monday.",
      ].join("\n"),
    });
    try {
      editor.commands.setTextSelection(1);
      const cssDecision: ExternalSource["moments"][number] = {
        kind: "decision",
        text: "Treat third-party JS and CSS hosts as one supply-chain problem in Phase 0",
        quote: "Tailwind and CSS in Phase 0",
        speaker: null,
        at: null,
        owner: null,
      };
      insertIntoNote(editor, momentMarkdown(source, cssDecision, false), null, {
        kind: "decision",
        topic: [cssDecision.text, cssDecision.quote!],
      });
      const afterFirst = editor.getMarkdown();
      // Placed right after the Tailwind/CSS paragraph inside Phase 0, before unrelated paragraphs and Staffing.
      expect(afterFirst.indexOf("Treat third-party JS and CSS hosts")).toBeGreaterThan(
        afterFirst.indexOf("Tailwind and third-party CSS hosts are still open"),
      );
      expect(afterFirst.indexOf("Treat third-party JS and CSS hosts")).toBeLessThan(
        afterFirst.indexOf("Bundle size stays under budget."),
      );
      // Clicking again does not duplicate an item already in that section.
      insertIntoNote(editor, momentMarkdown(source, cssDecision, false), null, {
        kind: "decision",
        topic: [cssDecision.text, cssDecision.quote!],
      });
      expect(editor.getMarkdown()).toBe(afterFirst);
    } finally {
      editor.destroy();
    }
  });

  it("appends at the end of the note in forward order when the cursor is untouched in the title", () => {
    const editor = new Editor({
      extensions: [StarterKit, Markdown, TaskList, TaskItem.configure({ nested: true })],
      contentType: "markdown",
      content: "# Sync Notes\n\nGeneral overview paragraph.",
    });
    try {
      editor.commands.setTextSelection(1);
      const first: ExternalSource["moments"][number] = {
        kind: "decision",
        text: "Ship alpha build Friday",
        quote: null,
        speaker: null,
        at: null,
        owner: null,
      };
      const second: ExternalSource["moments"][number] = {
        kind: "decision",
        text: "Hold beta invite list",
        quote: null,
        speaker: null,
        at: null,
        owner: null,
      };
      insertIntoNote(editor, momentMarkdown(source, first, false), null);
      insertIntoNote(editor, momentMarkdown(source, second, false), null);
      const md = editor.getMarkdown();
      expect(md.indexOf("General overview paragraph.")).toBeLessThan(md.indexOf("Ship alpha build Friday"));
      expect(md.indexOf("Ship alpha build Friday")).toBeLessThan(md.indexOf("Hold beta invite list"));
    } finally {
      editor.destroy();
    }
  });
});
