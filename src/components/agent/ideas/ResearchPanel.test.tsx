// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/react";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChanges, ScratchDocument, attachRange } from "../../editor/AgentChanges";
import { serializeDocument } from "../../../lib/agent/documentTools";
import type { IdeaEntry } from "../../../lib/agent/ideas/sources";
import type { Source } from "../../../lib/agent/ideas/types";
import { ResearchPanel, type ResearchDraft } from "./ResearchPanel";
import { assignmentPath, modelName } from "./ResearchRoles";

const state = vi.hoisted(() => ({
  investigate: vi.fn(), invoke: vi.fn(), getWorkspaceProfile: vi.fn(), handoff: vi.fn(), close: vi.fn(),
  status: { status: "ready" }, engineRoomStatus: { status: "ready", webSearch: true },
  models: [{ id: "writer", label: "Writer" }, { id: "er:open", label: "Open model" }],
  model: "writer", researchModel: "writer", webAccess: true, pi: false,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: state.invoke }));
vi.mock("../../../context/AgentContext", () => ({ useAgent: () => state }));
vi.mock("../../../services/agent", async original => ({
  ...await original<typeof import("../../../services/agent")>(), getWorkspaceProfile: state.getWorkspaceProfile,
}));
vi.mock("../AgentMarkdown", () => ({ MarkdownPreview: ({ text }: { text: string }) => <p>{text}</p> }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const profile = { token: "desk", isolated: true, identity: null, projects: false, skills: false, mcp: false, computer: false, research: true };
const quote = "The pilot reviewed eight reports.";
const source: Source = { id: "page", kind: "url", title: "Pilot report", origin: "https://example.org/pilot", text: quote, capturedAt: "now" };
const original = "My unfinished paragraph is private.";
const question = "How large was the pilot?";
const draft = {
  text: JSON.stringify({ title: "Pilot", markdown: "## Findings\n\nThe pilot reviewed eight reports.",
    map: { nodes: ["Report", "Pilot"], edges: [{ from: 0, to: 1 }] },
    claims: [{ text: quote, status: "supported", reason: "Direct count.", citations: [{ quote }] }] }),
  sources: [source], failures: [],
};
const reviewed = {
  text: JSON.stringify({ checks: [{ id: "C1", citations: [{ id: "C1.1", verdict: "supports", reason: "Direct count." }] }] }),
  sources: [], failures: [],
};
const input = createRef<HTMLTextAreaElement>();
let root: Root;
let container: HTMLDivElement;
let editor: Editor;
let entries: IdeaEntry[];
let saved: Source[];
let draftRef: { current: ResearchDraft | undefined };

function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(b => b.textContent?.trim().startsWith(label));
  expect(button?.disabled, container.textContent ?? "").toBe(false);
  return act(async () => { button!.click(); });
}
function fill(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function render(noteId = "pilot") {
  return act(async () => root.render(<ResearchPanel editor={editor} folder="/invented" questionRef={input}
    key={noteId} noteId={noteId} draftRef={draftRef} profile={profile} blocked={null} visible onClose={state.close} onHandoff={state.handoff} />));
}
async function done() {
  await vi.waitFor(() => expect(container.querySelector('[role="tablist"]'), container.textContent ?? "").toBeTruthy());
}

beforeEach(async () => {
  vi.resetAllMocks();
  state.status.status = "ready";
  state.webAccess = true;
  state.pi = false;
  draftRef = { current: undefined };
  entries = [];
  saved = [{ ...source, id: "excluded", title: "Unselected", text: "Never include this passage." }];
  state.getWorkspaceProfile.mockResolvedValue(profile);
  state.invoke.mockImplementation(async (command, args) => {
    if (command === "evidence_model_status") return { installed: false, bytes: 100, progress: null };
    if (command === "agent_capture_source") return { ...source, kind: "paste", title: args.input.title,
      text: args.input.text ?? source.text, origin: args.input.url };
    if (command === "agent_local_research_models") return ["local-a", "local-b"];
    if (command === "agent_pi_research_available") return state.pi;
    if (command !== "agent_ideas") throw new Error("Unexpected " + command);
    const { action } = args;
    if (action.kind === "capture") saved = [action.source, ...saved];
    if (action.kind === "library" || action.kind === "capture") return saved;
    if (action.kind === "save") entries = [...entries, action.entry];
    return { documentId: "book", entries };
  });
  state.investigate.mockImplementation(async (_prompt, _signal, _activity, review, route) =>
    review ? reviewed : { ...draft, sources: route.web ? [source] : [] });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  editor = new Editor({ extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges], content: "<p>" + original + "</p>" });
  Object.assign(editor.storage.scratchDocument, { noteId: "pilot", title: "Private note", session: 3 });
  await render();
});
afterEach(() => {
  act(() => root.unmount());
  editor.destroy();
  container.remove();
});

it("identifies past harnesses even if the current model catalogue is empty", () => {
  expect(assignmentPath({ researcher: "agy:gemini", reviewer: "omlx:qwen", web: false })).toBe("Antigravity → Direct to oMLX");
  expect(modelName([], "agy:gemini")).toBe("Antigravity · gemini");
  expect(modelName([], "omlx:qwen")).toBe("Direct to oMLX · qwen");
  expect(modelName([], "gpt")).toBe("Codex · gpt");
});

it("starts empty, accepts an explicit selection and keeps unselected library items out", async () => {
  expect(input.current?.value).toBe("");
  await act(async () => root.render(null));
  act(() => attachRange(editor, { from: 1, to: 14 }));
  await render();
  expect(input.current?.value).toBe("My unfinished");
  expect(state.investigate).not.toHaveBeenCalled();
  fill(input.current!, question);
  await click("Library");
  expect(container.textContent).toContain("Unselected");
  await click("Run research");
  await done();
  const prompt = state.investigate.mock.calls[0][0];
  expect(prompt).toContain(question);
  expect(prompt).not.toMatch(/unfinished|Never include|Private note/);
  expect(state.invoke.mock.calls.some(([name]) => name === "semantic_search")).toBe(false);
  expect(serializeDocument(editor)).toBe(original);
});

it("strips blank selection edges from a keyboard paragraph selection while preserving literal source text", async () => {
  await act(async () => root.render(null));
  act(() => {
    editor.commands.setContent("<p>Before</p><p>Seven records include &amp;nbsp; in the label.</p><p>After</p>");
    const { doc } = editor.state;
    const edge = doc.child(0).nodeSize;
    attachRange(editor, { from: edge - 1, to: edge + doc.child(1).nodeSize + 1 });
  });
  await render();
  expect(input.current!.value).toBe("Seven records include &nbsp; in the label.");
  await click("Use selection as source");
  expect(draftRef.current?.picked[0].text).toBe("Seven records include &nbsp; in the label.");
});

it("can move just the selection into the source list without sharing the rest of the note or saving to Library", async () => {
  await act(async () => root.render(null));
  act(() => attachRange(editor, { from: 1, to: 14 }));
  await render();
  const selected = "My unfinished";
  expect(input.current?.value).toBe(selected);
  await click("Connect oMLX");
  await click("Swarm");
  await click("Use selection as source");
  expect(input.current?.value).toBe("");
  expect(saved).toHaveLength(1);
  expect(container.textContent).toContain("Editor selection");
  expect(state.investigate).not.toHaveBeenCalled();
  fill(input.current!, question);
  await act(async () => root.render(null));
  await render();
  expect(input.current?.value).toBe(question);
  expect(container.textContent).toContain("Editor selection");
  mockSwarm();
  await click("Run swarm");
  await done();
  expect(entries[0].sources.map(s => s.text)).toEqual([selected]);
  expect(state.investigate.mock.calls[0][0]).toContain(selected);
  expect(JSON.stringify(state.investigate.mock.calls)).not.toMatch(/paragraph is private|Private note|Never include/);
  expect(serializeDocument(editor)).toBe(original);
});

it("keeps the writer's edits during a run and appends one cited finding as one undoable change", async () => {
  let finish!: (response: typeof draft) => void;
  state.investigate.mockImplementationOnce(async (_prompt, _signal, activity) => {
    activity("web_fetch", source);
    return new Promise(resolve => { finish = resolve; });
  });
  fill(input.current!, question);
  const researcher = container.querySelector<HTMLSelectElement>(".research-roles select")!;
  act(() => {
    researcher.value = "er:open";
    researcher.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Run research");
  await vi.waitFor(() => expect(container.textContent).toContain("example.org"));
  act(() => { editor.commands.insertContent("Added as the agents worked. "); });
  const latest = serializeDocument(editor);
  await act(async () => { finish(draft); });
  await done();
  expect(entries[0].research).toEqual({ researcher: "er:open", reviewer: "writer", web: true });
  expect(container.textContent).toContain("Run details · Engine Room → Codex");
  expect(container.textContent).toContain("Citation reviewer · Codex · Writer");
  expect(serializeDocument(editor)).toBe(latest);
  await click("Evidence");
  await click("Save source");
  expect(saved[0]).toEqual(source);
  await click("Append finding");
  expect(serializeDocument(editor)).toContain(quote);
  expect(serializeDocument(editor)).toContain("example.org/pilot");
  expect(serializeDocument(editor)).not.toContain("## Findings");
  act(() => { expect(editor.commands.undo()).toBe(true); });
  expect(serializeDocument(editor)).toBe(latest);
  expect(container.textContent).not.toContain("Appended to the note");
});

it.each([false, true])("retries a failed history save once without repeating the agents or duplicating a saved result (%s)", async lostResponse => {
  const invoke = state.invoke.getMockImplementation()!;
  let failed = false;
  state.invoke.mockImplementation(async (command, args) => {
    if (command === "agent_ideas" && args.action.kind === "save" && !failed) {
      failed = true;
      if (lostResponse) await invoke(command, args);
      throw new Error("Save interrupted");
    }
    return invoke(command, args);
  });
  fill(input.current!, question);
  await click("Run research");
  await done();
  expect(container.textContent).toContain("Save interrupted");
  expect(entries.length).toBe(lostResponse ? 1 : 0);
  await click("Retry save");
  expect(container.textContent).toContain("Saved to research history.");
  expect(entries).toHaveLength(1);
  expect(state.investigate).toHaveBeenCalledTimes(2);
});

it("saves a linked post as pasted material and reuses it for a plan without fetching it", async () => {
  state.webAccess = false;
  await render();
  fill(input.current!, question);
  await click("Attach");
  fill(container.querySelector('[aria-label="Link or source text"]')!, quote);
  fill(container.querySelector('[aria-label="Author or source title"]')!, "Demo post");
  fill(container.querySelector('[aria-label="Original source link"]')!, source.origin!);
  await click("Save & attach");
  expect(state.invoke).toHaveBeenCalledWith("agent_capture_source", { scopeToken: "desk",
    input: { kind: "clip", title: "Demo post", text: quote, url: source.origin } });
  expect(state.investigate).not.toHaveBeenCalled();
  await click("Run research");
  await done();
  await click("Implementation plan");
  expect(input.current?.value).toBe(question);
  await click("Create draft");
  await done();
  expect(entries[1]).toMatchObject({ parentId: entries[0].id, intent: "research", artifact: "plan" });
  expect(state.investigate.mock.calls[2][0]).toContain("## Findings");
  expect(state.investigate.mock.calls.every(call => !call[4].web)).toBe(true);
  await click("Draft in chat");
  expect(state.handoff.mock.calls[0][0]).toContain("(pasted text)");
  expect(state.handoff.mock.calls[0][0]).toContain(source.origin);
  expect(serializeDocument(editor)).toBe(original);
});

it("drops the previous draft on detach, and never silently retries with the writing model", async () => {
  fill(input.current!, question);
  await click("Run research");
  await done();
  await click("Decision record");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Detach Pilot report"]')!.click());
  expect(container.textContent).toContain("Removed the previous draft");
  expect(container.textContent).not.toContain("Drop draft");
  state.status.status = "signed_out";
  await render();
  expect(container.querySelector<HTMLButtonElement>(".research-start")?.disabled).toBe(true);
  expect(state.investigate).toHaveBeenCalledTimes(2);
});

it("connects locally on request, keeps both roles local and permits a deliberate mixed assignment", async () => {
  expect(state.invoke).not.toHaveBeenCalledWith("agent_local_research_models", expect.anything());
  await click("Connect oMLX");
  expect(state.invoke).toHaveBeenCalledWith("agent_local_research_models", { scopeToken: profile.token });
  expect(container.textContent).toContain("Attached sources only");
  expect(container.querySelector('input[type=checkbox]')).toBeNull();
  fill(input.current!, question);
  await click("Attach");
  fill(container.querySelector('[aria-label="Link or source text"]')!, quote);
  fill(container.querySelector('[aria-label="Author or source title"]')!, "Pilot");
  fill(container.querySelector('[aria-label="Original source link"]')!, source.origin!);
  await click("Save & attach");
  expect(container.textContent).toContain("Both agents use oMLX");
  const reviewer = container.querySelectorAll<HTMLSelectElement>(".research-roles select")[1];
  const change = (id: string) => act(() => {
    reviewer.value = id;
    reviewer.dispatchEvent(new Event("change", { bubbles: true }));
  });
  change("writer");
  expect(container.textContent).toContain("hosted reviewer");
  change("omlx:local-b");
  await click("Run research");
  await done();
  expect(entries[0].research).toEqual({ researcher: "omlx:local-a", reviewer: "omlx:local-b", web: false });
  expect(container.textContent).toContain("Run details · Direct to oMLX");
  expect(container.textContent).toContain("Citation reviewer · Direct to oMLX · local-b");
  expect(state.investigate.mock.calls.map(call => call[4])).toEqual([
    { model: "omlx:local-a", web: false }, { model: "omlx:local-b", web: false },
  ]);
  expect(entries[0].report.claims[0].status).toBe("supported");
});

it("can use local research with no hosted sign-in even when an old hosted catalogue exists", async () => {
  const status = state.engineRoomStatus.status;
  state.engineRoomStatus.status = "signedOut";
  state.status.status = "signedOut";
  try {
    await render();
    expect(container.textContent).toContain("Connect oMLX or sign in");
    await click("Connect oMLX");
    const picks = container.querySelectorAll<HTMLSelectElement>(".research-roles select");
    for (const select of picks) expect([...select.options].map(option => option.value)).toEqual(["omlx:local-a", "omlx:local-b"]);
    fill(input.current!, question);
    await click("Library");
    await click("Unselected");
    await click("Run research");
    await done();
    expect(state.investigate.mock.calls[0][4]).toEqual({ model: "omlx:local-a", web: false });
  } finally {
    state.engineRoomStatus.status = status;
    state.status.status = "ready";
  }
});

function mockSwarm() {
  state.investigate.mockImplementation(async (_prompt, _signal, activity, review, route) => {
    if (review) return reviewed;
    if (!route.swarmId) return { ...draft, sources: [] };
    if (route.piSources) activity("search_sources");
    if (route.web) activity("web_fetch", source);
    return { text: JSON.stringify({ findings: [{ text: "Worker lead", citations: [{ quote }] }] }),
      failures: [], sources: route.web ? [source] : [] };
  });
}

it("runs Pi on only the attached text, saves worker receipts and restores the assignments on follow-up", async () => {
  mockSwarm();
  state.pi = true;
  await click("Connect oMLX");
  fill(input.current!, question);
  await click("Swarm");
  expect(container.textContent).toContain("Attach a source for workers without web access");
  await click("Use Pi for local workers");
  await click("Add worker");
  const jobs = () => [...container.querySelectorAll<HTMLSelectElement>(".research-job select")];
  expect(jobs().map(s => s.value)).toEqual(Array(4).fill("pi-omlx:local-a"));
  for (const role of ["Lead writer", "Citation reviewer"]) {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="' + role + '"]')!;
    expect(select.querySelector('[value^="pi-omlx:"]')).toBeNull();
  }
  const task = "Look for missing rows in the pilot";
  fill(container.querySelector('[aria-label="Task for worker 1"]')!, task);
  await click("Swarm");
  expect(jobs()).toHaveLength(0);
  await click("Swarm");
  expect(jobs()).toHaveLength(4);
  await click("Attach");
  fill(container.querySelector('[aria-label="Link or source text"]')!, quote);
  fill(container.querySelector('[aria-label="Author or source title"]')!, "Pilot");
  await click("Save & attach");
  expect(container.textContent).toContain("All roles run on this Mac");
  await click("Run swarm");
  await done();
  const calls = state.investigate.mock.calls;
  expect(calls.map(call => call[4].model)).toEqual([...Array(4).fill("pi-omlx:local-a"), "omlx:local-a", "omlx:local-a"]);
  expect(calls.slice(0, 4).every(call => !call[4].web && call[4].piSources.join("") === quote)).toBe(true);
  expect(JSON.stringify(calls)).not.toMatch(/unfinished|Never include|Private note/);
  expect(entries[0].research?.workers?.[0]).toEqual({ model: "pi-omlx:local-a", task });
  expect(entries[0].report.workers).toHaveLength(4);
  expect(container.textContent).toContain("Worker notes · 4 of 4 finished");
  expect(container.textContent).toContain("Attachments only · 1 search");
  expect(container.textContent).toContain("Run details · Pi via oMLX + Direct to oMLX");
  expect(serializeDocument(editor)).toBe(original);
  await click("Follow up");
  expect(jobs().map(s => s.value)).toEqual(Array(4).fill("pi-omlx:local-a"));
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Task for worker 1"]')!.value).toBe(task);
  state.pi = false;
  await click("Refresh oMLX");
  expect(container.textContent).toContain("Choose a connected model for each role.");
  expect(container.querySelector<HTMLButtonElement>(".research-start")!.disabled).toBe(true);
  expect(calls).toHaveLength(6);
});

it("only offers DeepSeek Flash when connected and routes every role explicitly", async () => {
  mockSwarm();
  fill(input.current!, question);
  await click("Swarm");
  expect(container.textContent).not.toContain("All on DeepSeek Flash");
  const model = "er:deepseek-v4p1-flash";
  state.models.push({ id: model, label: "DeepSeek Flash" });
  try {
    await render();
    await click("All on DeepSeek Flash");
    expect(container.textContent).toContain("All roles use hosted models.");
    expect(container.textContent).toContain("Hosted workers can search the web.");
    await click("Run swarm");
    await done();
    expect(state.investigate.mock.calls.map(call => call[4].model)).toEqual(Array(5).fill(model));
    expect(state.investigate.mock.calls.map(call => call[4].web)).toEqual([true, true, true, false, false]);
    expect(entries[0].report.workers).toHaveLength(3);
    await click("Follow up");
    expect(container.textContent).toContain("No web search.");
    await click("Connect oMLX");
    await click("All on DeepSeek Flash");
    await click("All local");
    expect(container.textContent).toContain("All roles run on this Mac.");
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  } finally {
    state.models.pop();
  }
});

it("resumes an unfinished assignment on this note without carrying its instructions to a new note", async () => {
  await click("Connect oMLX");
  fill(input.current!, question);
  await click("Swarm");
  const task = "Private task for this document only";
  fill(container.querySelector('[aria-label="Task for worker 1"]')!, task);
  await act(async () => root.render(null));
  await render();
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Task for worker 1"]')!.value).toBe(task);
  await render("other-note");
  expect(input.current?.value).toBe("");
  expect(container.querySelector(".research-job")).toBeNull();
  expect(draftRef.current?.assignment?.workers).toBeUndefined();
  expect(draftRef.current?.assignment?.researcher).toBe("omlx:local-a");
});

it("stops every active and queued worker and ignores late replies", async () => {
  const pending: ((reply: typeof draft) => void)[] = [];
  state.investigate.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  fill(input.current!, question);
  await click("Swarm");
  await click("Add worker");
  await click("Run swarm");
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  expect(container.textContent).toContain("3 working · 1 queued");
  await click("Stop research");
  expect(state.investigate.mock.calls.every(call => call[1].aborted)).toBe(true);
  await act(async () => pending.forEach(resolve => resolve(draft)));
  expect(state.investigate).toHaveBeenCalledTimes(3);
  expect(entries).toEqual([]);
  expect(input.current?.value).toBe(question);
  expect(container.textContent).toContain("Research stopped.");
});

it("discards late results on Stop and refuses an append after the workspace changes", async () => {
  let finish!: (response: typeof draft) => void;
  state.investigate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fill(input.current!, question);
  await click("Run research");
  await vi.waitFor(() => expect(finish).toBeDefined());
  await click("Stop research");
  await act(async () => finish(draft));
  expect(entries).toHaveLength(0);
  expect(input.current?.value).toBe(question);
  await click("Run research");
  await done();
  state.getWorkspaceProfile.mockResolvedValue({ ...profile, token: "another" });
  await click("Append report");
  expect(container.textContent).toContain("workspace changed");
  expect(serializeDocument(editor)).toBe(original);
});
