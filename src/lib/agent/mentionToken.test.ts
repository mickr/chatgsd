import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../../context/AgentContext";
import type { ResolvedReference, SemanticMatch } from "../../services/semantic";
import { outsideReadHolding, readHolding } from "./citations";
import { CONTEXT_READ, attachedBrief } from "./context";
import {
  mentionQuery,
  pickMention,
  referenceFor,
  resolvedReferencesToContext,
  stripMentionTrigger,
  unverifiedReferenceAttached,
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

  it("ignores email addresses and an @ the writer dismissed", () => {
    expect(mentionQuery("mail me@example.com", 19, null)).toBeNull();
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

describe("picking a reference pill without leaving @[...] text in the draft", () => {
  it("strips the typed @query cleanly and records the reference pill", () => {
    const text = "Compare @sign in with this";
    const trigger = mentionQuery(text, 16, null)!;
    const picked = pickMention(text, trigger, match(), []);
    expect(picked.text).toBe("Compare with this");
    expect(picked.caret).toBe("Compare ".length);
    expect(picked.mentions).toEqual([{
      token: "@[Handbook#L12-L19]",
      docId: "work/handbook",
      title: "Handbook",
      section: "Sign-in",
      startLine: 12,
      endLine: 19,
      anchor: "## Sign-in\nEveryone authenticates with the company identity provider.",
    }]);
  });

  it("clears a standalone @query to empty text and deduplicates identical passages", () => {
    const first = pickMention("@spec", { start: 0, end: 5, query: "spec" },
      match({ docId: "project:Docs/linked/spec", source: "project", projectName: "Docs", title: "Spec [draft] #2", startLine: 4, endLine: 4 }), []);
    expect(first.text).toBe("");
    expect(first.caret).toBe(0);
    expect(first.reference.token).toBe("@[Docs/Spec draft 2#L4]");
    const duplicate = pickMention("Check @spec", { start: 6, end: 11, query: "spec" },
      match({ docId: "project:Docs/linked/spec", source: "project", projectName: "Docs", title: "Spec [draft] #2", startLine: 4, endLine: 4 }), first.mentions);
    expect(duplicate.text).toBe("Check ");
    expect(duplicate.mentions).toHaveLength(1);
  });

  it("closes leading or double spaces when stripping an @query", () => {
    expect(stripMentionTrigger("@login check this", { start: 0, end: 6 })).toEqual({ text: "check this", caret: 0 });
    expect(stripMentionTrigger("See (@login)", { start: 5, end: 11 })).toEqual({ text: "See ()", caret: 5 });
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

  it("builds a fallback brief from the pill metadata when pre-reading fails", () => {
    const fallback = unverifiedReferenceAttached(referenceFor(match({ docId: "project:Docs/linked/spec", source: "project", projectName: "Docs" })));
    expect(fallback).toMatchObject({ kind: "document", noun: "L12–19", title: "Handbook › Sign-in", source: "Projects" });
    expect(fallback.brief).toContain("ID project:Docs/linked/spec");
    expect(fallback.brief).toContain("lines 12-19");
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
