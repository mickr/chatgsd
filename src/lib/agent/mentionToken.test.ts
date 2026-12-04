import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../../context/AgentContext";
import type { ResolvedReference, SemanticMatch } from "../../services/semantic";
import { outsideReadHolding, readHolding } from "./citations";
import { CONTEXT_READ, attachedBrief } from "./context";
import {
  activeMentions,
  atomicMentionEdit,
  insertMention,
  mentionQuery,
  removeMentionFromText,
  resolvedReferencesToContext,
  type MentionRegistry,
} from "./mentionToken";

const match = (overrides: Partial<SemanticMatch> = {}): SemanticMatch => ({
  docId: "work/handbook",
  source: "note",
  projectName: null,
  folderLabel: null,
  title: "Handbook",
  section: "Sign-in",
  startLine: 12,
  endLine: 19,
  snippet: "Everyone authenticates with the company identity provider.",
  anchor: "## Sign-in\nEveryone authenticates with the company identity provider.",
  modified: 0,
  score: 0.5,
  ...overrides,
});

describe("finding the @ being typed", () => {
  it("reads a multi-word query from the @ to the caret", () => {
    const text = "Compare this with @how users sign in";
    expect(mentionQuery(text, text.length, null)).toEqual({ start: 18, end: text.length, query: "how users sign in" });
    expect(mentionQuery("@", 1, null)).toEqual({ start: 0, end: 1, query: "" });
    expect(mentionQuery("see (@plan", 10, null)?.query).toBe("plan");
  });

  it("ignores email addresses, finished tokens, and an @ the writer dismissed", () => {
    expect(mentionQuery("mail me@example.com", 19, null)).toBeNull();
    const token = "@[Handbook#L12-L19]";
    expect(mentionQuery(token, token.length, null)).toBeNull();
    expect(mentionQuery(token, 5, null), "inside a token").toBeNull();
    expect(mentionQuery("ask @plan", 9, 4)).toBeNull();
    expect(mentionQuery("ask @plan", 9, 0)?.query).toBe("plan");
  });

  it("lets go once the writer has moved on to prose or another line", () => {
    expect(mentionQuery("@ plan", 6, null)).toBeNull();
    expect(mentionQuery("@one two three four five six seven", 34, null)).toBeNull();
    expect(mentionQuery(`@${"x".repeat(61)}`, 62, null)).toBeNull();
    expect(mentionQuery("@plan\nnext", 10, null)).toBeNull();
    expect(mentionQuery("@plan", 0, null)).toBeNull();
  });
});

describe("tokens in the draft", () => {
  it("replaces the typed query with the token and a space, and remembers what it names", () => {
    const text = "Compare @sign in with this";
    const trigger = mentionQuery(text, 16, null)!;
    const inserted = insertMention(text, trigger, match(), {});
    expect(inserted.text).toBe("Compare @[Handbook#L12-L19] with this");
    expect(inserted.caret).toBe("Compare @[Handbook#L12-L19] ".length);
    expect(inserted.registry["@[Handbook#L12-L19]"]).toMatchObject({ docId: "work/handbook", section: "Sign-in", startLine: 12, endLine: 19 });
  });

  it("names a project file after its project, and a single line without a range", () => {
    const inserted = insertMention("@spec", { start: 0, end: 5, query: "spec" },
      match({ docId: "project:Docs/linked/spec", source: "project", projectName: "Docs", title: "Spec [draft] #2", startLine: 4, endLine: 4 }), {});
    expect(inserted.text).toBe("@[Docs/Spec draft 2#L4] ");
  });

  it("tells two files with the same title and lines apart", () => {
    let registry: MentionRegistry = {};
    let text = "@a ";
    ({ text, registry } = insertMention(text, { start: 0, end: 2, query: "a" }, match(), registry));
    ({ text, registry } = insertMention(`${text}@b`, { start: text.length, end: text.length + 2, query: "b" },
      match({ docId: "personal/handbook" }), registry));
    const tokens = activeMentions(text, registry);
    expect(tokens.map((token) => [token.token, token.docId])).toEqual([
      ["@[Handbook#L12-L19]", "work/handbook"],
      ["@[Handbook (personal/handbook)#L12-L19]", "personal/handbook"],
    ]);
    const again = insertMention(`${text}@c`, { start: text.length, end: text.length + 2, query: "c" }, match(), registry);
    expect(again.text.endsWith("@[Handbook#L12-L19] ")).toBe(true);
  });

  it("lists each reference once in order, and reads a typed one by its label", () => {
    const registry: MentionRegistry = { "@[Handbook#L12-L19]": { token: "@[Handbook#L12-L19]", docId: "work/handbook", title: "Handbook", section: "Sign-in", startLine: 12, endLine: 19, anchor: "## Sign-in" } };
    const tokens = activeMentions("@[Plan#L3] then @[Handbook#L12-L19] and @[Plan#L3]", registry);
    expect(tokens).toEqual([
      { token: "@[Plan#L3]", docId: "Plan", title: "Plan", section: null, startLine: 3, endLine: 3, anchor: null },
      registry["@[Handbook#L12-L19]"],
    ]);
    expect(activeMentions("@[Plan#L9-4]", {})[0]).toMatchObject({ startLine: 9, endLine: 9 });
  });

  it("deletes a whole token with one Backspace after it or one Delete before it", () => {
    const text = "see @[Handbook#L12-L19] now";
    const end = "see @[Handbook#L12-L19]".length;
    expect(atomicMentionEdit(text, end, end, "Backspace")).toEqual({ text: "see now", caret: 4 });
    expect(atomicMentionEdit(text, 4, 4, "Delete")).toEqual({ text: "see now", caret: 4 });
    expect(atomicMentionEdit(text, 9, 9, "Backspace"), "inside the token").toEqual({ text: "see now", caret: 4 });
    expect(atomicMentionEdit(text, end + 1, end + 1, "Backspace"), "after its space").toBeNull();
    expect(atomicMentionEdit(text, 4, 4, "Backspace"), "before it").toBeNull();
    expect(atomicMentionEdit(text, 2, 9, "Backspace"), "a selection").toBeNull();
  });

  it("removes a token from anywhere in the draft for its pill's ×", () => {
    expect(removeMentionFromText("@[Plan#L3] and @[Plan#L3] done", "@[Plan#L3]")).toBe("and done");
    expect(removeMentionFromText("keep this", "@[Plan#L3]")).toBe("keep this");
  });
});

