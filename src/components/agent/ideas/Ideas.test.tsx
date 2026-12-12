// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChanges, ScratchDocument } from "../../editor/AgentChanges";
import { serializeDocument } from "../../../lib/agent/documentTools";
import type { IdeaEntry } from "../../../lib/agent/ideas/sources";
import { Ideas } from "./Ideas";

const check = { text: JSON.stringify({ checks: [{ id: "C1", covered: true,
  citations: [{ id: "C1.1", verdict: "supports", reason: "The source states this directly." }] }] }),
  sources: [], failures: [] };
const state = vi.hoisted(() => ({
  investigate: vi.fn(), invoke: vi.fn(), getWorkspaceProfile: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: state.invoke }));
vi.mock("../../../context/AgentContext", () => ({ useAgent: () => state }));
vi.mock("../../../services/agent", () => ({ getWorkspaceProfile: state.getWorkspaceProfile, errorMessage: String }));
vi.mock("../AgentMarkdown", () => ({ MarkdownPreview: ({ text }: { text: string }) => <p>{text}</p> }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const profile = { token: "one", isolated: true, identity: null, projects: false, skills: false, mcp: false, computer: false, research: false };
let root: Root;
let editor: Editor;
let container: HTMLDivElement;
let entries: IdeaEntry[];
let passage: string;
const close = vi.fn();
const handoff = vi.fn();
const original = "Will ownership reduce review time?";
const quote = "The median was 18 minutes. A & B [team] *flag*.";
const source = { id: "baseline", kind: "note", origin: "metrics", title: "Review time", capturedAt: "today", text: quote };
const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
const click = async (label: string) => {
  await vi.waitFor(() => expect(button(label)?.disabled, container.textContent ?? "").toBe(false));
  await act(async () => { button(label)!.click(); });
  await vi.waitFor(() => expect(button("Stop")).toBeUndefined());
};

function fillLocal(id: string, value: string) {
  const field = container.querySelector<HTMLTextAreaElement>("#local-" + id)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps a local check out of the provider, library, editor and saved Ideas", async () => {
  state.investigate.mockClear();
  const saved = JSON.stringify(entries);
  state.invoke.mockClear().mockImplementation(async command => {
    if (command === "evidence_model_status") return { installed: true, bytes: 100, progress: null };
    if (command === "evidence_check") return ["unknown"];
    return [];
  });
  await click("Local check");
  expect(button("Develop")).toBeUndefined();
  fillLocal("claim", "The review happened.");
  fillLocal("passage", "A review was requested.");
  await click("Check locally");
  expect(container.textContent).toContain("Not established");
  expect(state.invoke).toHaveBeenCalledWith("evidence_check", {
    token: profile.token, pairs: [{ claim: "The review happened.", passage: "A review was requested." }],
  });
  fillLocal("passage", "The request was withdrawn.");
  expect(container.textContent).not.toContain("Not established");
  await click("‹ Ideas");
  expect(container.textContent).not.toContain("The review happened.");
  expect(container.querySelector<HTMLTextAreaElement>("#idea-input")?.value).toBe(original);
  expect(state.investigate).not.toHaveBeenCalled();
  expect(JSON.stringify(entries)).toBe(saved);
  expect(serializeDocument(editor)).toBe(original);
  expect(JSON.stringify(state.invoke.mock.calls.filter(([cmd]) => cmd !== "evidence_check"))).not.toContain("The review happened.");
});

it("discards a late local verdict after an edit and never retries on the selected provider", async () => {
  let finish!: (v: string[]) => void;
  state.investigate.mockClear();
  state.invoke.mockImplementation(async command => {
    if (command === "evidence_model_status") return { installed: true, bytes: 100, progress: null };
    if (command === "evidence_check") return new Promise<string[]>(resolve => { finish = resolve; });
    return [];
  });
  await click("Local check");
  fillLocal("passage", "The auditor reviewed the sample.");
  act(() => button("Check locally")!.click());
  fillLocal("claim", "The auditor reviewed every item.");
  await act(async () => { finish(["supports"]); });
  expect(container.textContent).not.toContain("Appears supported");
  state.invoke.mockRejectedValueOnce("Evidence model unavailable");
  await click("Check locally");
  expect(container.textContent).toContain("Evidence model unavailable");
  expect(state.investigate).not.toHaveBeenCalled();
});
async function mount() {
  await act(async () => {
    root.render(<Ideas editor={editor} noteId="pilot" profile={profile} folder="/work"
      captureFirst={false} onClose={close} onHandoff={handoff} blocked={null} />);
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  passage = quote;
  entries = [];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  editor = new Editor({ extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges], content: "<p>" + original + "</p>" });
  Object.assign(editor.storage.scratchDocument, { noteId: "pilot", title: "Pilot", session: 3 });
  state.getWorkspaceProfile.mockResolvedValue(profile);
  state.invoke.mockImplementation(async (command, args) => {
    if (command === "evidence_model_status") return { installed: false, bytes: 878832551, progress: null };
    if (command === "resolve_note_references") {
      return [{ ...args.tokens[0], source: "note", title: "Review time", startLine: 1, endLine: 1, totalLines: 1, exactExcerpt: "1: " + passage }];
    }
    if (command !== "agent_ideas" || args.action.kind === "library") return [];
    if (args.action.kind === "save") entries = [...entries, args.action.entry];
    return { documentId: "doc", entries };
  });
  state.investigate.mockResolvedValueOnce({
    text: JSON.stringify({ title: "Decision", markdown: "## Pilot\n\nMeasure review time.",
      map: { nodes: ["Pilot", "Timing"], edges: [{ from: 0, to: 1 }] },
      claims: [{ text: "The median was 18 minutes.", status: "supported", reason: "Recorded at intake.", citations: [{ quote }] }] }),
    sources: [source], failures: [],
  }).mockResolvedValueOnce({ text: '{"revisions":[]}', sources: [], failures: [] }).mockResolvedValue(check);
  await mount();
  await click("Develop");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  editor.destroy();
});

it("persists the draft separately, then inserts the design, map and quotes as one undoable change", async () => {
  expect(entries).toHaveLength(1);
  expect(state.investigate.mock.calls[2][3]).toBe(true);
  expect(entries[0].report.claims[0].citations[0].review?.verdict).toBe("supports");
  expect(serializeDocument(editor)).toBe(original);
  await act(async () => root.render(null));
  await mount();
  await click("Insert into note");
  expect(close, container.textContent ?? "").toHaveBeenCalledOnce();
  const inserted = serializeDocument(editor);
  expect(inserted).toContain(original);
  expect(inserted).toContain("Measure review time.");
  expect(inserted).toContain("flowchart TD");
  expect(inserted).toContain("The median was 18 minutes.");
  expect(inserted).toContain("The source states this directly.");
  expect(editor.getText()).toContain("“" + quote + "”");
  act(() => { expect(editor.commands.undo()).toBe(true); });
  expect(serializeDocument(editor)).toBe(original);
});

it("withholds a supported claim in the saved review when the local check disagrees", async () => {
  const baseInvoke = state.invoke.getMockImplementation()!;
  state.invoke.mockImplementation(async (command, args) => {
    if (command === "evidence_model_status") return { installed: true, bytes: 878832551, progress: null };
    if (command === "evidence_check") return ["unknown"];
    return baseInvoke(command, args);
  });
  state.investigate.mockResolvedValueOnce({
    text: JSON.stringify({ markdown: "Compare the median.", claims: entries[0].report.claims }),
    sources: [], failures: [],
  });
  await click("Verify");
  expect(state.invoke).toHaveBeenCalledWith("evidence_check", {
    token: profile.token, pairs: [{ claim: "The median was 18 minutes.", passage: quote }],
  });
  expect(entries[1].report.claims[0]).toMatchObject({
    status: "unsupported", citations: [{ quote, review: { verdict: "inconclusive" } }],
  });
  expect(entries[0].report.claims[0].status).toBe("supported");
});

it("rechecks a passage that changed after the preview, just before inserting", async () => {
  passage = "The median was 24 minutes.";
  await click("Insert into note");
  expect(serializeDocument(editor)).toBe(original);
  expect(container.textContent).toContain("Changed or missing");
  expect(button("Insert into note")).toBeUndefined();
  expect(close).not.toHaveBeenCalled();
});

it("rejects a new workspace even when the other note has identical text", async () => {
  state.getWorkspaceProfile.mockResolvedValueOnce({ ...profile, token: "two" });
  await click("Insert into note");
  expect(serializeDocument(editor)).toBe(original);
  expect(container.textContent).toContain("The workspace changed");
});

it("drafts an experiment handoff without executing anything or including the private source list", async () => {
  const format = container.querySelector<HTMLSelectElement>('[aria-label="Document type"]')!;
  act(() => {
    format.value = "experiment";
    format.dispatchEvent(new Event("change", { bubbles: true }));
  });
  state.investigate.mockResolvedValueOnce({ text: '{"markdown":"Compare randomized samples."}', sources: [], failures: [] });
  await click("Explore");
  await click("Draft experiment handoff in chat");
  expect(handoff).toHaveBeenCalledOnce();
  expect(handoff.mock.calls[0][0]).toContain("Compare randomized samples.");
  expect(handoff.mock.calls[0][0]).not.toContain(quote);
  expect(serializeDocument(editor)).toBe(original);
  expect(state.investigate.mock.calls.filter(call => !call[3])).toHaveLength(3);
});

it("brings the original design and the review question to the answer turn", async () => {
  state.investigate.mockResolvedValueOnce({ text: '{"question":"How will you account for selection bias?"}', sources: [], failures: [] });
  await click("Defend");
  expect(entries[1].parentId).toBe(entries[0].id);
  const field = container.querySelector<HTMLTextAreaElement>('[aria-label="Direction or answer"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Randomize reports.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  state.investigate.mockResolvedValueOnce({ text: '{"markdown":"Measure both cohorts."}', sources: [], failures: [] });
  await click("Answer");
  const prompt = state.investigate.mock.calls.find(call => call[0].includes("Evaluate the user"))![0];
  expect(prompt).toContain("Measure review time.");
  expect(prompt).toContain("How will you account for selection bias?");
  expect(prompt).toContain("Randomize reports.");
  expect(entries[2].direction).toBe("Randomize reports.");
  expect(entries[2].report.claims[0].citations).toMatchObject([{ sourceId: source.id, quote, review: { verdict: "supports" } }]);
});

it("previews a relevant passage deep in a page and keeps its link through a revision and insertion", async () => {
  const rule = "Review time includes time waiting for ownership.";
  const page = { ...source, id: "url-123", kind: "url" as const, origin: "https://example.com/metrics",
    text: "Unrelated opening. ".repeat(5555) + "\n## Review time\n" + rule };
  state.invoke.mockImplementation(async (command, args) => {
    if (command === "evidence_model_status") return { installed: false, bytes: 878832551, progress: null };
    if (command !== "agent_ideas") return [];
    if (args.action.kind === "library") return [page];
    if (args.action.kind === "save") entries = [...entries, args.action.entry];
    return { documentId: "doc", entries };
  });
  entries = [];
  await act(async () => root.render(null));
  await mount();
  await act(async () => { button("+ Sources (1)")!.click(); });
  await act(async () => { container.querySelector("summary")!.click(); });
  await vi.waitFor(() => expect(container.textContent).toContain(rule));
  state.investigate.mockImplementationOnce(async prompt => {
    const input = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    return { text: JSON.stringify({ markdown: "Include waiting time.", claims: [
      { text: "Waiting counts.", status: "supported", reason: "The definition covers waiting.",
        citations: [{ sourceId: input.sources[0].citationId, quote: rule }] },
    ] }), sources: [], failures: [] };
  }).mockResolvedValueOnce(check).mockResolvedValueOnce(check)
    .mockResolvedValueOnce({ text: '{"markdown":"Count the wait.","claims":[]}', sources: [], failures: [] });
  await click("Explore");
  const reviews = state.investigate.mock.calls.slice(-2);
  expect(reviews.every(call => call[3] && call[0].includes(rule))).toBe(true);
  expect(reviews[0][0]).not.toContain("Unrelated opening.");
  expect(reviews[1][0]).toContain("Unrelated opening.");
  await click("Revisit");
  expect(entries[1].report.claims[0].citations).toMatchObject([{ sourceId: page.id, quote: rule, review: { verdict: "supports" } }]);
  await click("Insert into note");
  expect(editor.getText()).toContain(rule);
  expect(serializeDocument(editor)).toContain(page.origin);
});

it("flags local changes on a watch without sending another model request", async () => {
  vi.useFakeTimers();
  try {
    const watch = container.querySelector<HTMLInputElement>('[title*="five minutes"] input')!;
    act(() => watch.click());
    passage = "Later results changed the recommendation.";
    await act(async () => { await vi.advanceTimersByTimeAsync(300_300); });
    expect(container.textContent).toContain("Changed or missing");
    expect(button("Insert into note")).toBeUndefined();
    expect(state.investigate).toHaveBeenCalledTimes(3);
    act(() => watch.click());
  } finally {
    vi.useRealTimers();
  }
});
