// @vitest-environment jsdom
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/react";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChanges, ScratchDocument, attachedRange, attachRange, detachSelection } from "../../editor/AgentChanges";
import { serializeDocument } from "../../../lib/agent/documentTools";
import type { IdeaEntry } from "../../../lib/agent/ideas/sources";
import type { Source } from "../../../lib/agent/ideas/types";
import { ChatSources, useReportDraft } from "./ChatSources";
import { ReportPanel } from "./ReportPanel";
import { selectionText } from "./reportDocument";
import { useChatResearch } from "./useChatResearch";
import { assignmentPath, modelName } from "./ResearchRoles";

const state = vi.hoisted(() => ({
  conversation: { items: [] as { type: string; researchId: string }[], runId: null },
  setResearchActive: vi.fn(), prepareCompanionMessage: vi.fn(), recordResearch: vi.fn(),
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
let draftState: ReturnType<typeof useReportDraft>;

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
// Exercise both real views and the real investigation lifecycle in isolation.
// AgentPanel tests cover shortcuts, provider availability and dispatch.
function Reports({ noteId }: { noteId: string }) {
  const doc = { editor, folder: "/invented", noteId, profile };
  const [open, setOpen] = useState<string>();
  const [text, setText] = useState<Record<string, string>>({});
  const question = text[noteId] ?? "";
  const compose = (value: string) => setText(old => ({ ...old, [noteId]: value }));
  const chat = useChatResearch(doc, setOpen);
  draftState = useReportDraft(doc);
  if (open !== undefined) return <ReportPanel doc={doc} chat={chat} visible initialId={open}
    onClose={() => setOpen(undefined)} compose={(options, text) => {
      draftState.setOptions(options);
      setOpen(undefined);
      compose(text ?? "");
      if (text) state.handoff(text);
    }} />;
  const latest = chat.entries[chat.entries.length - 1];
  return <>
    <textarea ref={input} aria-label="Message agent" value={question} onChange={e => compose(e.target.value)} />
    <ChatSources doc={doc} draft={{ ...draftState, menu: "sources" }} selection={!!attachedRange(editor)}
      references={0} question={question} disabled={chat.busy} onHistory={() => setOpen("")} />
    <button onClick={() => void chat.run({ ...draftState.options, question })} disabled={chat.busy}>Send</button>
    {chat.busy && <button onClick={chat.stop}>Stop agent</button>}
    {chat.status}
    {!chat.busy && !chat.pending && latest && chat.view(latest.id, state.recordResearch.mock.lastCall?.[2] ?? "", "test-message")}
  </>;
}
function render(noteId = "pilot") {
  return act(async () => root.render(<Reports noteId={noteId} />));
}
function format(value: string) {
  const select = container.querySelector<HTMLSelectElement>('[aria-label="Report format"]')!;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function done() {
  await vi.waitFor(() => expect(container.textContent).toContain("Open report"));
  await click("Open report");
  await vi.waitFor(() => expect(container.querySelector('[role="tablist"]'), container.textContent ?? "").toBeTruthy());
}

beforeEach(async () => {
  vi.resetAllMocks();
  state.conversation.items = [];
  state.status.status = "ready";
  state.webAccess = true;
  state.pi = false;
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
  expect(input.current?.value).toBe("");
  expect(container.textContent).toContain("Selected passage");
  act(() => detachSelection(editor));
  await render();
  expect(state.investigate).not.toHaveBeenCalled();
  fill(input.current!, question);
  await click("Library");
  expect(container.textContent).toContain("Unselected");
  await click("Send");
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
  expect(selectionText(editor)).toBe("Seven records include &nbsp; in the label.");
  fill(input.current!, question);
  await click("Send");
  await done();
  expect(entries[0].sources[0].text).toBe("Seven records include &nbsp; in the label.");
});

it("can move just the selection into the source list without sharing the rest of the note or saving to Library", async () => {
  await act(async () => root.render(null));
  act(() => attachRange(editor, { from: 1, to: 14 }));
  await render();
  const selected = "My unfinished";
  expect(selectionText(editor)).toBe(selected);
  await click("Connect oMLX");
  await click("Swarm");
  expect(input.current?.value).toBe("");
  expect(saved).toHaveLength(1);
  expect(container.textContent).toContain("Selected passage");
  expect(state.investigate).not.toHaveBeenCalled();
  fill(input.current!, question);
  await render();
  expect(input.current?.value).toBe(question);
  expect(container.textContent).toContain("Selected passage");
  mockSwarm();
  await click("Send");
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
  await click("Send");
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
  expect(container.textContent).not.toContain("Append finding with citations");
  await click("Append supported findings");
  await vi.waitFor(() => expect(container.textContent).toContain("Added to the draft"));
  expect(serializeDocument(editor)).toContain(quote);
  expect(serializeDocument(editor)).toContain("example.org/pilot");
  expect(serializeDocument(editor)).not.toContain("## Findings");
  act(() => { expect(editor.commands.undo()).toBe(true); });
  expect(serializeDocument(editor)).toBe(latest);
  expect(container.textContent).not.toContain("Added to the draft");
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
  await click("Send");
  await vi.waitFor(() => expect(container.textContent).toContain("Save interrupted"));
  expect(entries.length).toBe(lostResponse ? 1 : 0);
  await click("Retry save");
  await done();
  expect(container.textContent).not.toContain("Save interrupted");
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
  await click("Send");
  await done();
  await click("Follow up");
  format("plan");
  fill(input.current!, "Turn that into an implementation plan.");
  await click("Send");
  await done();
  expect(entries[1]).toMatchObject({ parentId: entries[0].id, intent: "research", artifact: "plan" });
  expect(state.investigate.mock.calls[2][0]).toContain("## Findings");
  expect(state.investigate.mock.calls.every(call => !call[4].web)).toBe(true);
  await click("Revise in chat");
  expect(state.handoff.mock.calls[0][0]).toContain("(pasted text)");
  expect(state.handoff.mock.calls[0][0]).toContain(source.origin);
  expect(serializeDocument(editor)).toBe(original);
});

it("drops the previous draft on detach, and never silently retries with the writing model", async () => {
  fill(input.current!, question);
  await click("Send");
  await done();
  await click("Follow up");
  format("decision");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Detach Pilot report"]')!.click());
  expect(container.textContent).toContain("Removed the previous report");
  expect(draftState.options.parent).toBeUndefined();
  state.status.status = "signed_out";
  await render();
  expect(container.textContent).toContain("Choose a connected model for each role.");
  expect(state.investigate).toHaveBeenCalledTimes(2);
});

it("connects locally on request, keeps both roles local and permits a deliberate mixed assignment", async () => {
  expect(state.invoke).not.toHaveBeenCalledWith("agent_local_research_models", expect.anything());
  await click("Connect oMLX");
  expect(state.invoke).toHaveBeenCalledWith("agent_local_research_models", { scopeToken: profile.token });
  expect(container.textContent).toContain("Web off");
  expect(container.querySelector(".research-web input")).toBeNull();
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
  await click("Send");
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
    await click("Send");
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
  await click("Send");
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
  expect(draftState.options.route?.workers?.[0].model).toBe("pi-omlx:local-a");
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
    await click("Send");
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
    expect(container.querySelector(".research-web input")).toBeNull();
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
  await render("other-note");
  await render();
  expect(input.current?.value).toBe(question);
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Task for worker 1"]')!.value).toBe(task);
  await render("other-note");
  expect(input.current?.value).toBe("");
  expect(container.querySelector(".research-job")).toBeNull();
  expect(draftState.options.route).toBeUndefined();
  expect(draftState.local[0].id).toBe("omlx:local-a");
});

it("stops every active and queued worker and ignores late replies", async () => {
  const pending: ((reply: typeof draft) => void)[] = [];
  state.investigate.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  fill(input.current!, question);
  await click("Swarm");
  await click("Add worker");
  await click("Send");
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  expect(container.textContent).toContain("3 working · 1 queued");
  await click("Stop agent");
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
  await click("Send");
  await vi.waitFor(() => expect(finish).toBeDefined());
  await click("Stop agent");
  await act(async () => finish(draft));
  expect(entries).toHaveLength(0);
  expect(input.current?.value).toBe(question);
  await click("Send");
  await done();
  state.getWorkspaceProfile.mockResolvedValue({ ...profile, token: "another" });
  await click("Append report");
  await vi.waitFor(() => expect(container.textContent).toContain("workspace or document changed"));
  expect(serializeDocument(editor)).toBe(original);
});

function ChatTest() {
  const chat = useChatResearch({ noteId: "pilot", folder: "/invented", editor, profile }, state.handoff);
  return <>
    <button onClick={() => chat.submit("Research " + question, [])}>Search in chat</button>
    <button onClick={() => chat.submit("What did source 1 say?", [])}>Reuse</button>
    <button onClick={chat.stop}>Stop search</button>
    {chat.status}
    {entries[0] && chat.view(entries[0].id, state.recordResearch.mock.calls[0]?.[2] ?? "", "message-id")}
  </>;
}

it("saves checked findings, reuses their exact passages and opens the matching report", async () => {
  await act(async () => root.render(<ChatTest />));
  await click("Search in chat");
  await vi.waitFor(() => expect(state.recordResearch).toHaveBeenCalledOnce());
  const entry = entries[0];
  expect(state.recordResearch).toHaveBeenCalledWith("pilot", "Research " + question, expect.stringContaining("[1]"), entry.id);
  expect(state.investigate.mock.calls[0][0]).not.toContain(original);
  state.conversation.items = [{ type: "text", researchId: entry.id }];
  await act(async () => root.render(<ChatTest />));
  await click("[1]");
  expect(container.querySelector("details[open] blockquote")?.textContent).toBe(quote);
  const calls = state.investigate.mock.calls.length;
  await click("Reuse");
  expect(state.recordResearch).toHaveBeenLastCalledWith("pilot", "What did source 1 say?", "“" + quote + "”", entry.id);
  expect(state.investigate.mock.calls).toHaveLength(calls);
  await click("Open report");
  expect(state.handoff).toHaveBeenCalledWith(entry.id);
  expect(serializeDocument(editor)).toBe(original);
});

it("stops a chat investigation without falling through to a broader search", async () => {
  state.investigate.mockImplementation((_prompt, signal: AbortSignal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  await act(async () => root.render(<ChatTest />));
  await click("Search in chat");
  await vi.waitFor(() => expect(state.investigate).toHaveBeenCalledOnce());
  await click("Stop search");
  expect(state.investigate.mock.calls[0][1].aborted).toBe(true);
  expect(entries).toHaveLength(0);
  expect(state.recordResearch).not.toHaveBeenCalled();
  expect(state.setResearchActive).toHaveBeenLastCalledWith(false);
});

it("leaves the note and assignments alone when web research is unavailable", async () => {
  state.webAccess = false;
  await act(async () => root.render(<ChatTest />));
  await click("Search in chat");
  expect(container.textContent).toContain("Web research is off");
  expect(state.investigate).not.toHaveBeenCalled();
  expect(state.recordResearch).not.toHaveBeenCalled();
});
let api: ReturnType<typeof useChatResearch>;
function ReportChat() {
  api = useChatResearch({ noteId: "pilot", folder: "/invented", editor, profile }, state.handoff);
  const latest = entries[entries.length - 1];
  return (
    <>
      {api.status}
      {latest && api.view(latest.id, state.recordResearch.mock.lastCall?.[2] ?? "", "message-id")}
    </>
  );
}
async function chatWithCheckedDraft() {
  editor.commands.setContent("<p>" + quote + "</p>");
  await act(async () => root.render(<ReportChat />));
  await act(async () => {
    await api.run({ question: "Research this draft only. How large was the pilot?" });
  });
  expect(entries).toHaveLength(1);
  expect(entries[0].sources[0].kind).toBe("paste");
  expect(entries[0].sources[0].title).toBe("Current draft snapshot");
  expect(state.recordResearch).toHaveBeenCalledWith(
    "pilot",
    expect.any(String),
    expect.stringContaining("[1]"),
    entries[0].id,
  );
  state.conversation.items = [{ type: "text", researchId: entries[0].id }];
  await act(async () => root.render(<ReportChat />));
}


it("invalid source zero is handled without throwing", async () => {
  await chatWithCheckedDraft();
  await act(async () => { await api.submit("What did source 0 say?", []); });
  expect(container.textContent).toContain("no checked passage");
});

it("a request to edit from an existing source is not consumed by the quote shortcut", async () => {
  await chatWithCheckedDraft();
  let intercepted;
  await act(async () => {
    intercepted = api.submit("Replace the opening with a quote from source 1.", []);
  });
  expect(intercepted).toBeNull();
});

it("a comparison of two checked sources cannot return only the first quote", async () => {
  const otherQuote = "The pilot reviewed three reports.";
  const other = {
    ...source,
    origin: "https://example.org/summary",
    title: "Summary",
    id: "summary",
    text: otherQuote,
  };
  const report = JSON.parse(draft.text);
  report.claims.push({ ...report.claims[0], text: otherQuote, citations: [{ quote: otherQuote }] });
  const review = JSON.parse(reviewed.text);
  review.checks.push({ id: "C2", citations: [{ id: "C2.1", verdict: "supports", reason: "Direct count." }] });
  state.investigate.mockImplementation(async (_prompt, _signal, _activity, isReview) =>
    isReview
      ? { ...reviewed, text: JSON.stringify(review) }
      : { ...draft, text: JSON.stringify(report), sources: [source, other] },
  );
  await act(async () => root.render(<ReportChat />));
  await act(async () => {
    await api.run({ question: "Research the pilot sample size." });
  });
  expect(entries[0].sources.length).toBe(2);
  expect(state.recordResearch.mock.lastCall?.[2]).toContain("[2]");
  state.conversation.items = [{ type: "text", researchId: entries[0].id }];
  await act(async () => root.render(<ReportChat />));
  state.recordResearch.mockClear();
  await act(async () => {
    expect(api.submit("What did source 1 and source 2 disagree on?", [])).toBeNull();
  });
  expect(state.recordResearch.mock.lastCall?.[2]).not.toBe("“" + quote + "”");
});

it("retrieves a single source when the writer asks to see it", async () => {
  await chatWithCheckedDraft();
  state.recordResearch.mockClear();
  await act(async () => {
    expect(await api.submit("What did source 1 say?", [])).toBe("completed");
  });
  expect(state.recordResearch.mock.lastCall?.[2]).toBe("“" + quote + "”");
});

it("completed chat research survives a history save failure", async () => {
  const normal = state.invoke.getMockImplementation()!;
  state.invoke.mockImplementation(async (command, args) => {
    if (command === "agent_ideas" && args.action.kind === "save") throw new Error("Simulated history save failure");
    return normal(command, args);
  });
  await act(async () => root.render(<ReportChat />));
  await act(async () => {
    await api.run({ question: "Research " + question });
  });
  expect(state.investigate).toHaveBeenCalled();
  expect(container.textContent).toContain("Simulated history save failure");
  expect(container.textContent).toContain(quote);
});

it.each([
  ["Research this draft. Do not use the web.", false],
  ["Research this draft. Don't use the web.", false],
  ["Research this draft. Do not search online.", false],
  ["Research this draft. Don’t browse.", false],
  ["Research this draft without the web.", false],
  ["Research this draft and check the web.", true],
] as const)("respects source choice in %s", async (question, web) => {
  editor.commands.setContent("<p>" + quote + "</p>");
  await act(async () => root.render(<ReportChat />));
  await act(async () => {
    await api.run({ question });
  });
  expect(state.investigate).toHaveBeenCalled();
  const [prompt, , , , route] = state.investigate.mock.calls[0];
  expect.soft(route.web).toBe(web);
  expect.soft(prompt.includes("Use the available public research or search tool")).toBe(web);
});

it("develops an idea from the question alone when the note is empty", async () => {
  editor.commands.clearContent();
  await act(async () => root.render(<ReportChat />));
  state.investigate.mockResolvedValueOnce({ ...draft, sources: [] });
  await act(async () => {
    await api.submit("Develop this idea: compare the two pilot teams.", []);
  });
  expect(entries[0], container.textContent ?? "").toMatchObject({ intent: "develop", draftSource: "none", sources: [] });
  expect(state.investigate.mock.calls[0][4].web).toBe(false);
});

it.each([false, true])("inserts only a complete chat proposal with no hidden sections (longer report %s)", async longer => {
  const body = "Compare wait times across both teams.";
  const hidden = "## Limitations\n\nUse matched groups.";
  const markdown = "## Pilot\n\n" + body + (longer ? "\n\n" + hidden : "");
  state.investigate.mockResolvedValueOnce({ ...draft, sources: [], text: JSON.stringify({
    title: "Pilot", markdown, claims: [], gaps: ["Check the dates."],
  }) });
  await act(async () => root.render(<ReportChat />));
  await act(async () => { await api.submit("Develop this idea. Test the pilot.", []); });
  expect(container.textContent).toContain(body);
  if (longer) {
    expect(container.textContent).not.toContain("Insert proposal");
    expect(container.textContent).toContain("Open report");
    return;
  }
  await click("Insert proposal");
  await vi.waitFor(() => expect(container.textContent).toContain("Added to the draft"));
  expect(serializeDocument(editor)).toBe(original + "\n\n" + body);
  act(() => { expect(editor.commands.undo()).toBe(true); });
  expect(serializeDocument(editor)).toBe(original);
});

it.each(["Research using only the selected passage.", "Only use my selection. When did Support join?"])(
  "asks for a missing selection before any research in %s", async prompt => {
    await act(async () => root.render(<ReportChat />));
    await act(async () => {
      expect(await api.submit(prompt, [])).toBe("failed");
    });
    expect(state.investigate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Select the passage");
  },
);

it("keeps an explicitly offline assignment offline after a new prompt", async () => {
  await act(async () => root.render(<ReportChat />));
  await act(async () => {
    expect(await api.submit("Research the pilot on the web.", [], {
      route: { researcher: "writer", reviewer: "writer", web: false },
    })).toBe("failed");
  });
  expect(state.investigate).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Attach a source");
});

it.each([100, 3200])("preserves a correction after a %i character question", async length => {
  editor.commands.setContent("<p>" + quote + "</p>");
  await act(async () => root.render(<ReportChat />));
  const question = "Research this draft only. How large was the pilot? ".padEnd(length, "x");
  await act(async () => {
    await api.run({ question });
  });
  expect(entries).toHaveLength(1);
  const correction = "Correction: exclude the April reports.";
  state.investigate.mockClear();
  await act(async () => {
    await api.run({ question: correction, parent: entries[0] });
  });
  expect(state.investigate).toHaveBeenCalled();
  const prompt: string = state.investigate.mock.calls[0][0];
  expect(prompt.includes(correction)).toBe(true);
});

it("shows successful insertion until Undo and prevents a duplicate draft-based append", async () => {
  editor.commands.setContent("<p>" + quote + "</p>");
  fill(input.current!, "Research this draft only. How large was the pilot?");
  state.investigate.mockResolvedValueOnce({ ...draft, sources: [] });
  await click("Send");
  await done();
  const append = () => Array.from(container.querySelectorAll("button")).some(b => b.textContent?.startsWith("Append supported"));
  await vi.waitFor(() => expect(append()).toBe(true));
  await click("Evidence");
  expect(container.querySelector(".idea-report-sources small")?.textContent).toBe("This note");
  await click("Append supported");
  await vi.waitFor(() => expect(container.textContent).toContain("Added to the draft"));
  expect(container.textContent).not.toContain("The draft changed");
  expect(append()).toBe(false);
  act(() => { expect(editor.commands.undo()).toBe(true); });
  await vi.waitFor(() => expect(append()).toBe(true));
  expect(serializeDocument(editor)).toBe(quote);
  expect(container.textContent).not.toContain("Added to the draft");
});

it("rechecks the same saved draft before chat, follow-up and full report insertions", async () => {
  await chatWithCheckedDraft();
  const id = entries[0].id;
  act(() => { editor.commands.setContent("<p>The pilot reviewed three reports.</p>"); });
  const changed = serializeDocument(editor);
  await click("Add findings");
  await vi.waitFor(() => expect(container.textContent).toContain("The draft changed"));
  expect(api.needsReportCheck("Replace the opening with that finding.")).toBe(true);
  expect(api.needsReportCheck("Insert that into the opening.")).toBe(true);
  expect(api.needsReportCheck("Change this heading to March. Do not use the web.")).toBe(false);
  await act(async () => { expect(await api.allowFollowUp()).toBe(false); });
  await act(async () => root.render(<ReportPanel initialId={id} visible chat={api}
    doc={{ noteId: "pilot", editor, folder: "/invented", profile }} onClose={vi.fn()} compose={state.handoff} />));
  await vi.waitFor(() => expect(container.textContent).toContain("Check current draft"));
  expect(container.textContent).not.toMatch(/Append (?:supported|report)/);
  expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(serializeDocument(editor)).toBe(changed);
  await click("Check current draft");
  expect(state.handoff).toHaveBeenCalledWith(expect.objectContaining({ picked: [], includeDraft: true, web: false }), entries[0].idea);
});

it("rechecks a report if the writer corrects the number after opening it", async () => {
  await chatWithCheckedDraft();
  const open = entries[0];
  const unchanged = serializeDocument(editor);
  await act(async () => {
    editor.commands.setContent("<p>Only three reports.</p>");
    expect(await api.applyReport(open, quote)).toBe("failed");
  });
  expect(serializeDocument(editor)).toBe("Only three reports.");
  expect(serializeDocument(editor)).not.toBe(unchanged);
  expect(state.recordResearch).toHaveBeenCalledOnce();
});

it("stops a dependent edit when the draft changes during the research", async () => {
  editor.commands.setContent("<p>" + quote + "</p>");
  await act(async () => root.render(<ReportChat />));
  state.investigate.mockImplementationOnce(async () => {
    editor.commands.setContent("<p>Only three reports.</p>");
    return { ...draft, sources: [] };
  });
  await act(async () => {
    expect(await api.run({ question: "Research this draft only." })).toBe("needsReview");
  });
  expect(api.interrupted).toBe(true);
  expect(container.textContent).toContain("The draft changed");
  expect(state.recordResearch).toHaveBeenCalledOnce();
  expect(serializeDocument(editor)).toBe("Only three reports.");
});

it("preserves the source limit when choosing a model before attaching a source", async () => {
  const researcher = container.querySelector<HTMLSelectElement>(".research-roles select")!;
  act(() => {
    researcher.value = "er:open";
    researcher.dispatchEvent(new Event("change", { bubbles: true }));
  });
  fill(input.current!, question);
  await click("Library");
  await click("Unselected");
  expect(container.querySelector<HTMLInputElement>(".research-web input")?.checked).toBe(false);
  await click("Send");
  await done();
  expect(entries[0].research).toMatchObject({ researcher: "er:open", web: false });
  expect(state.investigate.mock.calls.every(call => call[4].web === false)).toBe(true);
});

it("retains the saved report and retries only the missing chat handoff", async () => {
  state.recordResearch.mockRejectedValueOnce(new Error("Could not save conversation"));
  fill(input.current!, question);
  await click("Send");
  await vi.waitFor(() => expect(container.textContent).toContain("Could not save conversation"));
  expect(entries).toHaveLength(1);
  await click("Open report");
  expect(container.textContent).not.toContain("Append report");
  await click("Retry save");
  await vi.waitFor(() => expect(container.textContent).toContain("Append report"));
  expect(entries).toHaveLength(1);
  expect(state.recordResearch).toHaveBeenCalledTimes(2);
  expect(state.recordResearch.mock.calls[0]).toEqual(state.recordResearch.mock.calls[1]);
  expect(state.investigate).toHaveBeenCalledTimes(2);
});

it("uses the new question for the answer and never repeats an earlier checked claim as the answer", async () => {
  const earlier = "Which team halved review time?";
  const later = "When did Support join? Please quote only the attached log.";
  const joined = "Support joined in April.";
  const log = { ...source, kind: "paste" as const, text: [quote, joined].join(" ") };
  await act(async () => root.render(<ReportChat />));
  await act(async () => { await api.run({ question: earlier, picked: [log] }); });
  const revised = JSON.parse(draft.text);
  revised.claims = [{ ...revised.claims[0], text: joined, citations: [{ quote: joined }] }];
  state.investigate.mockClear().mockResolvedValueOnce({ ...draft, text: JSON.stringify(revised), sources: [] });
  await act(async () => { await api.run({ question: later, parent: entries[0] }); });
  const input = JSON.parse(state.investigate.mock.calls[0][0].split("\n").pop());
  expect(input).toMatchObject({ idea: later, previousQuestion: earlier, report: { title: "Pilot" } });
  expect(state.investigate.mock.calls[0][0]).toContain("copy the exact sentence");
  expect(entries[1].idea).toBe(later);
  expect(entries[1].report.claims.map(c => c.text)).toEqual([joined]);
  expect(state.recordResearch.mock.lastCall?.[2]).toBe(joined + " [1]");
  expect(entries[0].report.claims[0].text).toBe(quote);
  await act(async () => { await api.run({ question: "Keep looking", parent: entries[1] }); });
  expect(entries[2].idea).toEqual(later);
});