describe("what goes to the agent", () => {
  const resolved: ResolvedReference = {
    token: "@[Handbook#L12-L19]",
    docId: "work/handbook",
    source: "note",
    title: "Handbook",
    section: "Sign-in",
    startLine: 14,
    endLine: 16,
    totalLines: 40,
    relocated: true,
    exactExcerpt: "14: ## Sign-in\n15: \n16: Everyone authenticates with the company identity provider.",
  };

  it("sends the exact live lines with a brief naming the file, section and how to read around them", () => {
    const { attached, reads } = resolvedReferencesToContext([resolved]);
    expect(attached).toEqual([expect.objectContaining({ kind: "document", noun: "L14–16", title: "Handbook › Sign-in", source: "Notes" })]);
    expect(attached[0].brief).toContain("lines 14-16 (of 40)");
    expect(attached[0].brief).toContain('ids ["work/handbook"]');
    expect(attached[0].brief).toContain("It moved since the writer picked it");
    expect(reads[0].input).toEqual({
      server: "Notes",
      tool: "resolve_reference",
      arguments: { token: "@[Handbook#L12-L19]", ids: ["work/handbook"], path: "work/handbook", start_line: 14, end_line: 16 },
    });
    expect(reads[0].output).toBe("## Handbook\nID: work/handbook\nSection: Sign-in\nLines 14-16 of 40\n\n" + resolved.exactExcerpt);
    const brief = attachedBrief(attached, reads);
    expect(brief).toContain("The lines @[Handbook#L12-L19] points to, read from the file as saved when the writer sent this:");
    expect(brief).toContain(resolved.exactExcerpt);
    expect(brief).toContain(attached[0].brief);
  });

  it("lets the panel vouch for a citation of the referenced lines, and nothing else", () => {
    const { reads } = resolvedReferencesToContext([{ ...resolved, source: "project", docId: "project:Docs/linked/handbook" }]);
    const items: TranscriptItem[] = reads.map((read) => ({ id: "r", type: "tool", name: CONTEXT_READ, input: read.input, ok: true, output: read.output }));
    expect(reads[0].input.server).toBe("Projects");
    const line = "Everyone authenticates with the company identity provider.";
    expect(readHolding(items, { path: "project:Docs/linked/handbook", excerpt: line })).toBe(items[0]);
    expect(readHolding(items, { path: "project:Docs/linked/other", excerpt: line })).toBeNull();
    expect(readHolding(items, { path: "project:Docs/linked/handbook", excerpt: "Accounts lock after five failed attempts." })).toBeNull();
    expect(outsideReadHolding(items, [line])).toBe(items[0]);
  });
});
