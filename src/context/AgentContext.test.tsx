// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { ScratchDocument, setChangeMeta } from "../components/editor/AgentChanges";
import { ArgumentMap } from "../components/editor/ArgumentMap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "../services/agent";
import * as notes from "../services/notes";
import type { Note } from "../types/note";
import { executeDocumentTool } from "../lib/agent/documentTools";
import { AgentPanel } from "../components/agent/AgentPanel";
import { TooltipProvider } from "../components/ui";
import { toast } from "sonner";
import type { TraceRecord } from "../lib/agent/traceRecord";
import {
  AgentProvider,
  useAgent,
  type AgentContextValue,
} from "./AgentContext";

const mocks = vi.hoisted(() => ({
  notesFolder: "/notes",
  currentNote: null as Note | null,
  toolHandler: null as ((request: agent.ToolRequest) => void) | null,
  eventHandler: null as ((payload: agent.AgentEventPayload) => void) | null,
}));

vi.mock("../services/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  getStatus: vi.fn(),
  prepareReply: vi.fn().mockResolvedValue(undefined),
  getAntigravityStatus: vi.fn(),
  getWorkspaceProfile: vi.fn(),
  onWorkspaceChanged: vi.fn().mockResolvedValue(() => {}),
  getEngineRoomStatus: vi.fn(),
  getLensModelStatus: vi.fn(),
  engineRoomSignIn: vi.fn(),
  engineRoomSignUpStart: vi.fn(),
  engineRoomSignUpVerify: vi.fn(),
  listModels: vi.fn(),
  startRun: vi.fn(),
  reviewWriting: vi.fn(),
  returnThought: vi.fn(async () => {}),
  forgetMemory: vi.fn(async () => {}),
  recordTraceMemory: vi.fn(async () => {}),
  beginConversation: vi.fn(async () => "session-traced"),
  getNoteMemory: vi.fn(async () => ({ documentId: "test-document", revision: 0, entries: [] })),
  classifyInlineContext: vi.fn(),
  toolRespond: vi.fn(() => Promise.resolve()),
  steerRun: vi.fn(() => Promise.resolve()),
  cancelRun: vi.fn(() => Promise.resolve()),
  listConversations: vi.fn(),
  loadConversation: vi.fn(),
  saveConversation: vi.fn(() => Promise.resolve()),
  onAgentEvent: vi.fn((handler: (payload: agent.AgentEventPayload) => void) => {
    mocks.eventHandler = handler;
    return Promise.resolve(() => {});
  }),
  onToolRequest: vi.fn((handler: (request: agent.ToolRequest) => void) => {
    mocks.toolHandler = handler;
    return Promise.resolve(() => {});
  }),
}));
vi.mock("./SkillsContext", () => ({
  useSkills: () => ({ skills: [] }),
}));
vi.mock("./McpContext", () => ({
  useMcp: () => ({ servers: [], error: null, refresh: vi.fn() }),
}));
vi.mock("../services/notes", () => ({
  getSettings: vi.fn(() => Promise.resolve({})),
  updateSettings: vi.fn(() => Promise.resolve()),
}));
vi.mock("./NotesContext", () => ({
  useOptionalNotes: () => ({
    currentNote: mocks.currentNote,
    notesFolder: mocks.notesFolder,
    selectNote: vi.fn(),
  }),
}));
vi.mock("../lib/agent/documentTools", () => ({
  captureRunBinding: (_editor: unknown, runId: string) => ({
    runId,
    documentSession: 1,
    noteId: "trip",
    noteTitle: "Trip plan",
    selectionMarkdown: null,
    focusRangeId: null,
  }),
  releaseRunBinding: vi.fn(),
  quickReplySnapshot: vi.fn(() => "Note: Trip plan\nSelection: none\n---\nTrip plan"),
  executeDocumentTool: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const READY: agent.AgentStatus = {
  status: "ready",
  detail: null,
  account: { email: "me@example.com", planUsage: true, planNoticeSeen: true },
};
const ENGINE_ROOM_SIGNED_OUT: agent.EngineRoomStatus = {
  status: "signed_out", serverUrl: "https://engineroom.sh", account: null, webSearch: false, detail: null,
};
const ENGINE_ROOM_READY: agent.EngineRoomStatus = {
  status: "ready", serverUrl: "https://engineroom.sh",
  account: { name: "Ada", email: "ada@example.com" }, webSearch: true, detail: null,
};
let editor: Editor;

let root: Root;
let current: AgentContextValue;

function Probe() {
  current = useAgent();
  return null;
}

/** Let the mocked request promises and the effects they trigger settle. */
async function settle() {
  await act(async () => {
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  });
}

/**
 * Open the panel and let the note's starters run come and go, as it does before
 * anything else. Leaves real timers and a clean record of started runs.
 */
async function openPanel(starters = "") {
  vi.useFakeTimers();
  act(() => current.toggle());
  await settle();
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  act(() => {
    if (starters) mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: starters } });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
  });
  await settle();
  vi.mocked(agent.startRun).mockClear();
  vi.useRealTimers();
}

async function startRunAndAsk(args: Record<string, unknown>, name = "ask_user") {
  act(() => current.toggle());
  await settle();
  await act(async () => {
    await current.send("Plan the trip");
  });
  act(() =>
    mocks.toolHandler?.({
      requestId: "q1",
      runId: "run-1",
      name,
      args,
    }),
  );
  await settle();
}

beforeEach(async () => {
  mocks.notesFolder = "/notes";
  vi.mocked(agent.getWorkspaceProfile).mockResolvedValue({
    token: "default", isolated: false, identity: null, projects: true, skills: true,
    mcp: true, computer: true, research: true,
  });
  mocks.currentNote = {
    id: "trip",
    title: "Trip plan",
    content: "",
    path: "/notes/trip.md",
    modified: 0,
  };
  vi.mocked(agent.getStatus).mockResolvedValue(READY);
  vi.mocked(agent.getEngineRoomStatus).mockResolvedValue(ENGINE_ROOM_SIGNED_OUT);
  vi.mocked(agent.getLensModelStatus).mockResolvedValue({
    installed: false,
    version: "1",
    source: "none",
    archiveBytes: 61_477_375,
  });
  vi.mocked(agent.classifyInlineContext).mockResolvedValue({ intent: "suggest", confidence: 0.95, route: "fast" });
  vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: null, anchor: null, route: "fast" });
  vi.mocked(agent.listModels).mockResolvedValue([{ id: "gpt-x", label: "GPT X" }]);
  vi.mocked(agent.startRun).mockResolvedValue({ runId: "run-1" });
  vi.mocked(agent.listConversations).mockResolvedValue([]);
  editor = new Editor({ extensions: [StarterKit, ScratchDocument, ArgumentMap], content: "<p>Trip plan</p>" });
  Object.assign(editor.storage.scratchDocument, { noteId: "trip", title: "Trip plan", session: 1 });
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <AgentProvider editorRef={{ current: editor }} editor={editor}>
        <Probe />
      </AgentProvider>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  editor.destroy();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("drops the old conversation and callbacks when another root has the same note id", async () => {
  await openPanel();
  const oldSend = current.send;
  await act(async () => { await current.send("Plan the trip"); });
  const oldHandler = mocks.eventHandler;
  mocks.notesFolder = "/other";
  await act(async () => {
    root.render(<AgentProvider editorRef={{ current: editor }} editor={editor}><Probe /></AgentProvider>);
  });
  expect(agent.getWorkspaceProfile).toHaveBeenLastCalledWith("/other");
  expect(agent.cancelRun).toHaveBeenCalledWith("run-1");
  act(() => oldHandler?.({ runId: "run-1", event: { type: "text_delta", text: "private" } }));
  expect(await oldSend("stale")).toBe(false);
  expect(current.conversation.items).toEqual([]);
});

it("finishes a report only after the external turn is durable for the next edit", async () => {
  await openPanel();
  let release!: () => void;
  vi.mocked(agent.saveConversation).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let finished = false;
  let save!: Promise<void>;
  await act(async () => {
    save = current.recordResearch("trip", "Check the pilot", "Design took five days. [1]", "report-1")
      .then(() => { finished = true; });
  });
  expect(agent.beginConversation).toHaveBeenCalledWith("trip", "Check the pilot", "default");
  expect(agent.saveConversation).toHaveBeenCalledWith("session-traced",
    expect.arrayContaining([expect.objectContaining({ text: "Design took five days. [1]", researchId: "report-1" })]),
    { noteId: "trip", scopeToken: "default" });
  expect(finished).toBe(false);
  await act(async () => { release(); await save; });
  expect(finished).toBe(true);
  await act(async () => { await current.send("Add that finding to the first paragraph."); });
  expect(agent.startRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-traced", readOnly: false }));
});

it("retries a failed report write into its original conversation without duplicating the turn", async () => {
  await openPanel();
  vi.mocked(agent.saveConversation).mockRejectedValueOnce(new Error("Disk full"));
  const record = () => current.recordResearch("trip", "Check the pilot", "Five days.", "report-1");
  await act(async () => { await expect(record()).rejects.toThrow("Disk full"); });
  expect(current.conversation.items).toHaveLength(0);
  await act(async () => { await record(); });
  expect(agent.beginConversation).toHaveBeenCalledTimes(1);
  expect(current.conversation.items).toHaveLength(2);
});

it("keeps the investigation outside chat, denies edits and releases the note for the next pass", async () => {
  await openPanel();
  for (const pass of ["Draft", "Verify"]) {
    let result!: ReturnType<typeof current.investigate>;
    act(() => { result = current.investigate(pass, new AbortController().signal); });
    await settle();
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: pass, investigation: true, sessionId: null, readOnly: true, permissionMode: "read_only", computerAccess: false,
    }));
    act(() => {
      mocks.toolHandler?.({ runId: "run-1", requestId: pass, name: "edit_document", args: { edits: [] } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "private" } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: pass } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
    });
    await expect(result).resolves.toMatchObject({ text: pass });
    expect(agent.toolRespond).toHaveBeenCalledWith(pass, false, expect.any(String));
    expect(current.conversation).toMatchObject({ runId: null, items: [], sessionId: null });
  }
  expect(agent.saveConversation).not.toHaveBeenCalled();
});

it("runs a research assignment without starting the companion or changing the writer's model", async () => {
  vi.mocked(agent.listModels).mockResolvedValue([{ id: "gpt-x", label: "Writer" }, { id: "alternate", label: "Reader" }]);
  vi.useFakeTimers();
  act(() => {
    current.setResearchActive(true);
    current.focusPanel();
    current.setWebAccess(true);
    current.setResearchBrief("Private research preferences");
  });
  await settle();
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(agent.startRun).not.toHaveBeenCalled();
  expect(current.coediting).toBe(false);
  const prompt = "What did the public release say?";
  const signal = new AbortController().signal;
  let pending!: ReturnType<typeof current.investigate>;
  act(() => { pending = current.investigate(prompt, signal, undefined, false, { model: "alternate", web: false }); });
  await settle();
  expect(agent.startRun).toHaveBeenCalledWith(expect.objectContaining({
    prompt, model: "alternate", investigation: true, researchTask: true, readOnly: true,
    webAccess: false, computerAccess: false, researchModel: null, researchBrief: null, fastEditorModel: null,
    sessionId: null, uiGuide: "", context: { noteId: "trip", noteTitle: "", selection: null },
  }));
  act(() => {
    mocks.toolHandler?.({ runId: "run-1", requestId: "denied", name: "read_document", args: {} });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "{}" } });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
  });
  await expect(pending).resolves.toMatchObject({ text: "{}" });
  expect(agent.toolRespond).toHaveBeenCalledWith("denied", false, expect.any(String));
  expect(current.model).toBe("gpt-x");
  expect(current.conversation.items).toEqual([]);
  await expect(current.investigate(prompt, signal, undefined, false, { model: "removed", web: true }))
    .rejects.toThrow("unavailable");
  expect(agent.startRun).toHaveBeenCalledTimes(1);
  act(() => current.setResearchActive(false));
  expect(current.coediting).toBe(true);
});

it("can investigate in oMLX with all hosted providers signed out and web access off", async () => {
  vi.mocked(agent.getStatus).mockResolvedValue({ status: "signed_out", detail: null, account: null });
  act(() => {
    current.setResearchActive(true);
    current.focusPanel();
  });
  await settle();
  expect(current.status?.status).toBe("signed_out");
  expect(current.models).toEqual([]);
  let reply!: ReturnType<typeof current.investigate>;
  act(() => { reply = current.investigate("Inspect this passage", new AbortController().signal, undefined,
    false, { model: "omlx:local", web: false }); });
  await settle();
  expect(agent.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    model: "omlx:local", investigation: true, researchTask: true, readOnly: true, webAccess: false,
    computerAccess: false, researchModel: null, sessionId: null, fastEditorModel: null,
  }));
  act(() => {
    mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "{}" } });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
  });
  await expect(reply).resolves.toMatchObject({ text: "{}" });
  expect(current.conversation.items).toEqual([]);
});

it("isolates parallel research, including early events and a sibling that fails to start", async () => {
  const scope = new AbortController();
  let start!: (value: { runId: string }) => void;
  vi.mocked(agent.startRun).mockImplementationOnce(() => new Promise(resolve => { start = resolve; }))
    .mockResolvedValueOnce({ runId: "right" }).mockRejectedValueOnce(new Error("Worker unavailable"));
  const read = (name: string, signal = scope.signal) => current.investigate(name, signal, undefined, false,
    { model: "omlx:local", web: false, swarmId: "together" });
  let left!: ReturnType<typeof read>;
  let right!: ReturnType<typeof read>;
  await act(async () => {
    left = read("first");
    right = read("second");
    await expect(read("third")).rejects.toThrow("Worker unavailable");
  });
  expect(agent.startRun).toHaveBeenCalledTimes(3);
  expect(current.conversation.runId).toBeTruthy();
  await act(async () => {
    await expect(read("other group", new AbortController().signal)).rejects.toThrow("start");
    mocks.eventHandler?.({ runId: "left", event: { type: "text_delta", text: "early" } });
    mocks.eventHandler?.({ runId: "right", event: { type: "text_delta", text: "second" } });
    mocks.eventHandler?.({ runId: "right", event: { type: "done", stopReason: "completed" } });
  });
  await expect(right).resolves.toMatchObject({ text: "second" });
  expect(current.conversation.runId).toMatch(/^pending:/);
  await act(async () => { start({ runId: "left" }); });
  expect(current.conversation.runId).toBe("left");
  act(() => { mocks.eventHandler?.({ runId: "left", event: { type: "done", stopReason: "completed" } }); });
  await expect(left).resolves.toMatchObject({ text: "early" });
  expect(current.conversation).toMatchObject({ runId: null, items: [], sessionId: null });
  expect(agent.saveConversation).not.toHaveBeenCalled();
});

it("stops the entire group including a worker that has not yet received an ID", async () => {
  const control = new AbortController();
  let start!: (value: { runId: string }) => void;
  vi.mocked(agent.startRun).mockImplementationOnce(() => new Promise(resolve => { start = resolve; }))
    .mockResolvedValueOnce({ runId: "fast" });
  let results!: Promise<PromiseSettledResult<unknown>[]>;
  await act(async () => {
    results = Promise.allSettled(["a", "b"].map(name => current.investigate(name, control.signal, undefined, false,
      { model: "omlx:local", web: false, swarmId: "cancel" })));
  });
  await act(async () => { control.abort(); });
  expect(current.conversation.runId).toBeNull();
  let fresh!: ReturnType<typeof current.investigate>;
  vi.mocked(agent.startRun).mockResolvedValueOnce({ runId: "fresh" });
  await act(async () => {
    fresh = current.investigate("New assignment", new AbortController().signal, undefined, false, {
      model: "pi-omlx:reader", web: false, swarmId: "fresh-group", piSources: ["Selected source"],
    });
  });
  expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
    model: "pi-omlx:reader", piSources: ["Selected source"], investigation: true, researchTask: true,
    sessionId: null, webAccess: false, computerAccess: false, readOnly: true, researchModel: null,
  }));
  await act(async () => { start({ runId: "slow" }); });
  for (const result of await results) expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
  for (const runId of ["slow", "fast"]) {
    expect(agent.cancelRun).toHaveBeenCalledWith(runId);
    act(() => { mocks.eventHandler?.({ runId, event: { type: "done", stopReason: "cancelled" } }); });
  }
  expect(current.conversation.runId).toBe("fresh");
  act(() => {
    mocks.eventHandler?.({ runId: "fresh", event: { type: "text_delta", text: "Retried" } });
    mocks.eventHandler?.({ runId: "fresh", event: { type: "done", stopReason: "completed" } });
  });
  await expect(fresh).resolves.toMatchObject({ text: "Retried" });
  expect(current.conversation.runId).toBeNull();
});

it("sends the citation reviewer only its evidence and refuses even a live note read", async () => {
  await openPanel();
  act(() => {
    current.setWebAccess(true);
    current.setResearchBrief("Private web preferences");
    current.setModel("gpt-x");
  });
  const prompt = "Check the supplied quotation.";
  let result!: ReturnType<typeof current.investigate>;
  act(() => { result = current.investigate(prompt, new AbortController().signal, undefined, true); });
  await settle();
  expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
    prompt, model: "gpt-x", investigation: true, citationReview: true,
    sessionId: null, readOnly: true, permissionMode: "read_only", computerAccess: false,
    webAccess: false, researchModel: null, researchBrief: null, uiGuide: "",
    context: { noteId: "trip", noteTitle: "", selection: null },
  }));
  act(() => {
    mocks.toolHandler?.({ runId: "run-1", requestId: "review", name: "read_document", args: {} });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "{}" } });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
  });
  await expect(result).resolves.toEqual({ text: "{}", sources: [], failures: [] });
  expect(agent.toolRespond).toHaveBeenCalledWith("review", false, expect.any(String));
  expect(current.conversation).toMatchObject({ runId: null, items: [], sessionId: null });
});

it("cancels an investigation when the workspace switches while waiting for its run id", async () => {
  await openPanel();
  let respond!: (id: { runId: string }) => void;
  vi.mocked(agent.startRun).mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
  let result!: ReturnType<typeof current.investigate>;
  act(() => { result = current.investigate("Check one claim", new AbortController().signal); });
  const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
  await settle();
  mocks.notesFolder = "/second";
  await act(async () => {
    root.render(<AgentProvider editorRef={{ current: editor }} editor={editor}><Probe /></AgentProvider>);
  });
  await rejected;
  respond({ runId: "late-investigation" });
  await settle();
  expect(agent.cancelRun).toHaveBeenCalledWith("late-investigation");
  expect(current.conversation.items).toEqual([]);
});

it("cancels a late run id after switching accounts", async () => {
  await openPanel();
  let resolveRun!: (value: { runId: string }) => void;
  vi.mocked(agent.startRun).mockReturnValueOnce(new Promise(resolve => { resolveRun = resolve; }));
  act(() => { void current.send("Plan the trip"); });
  await settle();
  vi.mocked(agent.getStatus).mockResolvedValue({ ...READY, account: { ...READY.account!, email: "other@example.com" } });
  await act(async () => { await current.refreshStatus(); });
  resolveRun({ runId: "late" });
  await settle();
  expect(agent.cancelRun).toHaveBeenCalledWith("late");
  expect(current.conversation.items).toEqual([]);
});

it("blocks sends during profile reload and clamps explicit resource overrides", async () => {
  await openPanel();
  const oldSend = current.send;
  let resolveOld!: (profile: Awaited<ReturnType<typeof agent.getWorkspaceProfile>>) => void;
  vi.mocked(agent.getWorkspaceProfile).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  act(() => { vi.mocked(agent.onWorkspaceChanged).mock.lastCall![0](); });
  expect(await current.send("pending")).toBe(false);
  vi.mocked(agent.getWorkspaceProfile).mockResolvedValue({
    token: "private", isolated: true, identity: null, projects: false, skills: false,
    mcp: false, computer: false, research: false,
  });
  act(() => { vi.mocked(agent.onWorkspaceChanged).mock.lastCall![0](); });
  expect(await oldSend("stale")).toBe(false);
  await settle();
  resolveOld({ token: "old", isolated: false, identity: null, projects: true, skills: true,
    mcp: true, computer: true, research: true });
  await settle();
  await act(async () => { await current.send("Plan the trip", true, "coedit", { skill: "example" }); });
  expect(agent.startRun).toHaveBeenCalledTimes(1);
  const request = vi.mocked(agent.startRun).mock.calls[0][0];
  expect(request).toMatchObject({ scopeToken: "private", computerAccess: false, webAccess: false, researchModel: null, researchBrief: null });
  expect(request).not.toHaveProperty("skill");
});

it("keeps chat and document tools running after computer startup fails, then clears the notice on the next turn", async () => {
  act(() => current.toggle());
  await settle();
  await act(async () => { await current.send("Hello"); });
  act(() => mocks.eventHandler?.({ runId: "run-1", event: {
    type: "computer_unavailable", message: "Enable Screen Recording.", permissions: ["screen_recording"],
  } }));
  expect(current.conversation.runId).toBe("run-1");
  expect(current.conversation.error).toBeNull();
  expect(current.conversation.computerUnavailable?.permissions).toEqual(["screen_recording"]);
  vi.mocked(executeDocumentTool).mockResolvedValue({ ok: true, output: "Live note" });
  await act(async () => { await mocks.toolHandler?.({ requestId: "read-1", runId: "run-1", name: "read_document", args: {} }); });
  expect(agent.toolRespond).toHaveBeenCalledWith("read-1", true, "Live note");
  act(() => {
    mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Hello!" } });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
  });
  expect(current.conversation.items.some(item => item.type === "text" && item.text === "Hello!")).toBe(true);
  expect(current.conversation.error).toBeNull();
  expect(current.coediting).toBe(true);
  await act(async () => { await current.send("Keep editing"); });
  expect(current.conversation.computerUnavailable).toBeUndefined();
});

it.each(["toggle", "close"] as const)("returns focus to the note through %s without moving its cursor", async (action) => {
  const note = editor.view.dom.parentElement!;
  const composer = document.createElement("textarea");
  document.body.append(note, composer);
  try {
    act(() => current.toggle());
    await settle();
    editor.commands.setTextSelection(5);
    composer.focus();
    expect(document.activeElement).toBe(composer);
    vi.useFakeTimers();
    act(() => current[action]());
    await settle();
    act(() => vi.advanceTimersByTime(20));
    expect(current.open).toBe(false);
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(5);
    expect(editor.state.selection.to).toBe(5);
  } finally {
    note.remove();
    composer.remove();
  }
});

it("moves focus between the note and an open panel without closing it or moving the cursor", async () => {
  const note = editor.view.dom.parentElement!;
  const composer = document.createElement("textarea");
  document.body.append(note, composer);
  try {
    act(() => current.focusPanel());
    await settle();
    const request = current.composerFocusRequest;
    editor.commands.setTextSelection(5);
    composer.focus();
    vi.useFakeTimers();
    act(() => current.focusNote());
    act(() => vi.advanceTimersByTime(20));
    expect(current.open).toBe(true);
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(5);
    act(() => current.focusPanel());
    expect(current.open).toBe(true);
    expect(current.composerFocusRequest).toBe(request + 1);
  } finally {
    note.remove();
    composer.remove();
  }
});

it("keeps Markdown source focused when Cmd+Option+← follows → within one frame", async () => {
  function Panel() {
    return <TooltipProvider><AgentPanel visible={useAgent().open} /></TooltipProvider>;
  }
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const source = document.createElement("textarea");
  source.dataset.noteSource = "";
  const host = document.createElement("div");
  document.body.append(source, host);
  act(() => root.unmount());
  root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <AgentProvider editorRef={{ current: editor }} editor={editor}>
          <Probe />
          <Panel />
        </AgentProvider>,
      );
    });
    await settle();
    source.focus();
    vi.useFakeTimers();
    act(() => current.focusPanel());
    act(() => current.focusNote());
    act(() => vi.advanceTimersByTime(20));
    expect(current.open).toBe(true);
    expect(document.activeElement).toBe(source);

    act(() => current.focusPanel());
    act(() => vi.advanceTimersByTime(20));
    expect(document.activeElement).toBe(host.querySelector('[aria-label="Message agent"]'));
  } finally {
    source.remove();
    host.remove();
  }
});

it.each(["toggle", "close"] as const)("returns focus to Markdown source through %s and preserves its selection", async (action) => {
  const source = document.createElement("textarea");
  source.dataset.noteSource = "";
  source.value = "# Trip plan\n\nPack a rain jacket.";
  const composer = document.createElement("textarea");
  document.body.append(source, composer);
  try {
    source.focus();
    source.setSelectionRange(13, 17);
    act(() => current.toggle());
    await settle();
    composer.focus();
    vi.useFakeTimers();
    act(() => current[action]());
    await settle();
    act(() => vi.advanceTimersByTime(20));
    expect(current.open).toBe(false);
    expect(document.activeElement).toBe(source);
    expect(source.selectionStart).toBe(13);
    expect(source.selectionEnd).toBe(17);
    expect(source.value).toBe("# Trip plan\n\nPack a rain jacket.");
  } finally {
    source.remove();
    composer.remove();
  }
});

it("forgets a saved item by revision without editing", async () => {
  act(() => current.toggle());
  await settle();
  const draft = editor.state.doc;
  await act(async () => { await current.forgetMemory("costs"); });
  expect(agent.forgetMemory).toHaveBeenCalledWith("/notes", "test-document", READY.account!.email, 0, "costs");
  expect(editor.state.doc.eq(draft)).toBe(true);
  expect(agent.startRun).not.toHaveBeenCalled();
});

describe("AgentProvider model list", () => {
  it("dispatches in the send event once the listeners are registered", async () => {
    await openPanel();
    await act(async () => {
      const sent = current.send("Is this accurate?", true, "coedit", { quickReply: true, plainReply: true });
      expect(agent.startRun).toHaveBeenCalledOnce();
      expect(await sent).toBe(true);
    });
  });

  it("waits for both listeners before dispatching the first request", async () => {
    let finish!: (unlisten: () => void) => void;
    vi.mocked(agent.onToolRequest).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const ref = { current: editor };
    await act(async () => { root.render(<AgentProvider editorRef={ref} editor={editor}><Probe /></AgentProvider>); });
    act(() => current.toggle());
    await settle();
    await act(async () => {
      const sent = current.send("How does this read?");
      await Promise.resolve();
      expect(agent.startRun).not.toHaveBeenCalled();
      finish(() => {});
      expect(await sent).toBe(true);
      expect(agent.startRun).toHaveBeenCalledOnce();
    });
  });

  it.each(["same draft", "changed draft", "cancelled", "new conversation", "edit"] as const)(
    "only continues a completed quick reply on an unchanged draft (%s)", async (scenario) => {
      await openPanel();
      const quick = { quickReply: true, plainReply: true };
      await act(async () => { await current.send("Give me a better line.", true, "coedit", quick); });
      act(() => {
        mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "pilot" } });
        mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Design took five days." } });
        if (scenario === "changed draft") editor.commands.insertContent("A new fact.");
        mocks.eventHandler?.({ runId: "run-1", event: {
          type: "done", stopReason: scenario === "cancelled" ? "cancelled" : "completed",
        } });
      });
      await settle();
      if (scenario === "new conversation") act(() => current.newConversation());
      vi.mocked(agent.startRun).mockResolvedValueOnce({ runId: "run-2" });
      await act(async () => {
        if (scenario === "edit") await current.send("Apply that line.");
        else await current.send("A little less formal.", true, "coedit", quick);
      });
      const next = vi.mocked(agent.startRun).mock.lastCall![0];
      expect(agent.startRun).toHaveBeenCalledTimes(2);
      expect(next.previousReplyRunId).toBe(scenario === "same draft" ? "run-1" : undefined);
      if (scenario === "edit") expect(next.quickDraft).toBeUndefined();
      else expect(next.quickDraft).toContain("Trip plan");
    },
  );

  it("prepares only the Codex model for chat, without sending a draft or crossing providers", async () => {
    vi.mocked(agent.listModels).mockResolvedValue([
      { id: "gpt-x", label: "GPT X" },
      { id: "er:luna-fast", label: "Other provider" },
      { id: "gpt-6-luna", label: "Luna", efforts: ["low", "high"] },
      { id: "gpt-5.6-luna", label: "Luna 5.6", efforts: ["low", "high"] },
    ]);
    expect(agent.prepareReply).not.toHaveBeenCalled();
    await openPanel();
    expect(agent.prepareReply).toHaveBeenLastCalledWith("default", "gpt-x");
    act(() => {
      current.setModel("gpt-5.6-luna");
      current.setEffort("high");
    });
    await settle();
    expect(agent.prepareReply).toHaveBeenLastCalledWith("default", "gpt-5.6-luna");
    expect(agent.startRun).not.toHaveBeenCalled();
    await act(async () => {
      await current.send("Does this sound right?", true, "coedit", { route: "fast", quickReply: true, plainReply: true });
    });
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
      model: "gpt-5.6-luna", effort: "high", quickReply: true, readOnly: false, permissionMode: "read_only",
      webAccess: false, computerAccess: false, fastEditorModel: null, researchModel: null,
    }));
    expect(current.quickReplyActive).toBe(true);
    expect(await current.steer("Use that in the draft.")).toBe(false);
    expect(agent.steerRun).not.toHaveBeenCalled();
    vi.mocked(agent.prepareReply).mockClear();
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
    expect(agent.prepareReply).toHaveBeenCalledWith("default", "gpt-5.6-luna");
    expect(current.quickReplyActive).toBe(false);
  });

  it("keeps a wording question and its tone follow-up on the same selected Codex model", async () => {
    vi.mocked(agent.listModels).mockResolvedValue([
      { id: "gpt-x", label: "Writer", efforts: ["low"] },
      { id: "gpt-6-luna", label: "Luna", efforts: ["low"] },
    ]);
    await openPanel();
    expect(agent.prepareReply).toHaveBeenLastCalledWith("default", "gpt-x");
    const quick = { quickReply: true, plainReply: true };
    await act(async () => {
      await current.send("Give me a stronger opening sentence.", true, "coedit", { ...quick, route: "fast" });
    });
    const first = vi.mocked(agent.startRun).mock.lastCall![0];
    expect(first).toMatchObject({ model: "gpt-x", effort: "low", quickReply: true });
    expect(first.serviceTier).toBeUndefined();
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "pilot" } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Design halved review time." } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
    });
    await settle();
    vi.mocked(agent.startRun).mockResolvedValueOnce({ runId: "run-2" });
    await act(async () => { await current.send("A little less formal.", true, "coedit", quick); });
    expect(vi.mocked(agent.startRun).mock.lastCall![0]).toMatchObject({
      model: "gpt-x", effort: "low", previousReplyRunId: "run-1", sessionId: "pilot",
    });
  });

  it("still honors the classifier's fast route outside short chat replies", async () => {
    vi.mocked(agent.listModels).mockResolvedValue([
      { id: "gpt-x", label: "Writer" }, { id: "gpt-6-luna", label: "Luna" },
    ]);
    await openPanel();
    await act(async () => { await current.send("Fix the typo.", true, "coedit", { route: "fast" }); });
    expect(vi.mocked(agent.startRun).mock.lastCall![0].model).toBe("gpt-6-luna");
  });

  it("does not prepare a Codex thread before plan confirmation", async () => {
    vi.mocked(agent.getStatus).mockResolvedValue({ ...READY, account: { ...READY.account!, planNoticeSeen: false } });
    await openPanel();
    expect(agent.prepareReply).not.toHaveBeenCalled();
  });

  it("can prepare again after a long pause without polling or sending the composer's contents", async () => {
    vi.mocked(agent.listModels).mockResolvedValue([{ id: "gpt-6-luna", label: "Luna" }]);
    await openPanel();
    vi.mocked(agent.prepareReply).mockClear();
    const time = vi.spyOn(performance, "now").mockReturnValue(180_000);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      current.prepareReply?.();
      expect(agent.prepareReply).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      current.prepareReply?.();
      expect(agent.prepareReply).toHaveBeenCalledExactlyOnceWith("default", "gpt-6-luna");
      time.mockReturnValue(360_000);
      current.prepareReply?.();
      expect(agent.prepareReply).toHaveBeenCalledTimes(2);
      expect(agent.startRun).not.toHaveBeenCalled();
    } finally {
      time.mockRestore();
      visibility.mockRestore();
    }
  });

  it("only uses Hydrogen Low after opt-in, preserves the selection and falls back when Low disappears", async () => {
    const neon = { id: "agy:gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"] };
    const hydrogen = { id: "agy:gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "high"] };
    vi.mocked(agent.getAntigravityStatus).mockResolvedValue({ status: "ready", binaryPath: null, detail: null });
    vi.mocked(agent.listModels).mockResolvedValue([neon, hydrogen]);
    act(() => {
      current.setAntigravityEnabled(true);
      current.setModel(neon.id);
      current.setEffort("high");
    });
    await settle();
    await openPanel();
    const eligible = { plainReply: true, quickReply: true };
    const send = async (options = {}) => {
      await act(async () => { await current.send("Can I say this?", true, "coedit", options); });
      const request = vi.mocked(agent.startRun).mock.lastCall![0];
      act(() => {
        mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "wording" } });
        mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
      });
      await settle();
      return request;
    };
    expect(current.quickReplies).toEqual({ label: hydrogen.label, enabled: false });
    expect(await send(eligible)).toMatchObject({ model: neon.id, effort: "high" });
    act(() => current.setQuickReplies(true));
    await settle();
    expect(notes.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ agentQuickReplies: true }));
    expect(await send(eligible)).toMatchObject({
      quickReply: true, model: hydrogen.id, effort: "low", sessionId: "wording", readOnly: false,
      permissionMode: "read_only", computerAccess: false, webAccess: false, researchModel: null, fastEditorModel: null,
    });
    expect(current.model).toBe(neon.id);
    expect(current.effort).toBe("high");
    expect(await send()).toMatchObject({ model: neon.id, effort: "high", sessionId: "wording" });
    expect(await send({ ...eligible, skill: "copyedit" })).toMatchObject({ model: neon.id, skill: "copyedit" });
    vi.mocked(agent.listModels).mockResolvedValue([neon, { ...hydrogen, efforts: ["high"] }]);
    act(() => current.reloadModels());
    await settle();
    expect(current.quickReplies).toBeNull();
    expect(await send(eligible)).toMatchObject({ model: neon.id, effort: "high" });
  });

  it("retries a failed model request while the account stays ready", async () => {
    vi.mocked(agent.listModels)
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce([{ id: "gpt-x", label: "GPT X" }]);

    act(() => current.toggle());
    await settle();
    expect(current.status?.status).toBe("ready");
    expect(current.modelsError).toBe("Network down");
    expect(current.models).toEqual([]);

    // A status refresh alone returns "ready" again and must not be relied on.
    act(() => current.reloadModels());
    await settle();

    expect(agent.listModels).toHaveBeenCalledTimes(2);
    expect(current.status?.status).toBe("ready");
    expect(current.modelsError).toBeNull();
    expect(current.models).toEqual([{ id: "gpt-x", label: "GPT X" }]);
    expect(current.model).toBe("gpt-x");
  });
});

describe("AgentProvider Engine Room", () => {
  const FLASH = { id: "er:deepseek-v4p1-flash", label: "DeepSeek V4.1 Flash", provider: "engineroom" as const };
  const KIMI = { id: "er:kimi-k3-fast", label: "Kimi K3 Fast", provider: "engineroom" as const };
  const finish = async () => {
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
  };
  const lastRun = () => vi.mocked(agent.startRun).mock.lastCall![0];
  beforeEach(() => {
    vi.mocked(agent.getEngineRoomStatus).mockResolvedValue(ENGINE_ROOM_READY);
    vi.mocked(agent.listModels).mockResolvedValue([{ id: "gpt-x", label: "GPT X" }, FLASH, KIMI]);
  });

  it("does not start a Codex turn on Engine Room's account while opening the panel", async () => {
    let connected!: (value: typeof READY) => void;
    vi.mocked(agent.getStatus).mockImplementationOnce(() => new Promise(resolve => { connected = resolve; }));
    await act(async () => { await current.refreshEngineRoomStatus(); });
    const profileLoads = vi.mocked(agent.getWorkspaceProfile).mock.calls.length;
    const listings = vi.mocked(agent.listModels).mock.calls.length;
    act(() => current.toggle());
    await settle();
    expect(agent.getStatus).toHaveBeenLastCalledWith(false);
    expect(current.engineRoomStatus?.status).toBe("ready");
    expect(await current.send("Can I say this?")).toBe(false);
    expect(agent.startRun).not.toHaveBeenCalled();
    act(() => connected(READY));
    await settle();
    // AgentPanel keys its composer to the workspace. Even a transient
    // unmount while the first status arrives would erase the writer's text.
    expect(agent.getWorkspaceProfile).toHaveBeenCalledTimes(profileLoads);
    expect(agent.listModels).toHaveBeenCalledTimes(listings);
    await act(async () => { await current.refreshStatus(); });
    expect(agent.getStatus).toHaveBeenLastCalledWith(true);
    expect(await act(() => current.send("Can I say this?"))).toBe(true);
    expect(lastRun().model).toBe("gpt-x");
  });

  it("keeps wording replies on the chosen Engine Room model and restores editing on the next turn", async () => {
    act(() => current.setModel(KIMI.id));
    await openPanel();
    expect(current.model).toBe(KIMI.id);
    expect(agent.prepareReply).not.toHaveBeenCalled();
    await act(async () => {
      await current.send("Can I say this?", true, "coedit", { quickReply: true, plainReply: true });
    });
    expect(lastRun()).toMatchObject({
      model: KIMI.id, quickReply: true, permissionMode: "read_only", readOnly: false, webAccess: false, researchModel: null,
    });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "writing" } }));
    await finish();
    await act(async () => { await current.send("Use that in the first line."); });
    expect(lastRun()).toMatchObject({ model: KIMI.id, sessionId: "writing", permissionMode: "ask" });
    expect(lastRun().quickReply).toBeUndefined();
  });

  it("keeps a live Engine Room reply when Codex finishes connecting", async () => {
    let connected!: (value: typeof READY) => void;
    vi.mocked(agent.getStatus).mockImplementationOnce(() => new Promise(resolve => { connected = resolve; }));
    await act(async () => { await current.refreshEngineRoomStatus(); });
    act(() => { current.setModel(FLASH.id); current.toggle(); });
    await settle();
    expect(current.statusLoading).toBe(true);
    await act(async () => {
      await current.send("Is this accurate?", true, "coedit", { quickReply: true, plainReply: true });
    });
    expect(lastRun().model).toBe(FLASH.id);
    act(() => connected(READY));
    await settle();
    expect(current.conversation.runId).toBe("run-1");
    expect(agent.cancelRun).not.toHaveBeenCalled();
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Only for Design." } }));
    await finish();
    const items = current.conversation.items;
    expect(items[items.length - 1]).toMatchObject({ type: "text", text: "Only for Design." });
  });

  it("chats and edits on Engine Room alone, without ChatGPT or Antigravity", async () => {
    vi.mocked(agent.getStatus).mockResolvedValue({ status: "signed_out", detail: null, account: null });
    vi.mocked(agent.listModels).mockResolvedValue([FLASH, KIMI]);
    await openPanel();
    expect(agent.listModels).toHaveBeenLastCalledWith(false, true);
    expect(current.model).toBe(FLASH.id);
    expect(await act(() => current.send("Tighten the intro"))).toBe(true);
    expect(lastRun()).toMatchObject({ readOnly: false, model: FLASH.id, fastEditorModel: null });
    // Working memory is Engine Room's, not a ChatGPT account's.
    expect(agent.getNoteMemory).toHaveBeenLastCalledWith("/notes", "trip", "engineroom");
  });

  it("hands a ChatGPT planner's edits to the chosen fast editor until handoff is turned off", async () => {
    await openPanel();
    expect(current.fastEditorHandoff).toBe(true);
    expect(current.engineRoomModels).toEqual([FLASH, KIMI]);
    expect(current.fastEditorModel).toBe(FLASH.id);
    await act(async () => { await current.send("Rewrite the plan"); });
    expect(lastRun()).toMatchObject({ model: "gpt-x", fastEditorModel: FLASH.id });
    await finish();

    act(() => current.setFastEditorModel(KIMI.id));
    await settle();
    expect(notes.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ agentFastEditorModel: KIMI.id }));
    await act(async () => { await current.send("And the packing list"); });
    expect(lastRun().fastEditorModel).toBe(KIMI.id);
    await finish();

    act(() => current.setFastEditorHandoff(false));
    await settle();
    expect(notes.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ agentFastEditorHandoff: false }));
    await act(async () => { await current.send("One more pass"); });
    expect(lastRun()).toMatchObject({ model: "gpt-x", fastEditorModel: null });
  });

  it("keeps the fast editor out of check-ins, runs on an Engine Room model, and runs while signed out of it", async () => {
    await openPanel();
    await act(async () => { await current.send("Check in", undefined, "companion", { checkIn: true }); });
    expect(lastRun()).toMatchObject({ readOnly: true, fastEditorModel: null });
    await finish();

    act(() => current.setModel(KIMI.id));
    await act(async () => { await current.send("Edit it yourself"); });
    expect(lastRun()).toMatchObject({ model: KIMI.id, fastEditorModel: null });
    await finish();

    act(() => current.setModel("gpt-x"));
    vi.mocked(agent.getEngineRoomStatus).mockResolvedValue(ENGINE_ROOM_SIGNED_OUT);
    await act(() => current.refreshEngineRoomStatus());
    await settle();
    await act(async () => { await current.send("Plan only"); });
    expect(lastRun()).toMatchObject({ model: "gpt-x", fastEditorModel: null });
  });

  it("restores a saved handoff choice and fast editor model when the folder's settings load", async () => {
    const saved = { ...await notes.getSettings(), agentFastEditorHandoff: false, agentFastEditorModel: KIMI.id };
    vi.mocked(notes.getSettings).mockResolvedValueOnce(saved);
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(<AgentProvider editorRef={{ current: editor }} editor={editor}><Probe /></AgentProvider>);
    });
    await openPanel();
    expect(current.fastEditorHandoff).toBe(false);
    expect(current.fastEditorModel).toBe(KIMI.id);
    await act(async () => { await current.send("Rewrite the plan"); });
    expect(lastRun().fastEditorModel).toBeNull();
  });

  it("routes follow-along check-ins to a configured Engine Room Fast model without calling ChatGPT Decisions", async () => {
    editor.commands.setContent("A short draft about rockets and timelines.");
    await openPanel();
    act(() => current.setModel("gpt-x"));
    act(() => current.setCompanionModel(FLASH.id));
    await settle();
    expect(notes.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ agentCompanionModel: FLASH.id }));
    expect(current.companionModel).toBe(FLASH.id);
    expect(current.canFollowAlong).toBe(true);

    vi.mocked(agent.reviewWriting).mockClear();
    await act(async () => { await current.startCompanion(); });
    expect(agent.reviewWriting).not.toHaveBeenCalled();
    expect(lastRun()).toMatchObject({ readOnly: true, model: FLASH.id, fastEditorModel: null });
    await finish();

    // Regular chat messages still run on the selected chat model with fast editor handoff.
    await act(async () => { await current.send("Rewrite the intro"); });
    expect(lastRun()).toMatchObject({ readOnly: false, model: "gpt-x", fastEditorModel: FLASH.id });
    await finish();

    // Clearing returns follow-along to the chat model.
    act(() => current.setCompanionModel(""));
    await settle();
    expect(current.companionModel).toBe("");
    expect(notes.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ agentCompanionModel: undefined }));
  });

  it("shows an expired Engine Room session as signed out after a run fails to authenticate", async () => {
    await openPanel();
    act(() => current.setModel(FLASH.id));
    await act(async () => { await current.send("Tighten the intro"); });
    vi.mocked(agent.getEngineRoomStatus).mockResolvedValue({
      ...ENGINE_ROOM_SIGNED_OUT, detail: "Your Engine Room session expired. Sign in again.",
    });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "error", kind: "auth", message: "Session expired." } }));
    await settle();
    expect(current.engineRoomStatus).toMatchObject({ status: "signed_out", detail: "Your Engine Room session expired. Sign in again." });
    // Signed out, the model list no longer asks Engine Room.
    expect(agent.listModels).toHaveBeenLastCalledWith(false, false);
    expect(current.conversation.items).toEqual([]);
  });

  it("keeps a refused sign-in's message and signs in with a verified code", async () => {
    vi.mocked(agent.engineRoomSignIn).mockRejectedValueOnce(new Error("Wrong email or password."));
    expect(await act(() => current.signInEngineRoom("ada@example.com", "nope"))).toBe(false);
    expect(current.engineRoomError).toBe("Wrong email or password.");
    expect(current.engineRoomBusy).toBe(false);

    vi.mocked(agent.engineRoomSignUpStart).mockResolvedValueOnce({ email: "ada@example.com", expiresInSeconds: 600 });
    vi.mocked(agent.engineRoomSignUpVerify).mockResolvedValueOnce(ENGINE_ROOM_READY);
    expect(await act(() => current.startEngineRoomSignUp("Ada", "ada@example.com", "pw"))).toMatchObject({ expiresInSeconds: 600 });
    expect(current.engineRoomError).toBeNull();
    expect(await act(() => current.verifyEngineRoomSignUp("ada@example.com", "123456"))).toBe(true);
    expect(agent.engineRoomSignUpVerify).toHaveBeenCalledWith("ada@example.com", "123456", null);
    expect(current.engineRoomStatus?.status).toBe("ready");
  });
});

describe("AgentProvider ask_user", () => {
  it("sends the UI guide and returns a typed answer to the waiting run", async () => {
    await startRunAndAsk({
      question: "Which day do you leave?",
      options: ["Saturday", "Sunday"],
      form: null,
    });

    expect(vi.mocked(agent.startRun).mock.calls[0][0].uiGuide).toContain(
      "Scratch UI blocks",
    );
    expect(current.pendingQuestion).toMatchObject({
      question: "Which day do you leave?",
      options: ["Saturday", "Sunday"],
      form: null,
    });

    await act(async () => {
      await current.answerQuestion("Sunday");
    });

    expect(agent.toolRespond).toHaveBeenCalledWith(
      "q1",
      true,
      "The user answered: Sunday",
    );
    expect(current.pendingQuestion).toBeNull();
    const items = current.conversation.items;
    expect(items[items.length - 1]).toMatchObject({
      type: "question",
      answer: "Sunday",
    });
  });

  it("asks before an MCP tool runs and returns the user's choice to the waiting call", async () => {
    await startRunAndAsk({
      question: "Allow Tracker to run create_issue?",
      options: ["Create ticket", "Always allow", "Don't allow"],
      form: null,
      call: { server: "Tracker", tool: "create_issue", arguments: { title: "Book the ferry" } },
      preview: {
        root: "ticket",
        elements: { ticket: { type: "Card", props: { title: "Book the ferry" }, children: [] } },
      },
    }, "mcp_approval");

    expect(current.pendingQuestion).toMatchObject({
      question: "Allow Tracker to run create_issue?",
      options: ["Create ticket", "Always allow", "Don't allow"],
      form: null,
      preview: {
        root: "approval",
        elements: {
          approval: { children: ["preview/ticket", "call"] },
          "call/0": { type: "KeyValue", props: { items: [{ label: "title", value: "Book the ferry" }] } },
        },
      },
    });
    await act(async () => {
      await current.answerQuestion("Always allow");
    });
    expect(agent.toolRespond).toHaveBeenCalledWith("q1", true, "The user answered: Always allow");
    expect(current.pendingQuestion).toBeNull();
  });

  it("asks parallel MCP approvals one after another, oldest first", async () => {
    const approval = (tool: string) => ({
      question: `Allow Tracker to run ${tool}?`,
      options: ["Allow once", "Always allow", "Don't allow"],
      form: null,
      call: { server: "Tracker", tool, arguments: {} },
      preview: null,
    });
    await startRunAndAsk(approval("create_issue"), "mcp_approval");
    act(() =>
      mocks.toolHandler?.({ requestId: "q2", runId: "run-1", name: "mcp_approval", args: approval("add_label") }),
    );
    await settle();

    expect(current.pendingQuestion).toMatchObject({ requestId: "q1" });
    await act(async () => {
      await current.answerQuestion("Allow once");
    });
    expect(current.pendingQuestion).toMatchObject({ requestId: "q2" });
    await act(async () => {
      await current.answerQuestion("Always allow");
    });
    expect(agent.toolRespond).toHaveBeenCalledWith("q2", true, "The user answered: Always allow");
    expect(current.pendingQuestion).toBeNull();
  });

  it("returns form answers as JSON and keeps a valid form spec", async () => {
    await startRunAndAsk({
      question: "A few details",
      options: [],
      form: {
        root: "day",
        elements: {
          day: {
            type: "Choice",
            props: {
              label: "Day",
              options: [{ value: "sun", label: "Sunday", description: null }],
              multiple: null,
              value: { $bindState: "/answers/day" },
            },
            children: [],
          },
        },
        state: { answers: { day: null } },
      },
    });
    expect(current.pendingQuestion?.form).not.toBeNull();

    await act(async () => {
      await current.answerQuestion({ day: "sun", note: "leave early" });
    });

    expect(agent.toolRespond).toHaveBeenCalledWith(
      "q1",
      true,
      'The user submitted the form. Answers: {"day":"sun","note":"leave early"}',
    );
    const items = current.conversation.items;
    expect(items[items.length - 1]).toMatchObject({
      answer: "sun · leave early",
    });
  });

  it("falls back to a plain question when the form uses unknown components", async () => {
    await startRunAndAsk({
      question: "Pick one",
      options: ["A", "B"],
      form: { root: "x", elements: { x: { type: "Script", props: {}, children: [] } } },
    });
    expect(current.pendingQuestion).toMatchObject({ form: null, options: ["A", "B"] });
  });

  it("doesn't revive a stopped run's question in the next run", async () => {
    await startRunAndAsk({ question: "Which day?", options: [], form: null });
    expect(current.pendingQuestion).not.toBeNull();

    await act(async () => {
      await current.stop();
    });
    act(() =>
      mocks.eventHandler?.({
        runId: "run-1",
        event: { type: "done", stopReason: "cancelled" },
      }),
    );
    await settle();
    expect(current.pendingQuestion).toBeNull();

    vi.mocked(agent.startRun).mockResolvedValueOnce({ runId: "run-2" });
    await act(async () => {
      await current.send("Just add a packing list");
    });
    await settle();

    expect(current.conversation.runId).toBe("run-2");
    expect(current.pendingQuestion).toBeNull();
    await act(async () => {
      await current.answerQuestion("Saturday");
    });
    expect(agent.toolRespond).not.toHaveBeenCalled();
  });
});

describe("AgentProvider reply streaming", () => {
  const emit = (event: agent.AgentEvent, runId = "run-1") => {
    act(() => mocks.eventHandler?.({ runId, event }));
  };
  async function begin() {
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("Plan the trip"); });
  }

  it("reconciles provider snapshots without losing adjacent messages", async () => {
    await begin();
    const reply = (messageId: string, text: string, complete = false) =>
      emit({ type: "reply_text", messageId, text, complete });
    reply("one", "Fir");
    reply("one", "st");
    reply("two", "Pending");
    reply("one", "First revised", true);
    reply("one", "First revised", true);
    reply("one", "late");
    reply("two", "", true);
    reply("three", "Second", true);
    expect(current.conversation.items.filter(item => item.type === "text")).toMatchObject([
      { text: "First revised" }, { text: "Second" },
    ]);
  });

  it("keeps the stopped partial, ignores late text and saves its status", async () => {
    await begin();
    emit({ type: "session", sessionId: "stream" });
    emit({ type: "text_delta", text: "Paid for" });
    await act(async () => { await current.stop(); });
    emit({ type: "text_delta", text: " late" });
    emit({ type: "done", stopReason: "cancelled" });
    await settle();
    expect(current.conversation.items.slice(-1)[0]).toMatchObject({ text: "Paid for", stopped: true });
    expect(agent.saveConversation).toHaveBeenLastCalledWith("stream", current.conversation.items);
  });

  it("hides expression calls and results without hiding failed document tools", async () => {
    await begin();
    emit({ type: "tool_call", callId: "read", name: "read_document", input: {} });
    const readingItems = current.conversation.items;
    emit({ type: "tool_call", callId: "face", name: "set_expression", input: {} });
    emit({ type: "tool_result", callId: "face", ok: true, output: "Updated." });
    emit({ type: "tool_call", callId: "bad-face", name: "set_expression", input: {} });
    emit({ type: "tool_result", callId: "bad-face", ok: false, output: "Invalid expression." });
    expect(current.conversation.items).toBe(readingItems);
    expect(current.conversation.runId).toBe("run-1");

    emit({ type: "tool_result", callId: "read", ok: false, output: "The document changed." });
    expect(current.conversation.items).toContainEqual(expect.objectContaining({
      type: "tool", name: "read_document", ok: false, output: "The document changed.",
    }));
    expect(current.conversation.items.some((item) => item.type === "tool" && item.name === "set_expression")).toBe(false);
  });
});

describe("AgentProvider conversation history", () => {
  it("drains deferred saves after a heading rename without losing the final diff", async () => {
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("Revise the plan"); });
    act(() => mocks.eventHandler?.({
      runId: "run-1", event: { type: "session", sessionId: "stable-session" },
    }));
    let release!: () => void;
    vi.mocked(agent.saveConversation).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const changes = [
      { noteTitle: "Trip plan", hunks: [{ before: ["Friday"], after: ["Saturday"] }] },
      { noteTitle: "Trip plan", hunks: [{ before: ["Trip plan"], after: ["Summer trip"] }] },
    ];
    for (const [index, change] of changes.entries()) {
      vi.mocked(executeDocumentTool).mockResolvedValueOnce({ ok: true, output: "Applied.", change });
      act(() => mocks.toolHandler?.({
        requestId: `edit-${index}`, runId: "run-1", name: "edit_document", args: {},
      }));
      await settle();
    }
    expect(agent.saveConversation).toHaveBeenCalledTimes(1);
    act(() => {
      mocks.currentNote = { ...mocks.currentNote!, id: "Summer trip", title: "Summer trip" };
      editor.storage.scratchDocument.noteId = "Summer trip";
      editor.view.dispatch(editor.state.tr);
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
      release();
    });
    await settle();
    const calls = vi.mocked(agent.saveConversation).mock.calls;
    expect(calls[calls.length - 1]).toEqual([
      "stable-session",
      expect.arrayContaining(changes.map((change, index) => ({
        id: `edit-${index}:changes`, type: "changes", change,
      }))),
    ]);
  });

  it("saves applied edits before the reply and restores them after an interrupted turn", async () => {
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("Change the day"); });
    act(() => mocks.eventHandler?.({
      runId: "run-1", event: { type: "session", sessionId: "saved-turn" },
    }));
    const change = { noteTitle: "Trip plan", hunks: [{ before: ["Friday"], after: ["Saturday"], line: 3 }] };
    vi.mocked(executeDocumentTool).mockResolvedValueOnce({ ok: true, output: "Applied.", change });
    act(() => mocks.toolHandler?.({
      requestId: "edit-request", runId: "run-1", name: "edit_document", args: {},
    }));
    await settle();
    expect(agent.saveConversation).toHaveBeenCalledWith("saved-turn",
      expect.arrayContaining([{ id: "edit-request:changes", type: "changes", change }]));
    act(() => mocks.eventHandler?.({
      runId: "run-1", event: { type: "error", kind: "other", message: "Connection lost" },
    }));
    await settle();
    const calls = vi.mocked(agent.saveConversation).mock.calls;
    const saved = calls[calls.length - 1][1];
    vi.mocked(agent.loadConversation).mockResolvedValueOnce(saved);
    await act(async () => { await current.openConversation("saved-turn"); });
    expect(current.conversation.items).toContainEqual({
      id: "edit-request:changes", type: "changes", change,
    });
  });

  it("restores the note's latest conversation and continues it", async () => {
    vi.mocked(agent.listConversations).mockResolvedValue([
      {
        id: "s-old",
        documentId: "doc-1",
        title: "Plan the trip",
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    vi.mocked(agent.loadConversation).mockResolvedValue([
      { id: "u1", type: "user", text: "Plan the trip" },
      { id: "x1", type: "from-a-newer-version" },
    ]);

    act(() => current.toggle());
    await settle();
    expect(agent.loadConversation).toHaveBeenCalledWith("trip", "s-old");
    expect(current.history.map((entry) => entry.id)).toEqual(["s-old"]);
    expect(current.conversation.sessionId).toBe("s-old");
    expect(current.conversation.items).toEqual([
      { id: "u1", type: "user", text: "Plan the trip" },
    ]);

    await act(async () => {
      await current.send("Now the budget");
    });
    expect(vi.mocked(agent.startRun).mock.calls[0][0].sessionId).toBe("s-old");

    act(() =>
      mocks.eventHandler?.({
        runId: "run-1",
        event: { type: "done", stopReason: "completed" },
      }),
    );
    await settle();
    const [sessionId, items] = vi.mocked(agent.saveConversation).mock.calls[0];
    expect(sessionId).toBe("s-old");
    expect(items.map((item) => (item as { text?: string }).text)).toEqual([
      "Plan the trip",
      "Now the budget",
    ]);
  });
});

describe("AgentProvider coediting", () => {
  // The cheap gate decides whether an edit continues the open request; here it always does.
  beforeEach(() => {
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: null, anchor: null, route: "fast", request: "continue" });
  });
  async function begin() {
    await openPanel();
    await act(async () => { await current.send("Plan the trip"); });
  }
  async function complete() {
    act(() => mocks.eventHandler?.({
      runId: "run-1", event: { type: "done", stopReason: "completed" },
    }));
    await settle();
  }
  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("persists disabled computer access and honors it after reopening", async () => {
    act(() => current.toggle());
    await settle();
    act(() => current.setComputerAccess(false));
    await settle();
    expect(notes.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ agentComputerAccess: false }));
    const saved = { ...await notes.getSettings(), agentComputerAccess: false };
    vi.mocked(notes.getSettings).mockResolvedValueOnce(saved);
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(<AgentProvider editorRef={{ current: editor }} editor={editor}><Probe /></AgentProvider>);
    });
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("Read this note"); });
    expect(vi.mocked(agent.startRun).mock.calls[0][0].computerAccess).toBe(false);
  });

  it("logs direct cross-note edits without waiting for approval", async () => {
    await begin();
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event: {
        type: "tool_call", callId: "edit-1", name: "edit_note",
        input: { id: "Packing tips", edits: [{ old_text: "jacket", new_text: "coat" }] },
      } });
      mocks.eventHandler?.({ runId: "run-1", event: {
        type: "tool_result", callId: "edit-1", ok: true, output: "Saved Packing tips",
      } });
    });
    expect(current.conversation.items).toContainEqual(expect.objectContaining({
      type: "tool", name: "edit_note", ok: true, output: "Saved Packing tips",
    }));
    expect(current.conversation.items[current.conversation.items.length - 1]).toMatchObject({
      type: "changes",
      change: { noteTitle: "Packing tips", hunks: [{ before: ["jacket"], after: ["coat"] }] },
    });
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event: {
        type: "tool_call", callId: "failed-edit", name: "edit_note",
        input: { id: "Packing tips", edits: [{ old_text: "coat", new_text: "parka" }] },
      } });
      mocks.eventHandler?.({ runId: "run-1", event: {
        type: "tool_result", callId: "failed-edit", ok: false, output: "File changed on disk",
      } });
    });
    expect(current.conversation.items.filter((item) => item.type === "changes")).toHaveLength(1);
    expect(agent.toolRespond).not.toHaveBeenCalled();
  });

  it("debounces local edits, ignores agent changes, and pauses future check-ins", async () => {
    await begin();
    expect(vi.mocked(agent.startRun).mock.calls[0][0].computerAccess).toBe(true);
    await complete();
    vi.useFakeTimers();
    act(() => editor.view.dispatch(setChangeMeta(editor.state.tr.insertText("Agent "), { source: "agent" })));
    await advance(12000);
    expect(agent.startRun).toHaveBeenCalledTimes(1);
    act(() => editor.commands.insertContent("Walking "));
    await advance(500);
    act(() => editor.commands.insertContent("Saturday "));
    await advance(999);
    expect(agent.startRun).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(agent.startRun).toHaveBeenCalledTimes(2);
    expect(current.conversation.items[current.conversation.items.length - 1]).toMatchObject({ type: "activity" });
    await complete();
    act(() => editor.commands.insertContent("More "));
    await act(async () => { await current.stop(); });
    await advance(20000);
    expect(agent.startRun).toHaveBeenCalledTimes(2);
    expect(current.coediting).toBe(false);
  });

  it("queues user edits during a run without starting concurrent turns", async () => {
    await begin();
    vi.useFakeTimers();
    act(() => editor.commands.insertContent("Coastal "));
    await advance(3000);
    expect(agent.startRun).toHaveBeenCalledTimes(1);
    await complete();
    await advance(1);
    expect(agent.startRun).toHaveBeenCalledTimes(2);
    await complete();
    act(() => editor.commands.insertContent("path "));
    await advance(2000);
    expect(agent.startRun).toHaveBeenCalledTimes(2);
    await advance(8000);
    expect(agent.startRun).toHaveBeenCalledTimes(3);
  });

  it("notifies a waiting question of document edits without inventing an answer", async () => {
    await startRunAndAsk({ question: "Where?", options: [], form: null });
    vi.useFakeTimers();
    act(() => editor.commands.insertContent("Destination: Bath. "));
    await advance(2000);
    expect(agent.toolRespond).toHaveBeenCalledWith("q1", true, expect.stringContaining("This is not an answer"));
    expect(current.pendingQuestion).toBeNull();
    expect(agent.startRun).toHaveBeenCalledTimes(1);
  });

  it("asks the cheap gate before every continuation and runs nothing when the edit does not call for one", async () => {
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: null, anchor: null, route: "fast", request: "open" });
    await begin();
    await complete();
    expect(current.openRequest).toBe(true);
    vi.useFakeTimers();
    act(() => editor.commands.insertContent("Walking "));
    await advance(2000);
    expect(agent.reviewWriting).toHaveBeenLastCalledWith(expect.objectContaining({ openRequest: true }));
    expect(agent.startRun).toHaveBeenCalledTimes(1);
    expect(current.openRequest).toBe(true);
  });

  it("closes a finished request and falls back to the slower offer cadence", async () => {
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: null, anchor: null, route: "fast", request: "done" });
    await begin();
    await complete();
    vi.useFakeTimers();
    // Opening the panel took its one look at the whole note.
    expect(agent.reviewWriting).toHaveBeenCalledTimes(1);
    act(() => editor.commands.insertContent("Walking "));
    await advance(2000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
    expect(current.openRequest).toBe(false);
    expect(current.coediting).toBe(true);
    act(() => editor.commands.insertContent("Saturday "));
    await advance(3000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
    await advance(3000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(3);
    expect(agent.reviewWriting).toHaveBeenLastCalledWith(expect.objectContaining({ openRequest: false }));
    expect(agent.startRun).toHaveBeenCalledTimes(1);
  });

  it("leaves a question or suggestion request closed so later edits only bring offers", async () => {
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("What do you think of this?", undefined, "coedit", { openRequest: false }); });
    await complete();
    expect(current.coediting).toBe(true);
    expect(current.openRequest).toBe(false);
  });

  it("keeps following from the launcher after the panel closes, and stops on Pause", async () => {
    act(() => current.toggle());
    await settle();
    expect(current.coediting).toBe(true);
    act(() => current.close());
    expect(current.coediting).toBe(true);
    expect(agent.cancelRun).not.toHaveBeenCalled();
    await act(async () => { await current.stop(); });
    expect(current.coediting).toBe(false);
    act(() => current.focusPanel());
    expect(current.coediting).toBe(false);
  });

  it("keeps a paused companion paused through a read-only chat question", async () => {
    await openPanel();
    await act(async () => { await current.stop(); });
    await act(async () => {
      expect(await current.send("Is this clear?", false, "coedit", {
        quickReply: true, plainReply: true, route: "fast", openRequest: false,
      })).toBe(true);
    });
    await complete();
    expect(current.coediting).toBe(false);
    expect(current.openRequest).toBe(false);
    expect(agent.startRun).toHaveBeenCalledOnce();
  });

  it("drops a pending check-in when the document is replaced", async () => {
    await begin();
    await complete();
    vi.useFakeTimers();
    act(() => {
      editor.commands.insertContent("Queued ");
      editor.storage.scratchDocument.session++;
      editor.view.dispatch(setChangeMeta(editor.state.tr, { clear: true }));
      editor.commands.setContent("<p>Another note</p>");
    });
    await advance(20000);
    expect(agent.startRun).toHaveBeenCalledTimes(1);
  });
});

describe("AgentProvider research and skill offers", () => {
  const offer = {
    type: "skill_offer" as const,
    name: "trip-planning",
    description: "Plan trips day by day.",
    source: "https://docs.example.com/.well-known/agent-skills/trip-planning/SKILL.md",
    content: "---\nname: trip-planning\ndescription: Plan trips day by day.\n---\n",
    files: [],
    digest: `sha256:${"a".repeat(64)}`,
    archive: false,
  };
  const finish = async () => {
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
  };

  it("runs research on Luna until the user picks a model, and not at all with internet access off", async () => {
    vi.mocked(agent.listModels).mockResolvedValue([
      { id: "gpt-x", label: "GPT X" },
      { id: "gpt-6-luna", label: "GPT-6-Luna" },
      { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" },
    ]);
    act(() => current.toggle());
    await settle();
    expect(current.researchModel).toBe("gpt-6-luna");
    await act(async () => { await current.send("How do rail passes work?"); });
    expect(vi.mocked(agent.startRun).mock.calls[0][0]).toMatchObject({
      model: "gpt-x", webAccess: true, researchModel: "gpt-6-luna", researchBrief: null,
    });
    await finish();

    act(() => {
      current.setResearchModel("gpt-x");
      current.setResearchBrief("  Only official documentation.  ");
      current.setWebAccess(false);
    });
    await settle();
    expect(notes.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ agentWebAccess: false }));
    await act(async () => { await current.send("And night trains?"); });
    expect(vi.mocked(agent.startRun).mock.calls[1][0]).toMatchObject({
      webAccess: false, researchModel: "gpt-x", researchBrief: "Only official documentation.",
    });
  });

  it("shows one card per version of an offered skill and remembers a dismissal", async () => {
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("Plan the trip"); });
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "s-1" } });
      mocks.eventHandler?.({ runId: "run-1", event: offer });
      mocks.eventHandler?.({ runId: "run-1", event: offer });
      mocks.eventHandler?.({ runId: "run-1", event: {
        ...offer, content: `${offer.content}\nStart with dates.\n`, digest: `sha256:${"b".repeat(64)}`,
      } });
      // An archive whose bundled files changed: same address and instructions, new download.
      mocks.eventHandler?.({ runId: "run-1", event: { ...offer, digest: `sha256:${"c".repeat(64)}` } });
    });
    await settle();
    const cards = current.conversation.items.filter((item) => item.type === "skill_offer");
    expect(cards).toHaveLength(3);
    expect(cards[0]).toMatchObject({ name: "trip-planning", source: offer.source, content: offer.content });

    act(() => current.dismissSkillOffer(cards[0].id));
    await settle();
    const saves = vi.mocked(agent.saveConversation).mock.calls;
    const saved = saves[saves.length - 1][1] as Array<Record<string, unknown>>;
    expect(saved.filter((item) => item.type === "skill_offer").map((item) => item.dismissed)).toEqual([true, undefined, undefined]);
  });

  it("drops a saved offer card it couldn't show instead of failing on it", async () => {
    const { type: _type, ...fields } = offer;
    vi.mocked(agent.listConversations).mockResolvedValue([
      { id: "s-old", documentId: "d1", title: "Trip", createdAt: 1, updatedAt: 2 },
    ]);
    vi.mocked(agent.loadConversation).mockResolvedValue([
      { id: "o1", type: "skill_offer", name: "half-saved", source: offer.source },
      { id: "o2", type: "skill_offer", ...fields },
    ]);
    act(() => current.toggle());
    await settle();
    expect(current.conversation.items.map((item) => item.id)).toEqual(["o2"]);
  });
});

describe("first look and moving around", () => {
  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }
  it("reads the whole note once when the panel opens, without waiting for an edit", async () => {
    await openPanel();
    expect(agent.reviewWriting).toHaveBeenCalledOnce();
    expect(agent.reviewWriting).toHaveBeenCalledWith(expect.objectContaining({ passage: "[p0] Trip plan", openRequest: false }));
    act(() => current.close());
    act(() => current.focusPanel());
    await settle();
    expect(agent.reviewWriting).toHaveBeenCalledOnce();
    expect(agent.startRun).not.toHaveBeenCalled();
  });
  const reply = (text: string) => {
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
    });
    return settle();
  };
  it("writes this note's starters before anything else, in one turn on the fast model, and says nothing", async () => {
    vi.mocked(agent.listModels).mockResolvedValue([{ id: "gpt-x", label: "GPT X" }, { id: "gpt-6-luna", label: "Luna" }]);
    act(() => current.reloadModels());
    await settle();
    vi.useFakeTimers();
    act(() => current.toggle());
    await settle();
    await advance(799);
    expect(agent.startRun).not.toHaveBeenCalled();
    await advance(1);
    expect(agent.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readOnly: true, model: "gpt-6-luna", sessionId: null }));
    // The note is in the request, so the model has nothing to fetch.
    expect(vi.mocked(agent.startRun).mock.calls[0][0].prompt).toContain("[p0] Trip plan");
    expect(agent.reviewWriting).not.toHaveBeenCalled();
    await reply("Starters:\nPick the walking route\nBudget the train fare\nList what to pack");
    expect(current.writingStarters).toEqual(["Pick the walking route", "Budget the train fare", "List what to pack"]);
    expect(current.writingSuggestion).toBeNull();
    expect(current.conversation.items).toEqual([]);
    // Then its one look at the whole note, and no more starter runs however long the writer stays.
    expect(agent.reviewWriting).toHaveBeenCalledOnce();
    act(() => editor.commands.insertContent("More "));
    await advance(20000);
    expect(agent.startRun).toHaveBeenCalledOnce();
  });
  it("lets a message go first and writes the starters after its reply", async () => {
    vi.useFakeTimers();
    act(() => current.toggle());
    await settle();
    await advance(500);
    await act(async () => { await current.send("What do you think?", undefined, "coedit", { openRequest: false }); });
    await advance(10000);
    expect(agent.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readOnly: false }));
    await reply("It reads well.");
    await advance(800);
    expect(agent.startRun).toHaveBeenCalledTimes(2);
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
  });
  it("shows a note's last starters at once when the writer returns to it", async () => {
    await openPanel("Starters:\nPick the walking route\nBudget the train fare");
    expect(current.writingStarters).toEqual(["Pick the walking route", "Budget the train fare"]);
    // The same note loaded again is a new document session with nothing written for it yet.
    act(() => { editor.storage.scratchDocument.session++; current.close(); });
    expect(current.writingStarters).toEqual(["Pick the walking route", "Budget the train fare"]);
  });
  it("asks once more for starters alone when neither the first run nor a check-in brought any", async () => {
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "evidence", anchor: 0, route: "fast" });
    await openPanel();
    // The first look raised a concern, so its observation run is already under way.
    vi.useFakeTimers();
    await reply("This claim needs a source.");
    expect(current.writingSuggestion?.text).toBe("This claim needs a source.");
    expect(current.writingStarters).toEqual([]);
    await advance(800);
    expect(agent.startRun).toHaveBeenCalledOnce();
    expect(vi.mocked(agent.startRun).mock.calls[0][0].prompt).toContain("starters only");
    // A second silence is accepted: the standing starters stay.
    await reply("");
    await advance(60000);
    expect(agent.startRun).toHaveBeenCalledOnce();
  });
  it("keeps the starters out of an observation that arrives with them", async () => {
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "evidence", anchor: 0, route: "fast" });
    await openPanel();
    await reply("This claim needs a source.\n\nStarters:\nFind a source\nCut the claim");
    expect(current.writingSuggestion?.text).toBe("This claim needs a source.");
    expect(current.writingStarters).toEqual(["Find a source", "Cut the claim"]);
  });
  it("samples a long note from start to finish, then looks again where the writer moves to", async () => {
    const paragraphs = Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index} ${"word ".repeat(80)}</p>`).join("");
    act(() => editor.commands.setContent(paragraphs));
    await openPanel();
    const opening = vi.mocked(agent.reviewWriting).mock.calls[0][0];
    expect(opening.paragraphCount).toBe(24);
    expect(opening.passage).toContain("[p0] Paragraph 0 ");
    expect(opening.passage).toContain("[p23] Paragraph 57 ");
    expect(opening.passage.length).toBeLessThanOrEqual(6000);
    vi.useFakeTimers();
    act(() => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    await advance(1499);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
    expect(vi.mocked(agent.reviewWriting).mock.calls[1][0].passage).toContain("Paragraph 59 ");
    // Staying put costs nothing more.
    await advance(60000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
  });
});

describe("writing companion", () => {
  async function ready() {
    await act(async () => { await current.refreshStatus(); });
    await settle();
  }
  async function finish(text = "This claim needs a source before the conclusion follows.") {
    act(() => {
      if (text) mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
    });
    await settle();
  }
  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("uses only the cheap gate for clean writing and reuses an unchanged passage", async () => {
    await ready();
    await act(async () => { await current.startCompanion(); });
    expect(current.open).toBe(false);
    expect(current.coediting).toBe(true);
    expect(agent.reviewWriting).toHaveBeenCalledOnce();
    expect(agent.startRun).not.toHaveBeenCalled();
    await act(async () => { await current.stop(); await current.startCompanion(); });
    expect(agent.reviewWriting).toHaveBeenCalledOnce();
    expect(current.writingFocus).toBeNull();
    expect(current.writingSuggestion).toBeNull();
  });

  it("grounds a concern, generates one read-only suggestion, and keeps it out of the transcript", async () => {
    await ready();
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "evidence", anchor: 0, route: "fast" });
    await act(async () => { await current.startCompanion(); });
    expect(current.open).toBe(false);
    expect(current.companionChecking).toBe(true);
    expect(current.companionRequested).toBe(false);
    expect(current.writingFocus).toBe("evidence");
    expect(current.writingTarget).toEqual({ from: 0, to: editor.state.doc.firstChild!.nodeSize });
    expect(agent.startRun).toHaveBeenCalledWith(expect.objectContaining({
      readOnly: true, computerAccess: false, webAccess: true, sessionId: null,
    }));
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "session", sessionId: "ephemeral" } }));
    await finish();
    expect(current.writingSuggestion?.text).toContain("needs a source");
    expect(current.conversation.items).toEqual([]);
    expect(current.conversation.sessionId).toBeNull();
    expect(agent.saveConversation).not.toHaveBeenCalled();
    act(() => { current.focusPanel(); current.close(); });
    expect(current.coediting).toBe(true);
    expect(agent.cancelRun).not.toHaveBeenCalled();
    act(() => current.dismissWritingSuggestion());
    expect(current.writingFocus).toBeNull();
    expect(current.writingTarget).toBeNull();
    expect(current.writingSuggestion).toBeNull();
    vi.useFakeTimers();
    act(() => editor.commands.insertContent("New idea "));
    await advance(5000);
    expect(agent.reviewWriting).toHaveBeenLastCalledWith(expect.objectContaining({ dismissed: [expect.stringContaining("needs a source")] }));
  });

  it("checks after writing pauses with the sidebar closed, and limits repeat requests", async () => {
    await ready();
    await act(async () => { await current.startCompanion(); });
    vi.useFakeTimers();
    act(() => editor.commands.insertContent("First "));
    await advance(1000);
    act(() => editor.commands.insertContent("Second "));
    await advance(1499);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
    act(() => editor.commands.insertContent("Third "));
    await advance(3000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
    await advance(12000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(3);
    act(() => editor.view.dispatch(setChangeMeta(editor.state.tr.insertText("Agent "), { source: "agent" })));
    await advance(40000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(3);
    await act(async () => { await current.stop(); });
    act(() => editor.commands.insertContent("Paused "));
    await advance(40000);
    expect(agent.reviewWriting).toHaveBeenCalledTimes(3);
  });

  it.each(["edit", "pause"])("ignores an assessment after %s", async (action) => {
    await ready();
    let resolve!: (value: { focus: "clarity"; anchor: number; route: "fast" }) => void;
    vi.mocked(agent.reviewWriting).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    let pending!: Promise<void>;
    act(() => { pending = current.startCompanion(); });
    if (action === "edit") act(() => editor.commands.insertContent("Changed "));
    else await act(async () => { await current.stop(); });
    await act(async () => { resolve({ focus: "clarity", anchor: 0, route: "fast" }); await pending; });
    expect(agent.startRun).not.toHaveBeenCalled();
    expect(current.writingFocus).toBeNull();
    expect(current.writingTarget).toBeNull();
  });

  it("discards a generated suggestion when the reviewed text changes", async () => {
    await ready();
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "clarity", anchor: 0, route: "fast" });
    await act(async () => { await current.startCompanion(); });
    act(() => editor.commands.insertContent("Revised "));
    await finish();
    expect(current.writingSuggestion).toBeNull();
    expect(current.writingTarget).toBeNull();
    expect(current.writingFocus).toBeNull();
  });

  it("keeps following the current draft when a check on older text fails", async () => {
    await ready();
    let fail!: (reason: Error) => void;
    vi.mocked(agent.reviewWriting).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    let pending!: Promise<void>;
    act(() => { pending = current.startCompanion(); });
    act(() => editor.commands.insertContent("Revised "));
    await act(async () => { fail(new Error("Offline")); await pending; });
    expect(current.conversation.error).toBeNull();
    expect(current.coediting).toBe(true);
  });

  it("does not turn an API failure into criticism or an expensive fallback", async () => {
    await ready();
    vi.mocked(agent.reviewWriting).mockRejectedValueOnce(new Error("Offline"));
    await act(async () => { await current.startCompanion(); });
    expect(current.conversation.error?.message).toContain("Offline");
    expect(current.conversation.error?.kind).toBe("writing_review");
    expect(current.coediting).toBe(false);
    expect(current.writingFocus).toBeNull();
    expect(agent.startRun).not.toHaveBeenCalled();
    await act(async () => { await current.startCompanion(); });
    expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
    expect(current.conversation.error).toBeNull();
    expect(current.conversation.items).toEqual([]);
    expect(current.coediting).toBe(true);
  });

  it("keeps explicit requests on the normal agent path and guards background edits", async () => {
    await ready();
    await act(async () => { await current.send("Please tighten this paragraph", false, "companion"); });
    expect(agent.reviewWriting).not.toHaveBeenCalled();
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false, prompt: "Please tighten this paragraph" }));
    // Once the reply lands, the agent turns to the note on its own, and only to read it.
    vi.useFakeTimers();
    await finish("Tightened the paragraph.");
    await advance(800);
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    await act(async () => { await mocks.toolHandler?.({ runId: "run-1", requestId: "forbidden", name: "edit_document", args: { edits: [] } }); });
    expect(executeDocumentTool).not.toHaveBeenCalled();
    expect(agent.toolRespond).toHaveBeenCalledWith("forbidden", false, expect.stringContaining("only read"));
  });
});

it("retries a failed writing suggestion on unchanged text", async () => {
  await act(async () => { await current.refreshStatus(); });
  await settle();
  vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "clarity", anchor: 0, route: "fast" });
  vi.mocked(agent.startRun).mockRejectedValueOnce(new Error("Temporary failure"));
  await act(async () => { await current.startCompanion(); });
  expect(current.writingFocus).toBeNull();
  expect(current.conversation.error?.message).toContain("Temporary failure");
  await act(async () => { await current.startCompanion(); });
  expect(agent.reviewWriting).toHaveBeenCalledTimes(2);
  expect(agent.startRun).toHaveBeenCalledTimes(2);
  expect(current.writingFocus).toBe("clarity");
});

it.each(["assessment", "generation"])("lets an explicit request preempt background %s", async (stage) => {
  await act(async () => { await current.refreshStatus(); });
  await settle();
  let resolve!: (value: { focus: "clarity"; anchor: number; route: "fast" }) => void;
  if (stage === "assessment") vi.mocked(agent.reviewWriting).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  else vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "clarity", anchor: 0, route: "fast" });
  let background!: Promise<void>;
  await act(async () => { background = current.startCompanion(); });
  act(() => current.prepareCompanionMessage());
  if (stage === "assessment") await act(async () => { resolve({ focus: "clarity", anchor: 0, route: "fast" }); await background; });
  vi.mocked(agent.startRun).mockResolvedValueOnce({ runId: "foreground" });
  await act(async () => { expect(await current.send("Please help me write this", false, "companion")).toBe(true); });
  expect(current.conversation.runId).toBe("foreground");
  expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false, prompt: "Please help me write this" }));
  if (stage === "generation") expect(agent.cancelRun).toHaveBeenCalledWith("run-1");
  expect(current.writingFocus).toBeNull();
});

it("remembers delivered advice after unrelated typing so it does not nag", async () => {
  await act(async () => { await current.refreshStatus(); });
  await settle();
  vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "clarity", anchor: 0, route: "fast" });
  await act(async () => { await current.startCompanion(); });
  act(() => {
    mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Explain which route you mean." } });
    mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
  });
  vi.useFakeTimers();
  act(() => editor.commands.insertContent("Another thought. "));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(agent.reviewWriting).toHaveBeenLastCalledWith(expect.objectContaining({ dismissed: ["Explain which route you mean."] }));
});

describe("structured writing offers", () => {
  const offer = {
    kind: "rewrite", quote: "Trip plan", explanation: "Give the opening a clearer direction.",
    replacement: "A quieter trip", question: null, destination: null, trace: [], sources: [],
  };
  async function readyWithModels() {
    vi.mocked(agent.listModels).mockResolvedValue([
      { id: "gpt-x", label: "GPT X" }, { id: "gpt-6-luna", label: "Luna" },
    ]);
    act(() => current.reloadModels());
    await act(async () => { await current.refreshStatus(); });
    await settle();
  }
  async function deliver(args: Record<string, unknown> = offer) {
    await act(async () => { await mocks.toolHandler?.({ runId: "run-1", requestId: "offer-1", name: "offer_writing_help", args }); });
    expect(current.writingOffer).toBeNull();
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
  }
  it("returns a promised thought on clear prose only after publishing a grounded offer", async () => {
    const memory: agent.NoteMemory = { documentId: "my-trip", revision: 6, entries: [{
      key: "opening", kind: "thought", status: "waiting", quote: "Trip plan",
      summary: "Bring back a quieter opening", next: null,
    }] };
    vi.mocked(agent.getNoteMemory).mockResolvedValueOnce(memory);
    vi.mocked(agent.reviewWriting).mockResolvedValueOnce({ revisit: true, focus: null, anchor: null, route: "fast" });
    await readyWithModels();
    await act(async () => { await current.startCompanion(); });
    expect(agent.startRun).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true, computerAccess: false }));
    expect(current.writingTarget).toBeNull();
    await act(async () => { await mocks.toolHandler?.({ runId: "run-1", requestId: "offer", name: "offer_writing_help",
      args: { ...offer, thought_key: "opening" } }); });
    expect(agent.returnThought).not.toHaveBeenCalled();
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
    expect(current.writingOffer?.prepared.offer.replacement).toBe("A quieter trip");
    expect(agent.returnThought).toHaveBeenCalledWith("/notes", "my-trip", READY.account!.email, 6, "opening", "A quieter trip");
    expect(editor.getText()).toBe("Trip plan");
  });
  it("routes simple proposals to Luna and applies only on explicit acceptance", async () => {
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("rewrite"); });
    expect(agent.classifyInlineContext).toHaveBeenCalledOnce();
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
      model: "gpt-6-luna", readOnly: true, sessionId: null, webAccess: false, computerAccess: false,
    }));
    await deliver();
    expect(current.writingOffer?.prepared.offer).toEqual(offer);
    expect(current.writingOfferDraft).toBe("A quieter trip");
    expect(editor.getText()).toBe("Trip plan");
    expect(current.conversation.items).toEqual([]);
    act(() => current.acceptWritingOffer("A thoughtful trip"));
    expect(editor.getText()).toBe("A thoughtful trip");
    expect(current.writingOffer).toBeNull();
    act(() => editor.commands.undo());
    expect(editor.getText()).toBe("Trip plan");
  });
  async function backgroundOffer(args: typeof offer) {
    await readyWithModels();
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "clarity", anchor: 0, route: "fast" });
    await act(async () => { await current.startCompanion(); });
    await deliver(args);
  }
  it.each([true, false])("only discards a rejected automatic proposal when the provider echoes its validation error (%s)", async (echo) => {
    await readyWithModels();
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "clarity", anchor: 0, route: "fast" });
    await act(async () => { await current.startCompanion(); });
    await act(async () => {
      await mocks.toolHandler?.({ runId: "run-1", requestId: "bad", name: "offer_writing_help", args: { kind: "rewrite" } });
    });
    const rejection = vi.mocked(agent.toolRespond).mock.lastCall!;
    expect(rejection).toEqual(["bad", false, expect.stringContaining("missing or unexpected fields")]);
    const message = echo ? rejection[2] : "Lost connection.";
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "error", kind: "other", message } }));
    expect(current.conversation.error).toEqual(echo ? null : { kind: "other", message });
    expect(current.writingOffer).toBeNull();
    expect(editor.getText()).toBe("Trip plan");
  });
  it("makes a short unrequested rewrite itself, away from the writer's cursor, and takes it back on Undo", async () => {
    act(() => { editor.commands.setContent("<p>Trip plan</p><p>Pack light.</p>"); editor.commands.setTextSelection(14); });
    await backgroundOffer(offer);
    expect(editor.getText()).toBe("A quieter trip\n\nPack light.");
    expect(current.writingOffer).toBeNull();
    expect(current.writingSuggestion).toMatchObject({ applied: true, text: "Give the opening a clearer direction." });
    // The writer's cursor stays where they left it.
    expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.doc.content.size)).toBe("ck light.");
    act(() => current.undoAppliedSuggestion());
    expect(editor.getText()).toBe("Trip plan\n\nPack light.");
    expect(current.writingSuggestion).toBeNull();
    // An undone change is remembered, so the agent does not make it again.
    vi.useFakeTimers();
    act(() => editor.commands.insertContent("x"));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(agent.reviewWriting).toHaveBeenLastCalledWith(expect.objectContaining({ dismissed: ["Give the opening a clearer direction."] }));
  });
  it("only offers a rewrite from a check that could read the web", async () => {
    act(() => { editor.commands.setContent("<p>Trip plan</p><p>Pack light.</p>"); editor.commands.setTextSelection(14); });
    await readyWithModels();
    act(() => current.setWebAccess(true));
    // An evidence check is the one background run allowed to research.
    vi.mocked(agent.reviewWriting).mockResolvedValue({ focus: "evidence", anchor: 0, route: "fast" });
    await act(async () => { await current.startCompanion(); });
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true, webAccess: true }));
    await deliver(offer);
    expect(editor.getText()).toBe("Trip plan\n\nPack light.");
    expect(current.writingOffer?.prepared.offer).toEqual(offer);
  });
  it("only offers a rewrite of the sentence the writer is in", async () => {
    act(() => editor.commands.setTextSelection(3));
    await backgroundOffer(offer);
    expect(editor.getText()).toBe("Trip plan");
    expect(current.writingOffer?.prepared.offer).toEqual(offer);
    expect(current.writingSuggestion?.applied).toBeUndefined();
  });
  it("only offers a rewrite too long to land unread", async () => {
    const long = { ...offer, replacement: "A quieter trip ".repeat(30).trim() };
    act(() => { editor.commands.setContent("<p>Trip plan</p><p>Pack light.</p>"); editor.commands.setTextSelection(14); });
    await backgroundOffer(long);
    expect(editor.getText()).toBe("Trip plan\n\nPack light.");
    expect(current.writingOffer?.prepared.offer).toEqual(long);
  });
  it("lets a newer check replace an unread offer, but not one the writer has started rewording", async () => {
    act(() => editor.commands.setTextSelection(3));
    await backgroundOffer(offer);
    vi.useFakeTimers();
    const pause = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(15000); }); };
    const reviews = () => vi.mocked(agent.reviewWriting).mock.calls.length;
    const before = reviews();
    act(() => { editor.commands.setTextSelection(editor.state.doc.content.size - 1); editor.commands.insertContent(" More."); });
    await pause();
    expect(reviews()).toBe(before + 1);
    act(() => current.setWritingOfferDraft("My own wording"));
    act(() => editor.commands.insertContent(" Again."));
    await pause();
    expect(reviews()).toBe(before + 1);
  });
  it("uses the selected model for heavy work and the same model for delegated research", async () => {
    await readyWithModels();
    act(() => { current.setModel("gpt-x"); current.setWebAccess(true); });
    vi.mocked(agent.classifyInlineContext).mockResolvedValueOnce({ intent: "research", confidence: 0.98, route: "deep" });
    await act(async () => { await current.requestWritingHelp("evidence"); });
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ model: "gpt-x", researchModel: "gpt-x", webAccess: true, readOnly: true }));
  });
  it.each([false, true])("keeps offline challenges read-only and scoped to the note (switched: %s)", async switched => {
    await readyWithModels();
    act(() => current.setWebAccess(false));
    const before = editor.state.doc;
    const from = 1 + editor.getText().indexOf(offer.quote);
    await act(async () => { await current.requestWritingHelp("challenge"); });
    expect(agent.startRun).not.toHaveBeenCalled();
    await act(async () => { await current.requestWritingHelp("challenge", { focus: { from, to: from + offer.quote.length } }); });
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true, webAccess: false }));
    expect(agent.classifyInlineContext).not.toHaveBeenCalled();
    if (switched) editor.storage.scratchDocument.session++;
    await deliver({ ...offer, kind: "evidence", replacement: null,
      trace: [{ quote: offer.quote, reading: "An assumption.", sure: false, role: "tensions" }] });
    if (switched) expect(current.writingOffer).toBeNull();
    else expect(current.writingOffer?.prepared.offer.sources).toEqual([]);
    expect(editor.state.doc).toBe(before);
  });
  it("looks across the whole note when asked about it rather than the passage at the cursor", async () => {
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("question", { whole: true }); });
    const prompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(prompt).toContain("Look across the whole note");
    expect(prompt).not.toContain("Work on the passage I highlighted");
  });
  it("anchors other help on a highlight in that passage", async () => {
    await readyWithModels();
    const from = 1 + editor.getText().indexOf("Trip plan");
    await act(async () => { await current.requestWritingHelp("rewrite", { focus: { from, to: from + "Trip plan".length } }); });
    // Help the writer asked for, which the panel shows working; a background check stays in the header.
    expect(current.companionRequested).toBe(true);
    const prompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(prompt).toContain("Work on the passage I highlighted");
    expect(prompt).toContain('"highlighted":"Trip plan"');
  });
  it("traces the argument in a highlighted passage and opens the map of the answer", async () => {
    await readyWithModels();
    Element.prototype.scrollIntoView = vi.fn();
    const text = editor.getText();
    const from = 1 + text.indexOf("Trip plan");
    await act(async () => { await current.requestWritingHelp("outcome", { focus: { from, to: from + "Trip plan".length } }); });
    const prompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(prompt).toContain("Work back from the passage I highlighted");
    expect(prompt).toContain('"highlighted":"Trip plan"');
    const traced = { ...offer, kind: "question", replacement: null, question: "Where does the trip go?",
      trace: [{ quote: "Trip plan", reading: "You open with a plan.", sure: false }] };
    vi.useFakeTimers();
    await deliver(traced);
    // It opens playing from the first step, one step at a time, and stops at the outcome.
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(1400); });
    expect(current.argumentMap).toEqual({ id: "run-1", active: 1, playing: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(current.argumentMap?.active).toBe(1);
    vi.useRealTimers();
    // Picking a step takes over; closing and opening plays it again.
    act(() => current.focusArgumentStep(0));
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: false });
    act(() => current.toggleArgumentMap());
    expect(current.argumentMap).toBeNull();
    act(() => current.toggleArgumentMap());
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });
  });
  it("works back from a highlight through the conversation, accepting only steps the ledger holds", async () => {
    await readyWithModels();
    await act(async () => { await current.send("Make the trip plan quieter"); });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
    const from = 1 + editor.getText().indexOf("Trip plan");
    await act(async () => { await current.requestWritingHelp("outcome", { focus: { from, to: from + "Trip plan".length } }); });
    const prompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(prompt).toContain('"ledger":[{"kind":"you","label":"You said","text":"Make the trip plan quieter","id":"e1"}]');
    const runId = "run-1";
    const traced = { ...offer, kind: "question", replacement: null, question: "Is quieter still the aim?",
      trace: [{ quote: "trip plan quieter", reading: "You asked for a quieter trip.", sure: true, source: "e1" }] };
    await act(async () => { await mocks.toolHandler?.({ runId, requestId: "offer-2", name: "offer_writing_help", args: traced }); });
    expect(agent.toolRespond).toHaveBeenLastCalledWith("offer-2", true, expect.any(String));
    act(() => mocks.eventHandler?.({ runId, event: { type: "done", stopReason: "completed" } }));
    await settle();
    expect(current.writingOffer?.prepared.provenance[0]?.kind).toBe("you");
    expect(current.argumentMap).toEqual({ id: runId, active: 0, playing: true });
    // The map joins the conversation, which gets a saved session to keep it in, and what it learned joins memory.
    const record = current.conversation.items.find(item => item.type === "trace");
    expect(record).toMatchObject({ id: `trace:${runId}`, requested: "outcome", outcome: { text: "Trip plan", paragraphs: 1 }, corrections: [] });
    await settle();
    expect(agent.beginConversation).toHaveBeenCalledWith("trip", "Traced: Trip plan");
    expect(agent.saveConversation).toHaveBeenLastCalledWith("session-traced", expect.arrayContaining([expect.objectContaining({ type: "trace" })]));
    expect(agent.recordTraceMemory).toHaveBeenCalledWith("/notes", "test-document", expect.any(String),
      { kind: "insight", quote: "Trip plan", outcome: "Trip plan", learned: offer.explanation });

    // Correcting a step keeps the writer's words on the map and as what they meant.
    vi.mocked(agent.recordTraceMemory).mockClear();
    await act(async () => { await current.requestWritingHelp("realign", { answer: "I meant a slow trip.", step: 0 }); });
    expect(current.conversation.items.find(item => item.type === "trace")).toMatchObject({
      corrections: [{ step: 0, quote: "trip plan quieter", readAs: "You asked for a quieter trip.", meant: "I meant a slow trip." }] });
    expect(agent.recordTraceMemory).toHaveBeenCalledWith("/notes", "test-document", expect.any(String),
      { kind: "meaning", quote: "trip plan quieter", meant: "I meant a slow trip.", read_as: "You asked for a quieter trip." });
    act(() => mocks.eventHandler?.({ runId, event: { type: "done", stopReason: "completed" } }));
    await settle();

    // The next message to the main agent carries the map once.
    await act(async () => { await current.send("Now tighten the opening"); });
    const sent = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(sent).toContain("Since your last turn, the writer traced arguments");
    expect(sent).toContain("The writer corrected step 1");
    expect(sent).toContain("The writer's message:\nNow tighten the opening");
    expect(current.conversation.items.find(item => item.type === "trace")).toMatchObject({ delivered: true });
    expect([...current.conversation.items].reverse().find(item => item.type === "user")).toMatchObject({ text: "Now tighten the opening" });
  });
  it("takes Show passage to where the agent got lost, and tints it while the card is looked at", async () => {
    await readyWithModels();
    Element.prototype.scrollIntoView = vi.fn();
    editor.commands.setContent("<p>First premise.</p><p>Trip plan</p>");
    await act(async () => { await current.requestWritingHelp("question"); });
    await deliver({ ...offer, kind: "question", replacement: null, question: "Why?",
      trace: [{ quote: "First premise.", reading: "You start here.", sure: true, source: null }] });
    const { offerPassageState } = await import("../components/editor/ArgumentMap");
    act(() => current.highlightWritingOffer(true));
    const source = current.writingOffer!.prepared.source;
    expect(offerPassageState(editor)).toEqual({ ...source, flash: 0 });
    act(() => current.showWritingOffer());
    expect(offerPassageState(editor)).toMatchObject({ ...source, flash: expect.any(Number) });
    expect(offerPassageState(editor)!.flash).toBeGreaterThan(0);
    // The card's passage, not the first step of the trace.
    expect(editor.state.doc.textBetween(source.from, source.to)).toBe("Trip plan");
    act(() => current.highlightWritingOffer(false));
    expect(offerPassageState(editor)).toBeNull();
  });
  it("sends a correction to a misread step with the earlier reasoning", async () => {
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("rewrite"); });
    await deliver({ ...offer, trace: [{ quote: "Trip plan", reading: "You want a busy trip.", sure: true }] });
    expect(current.argumentMap).toBeNull();
    await act(async () => { await current.requestWritingHelp("realign", { answer: "I want a slow one.", step: 0 }); });
    const prompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(prompt).toContain('you read "Trip plan" as: You want a busy trip.');
    expect(prompt).toContain("I meant: I want a slow one.");
    expect(prompt).toContain('"correctedStep":1');
  });
  it("supplies the conversation ledger to question and realign traces, re-delivers late corrections, and reloads saved maps", async () => {
    await readyWithModels();
    await act(async () => { await current.send("Keep the coastal route."); });
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "We can anchor the route at Big Sur." } });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
    });
    await settle();

    // Forward "Trace my argument" now receives the conversation ledger.
    await act(async () => { await current.requestWritingHelp("question"); });
    const questionPrompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(questionPrompt).toContain('"text":"Keep the coastal route."');
    expect(questionPrompt).toContain('"text":"We can anchor the route at Big Sur."');
    await deliver({
      ...offer,
      kind: "question",
      replacement: null,
      question: "Why Big Sur?",
      trace: [{ quote: "anchor the route at Big Sur", reading: "We discussed Big Sur.", sure: true, source: "e2" }],
    });
    expect(current.writingOffer?.prepared.provenance[0]?.kind).toBe("chat");

    const savedTrace = current.conversation.items.find(item => item.type === "trace")!;
    expect(savedTrace).toBeDefined();

    // A coedit check-in delivers the map to the main agent without closing the open offer;
    // correcting a step afterward clears `delivered` so the writer's next message carries it.
    await act(async () => { await current.send("Document activity", false, "coedit", { checkIn: true }); });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
    expect(current.conversation.items.find(item => item.type === "trace")).toMatchObject({ delivered: true });

    await act(async () => { await current.requestWritingHelp("realign", { answer: "Big Sur is a day stop, not the hub.", step: 0 }); });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
    expect(current.conversation.items.find(item => item.type === "trace")?.delivered).toBeUndefined();

    await act(async () => { await current.send("Update the itinerary"); });
    expect(vi.mocked(agent.startRun).mock.lastCall![0].prompt).toContain("Big Sur is a day stop, not the hub.");
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();

    // Reloading a saved conversation preserves valid trace records and drops corrupt ones.
    vi.mocked(agent.loadConversation).mockResolvedValueOnce([
      { id: "u-saved", type: "user", text: "Keep the coastal route." },
      { ...savedTrace, delivered: true },
      { id: "trace:corrupt", type: "trace", offer: { quote: 123 } },
    ]);
    await act(async () => { await current.openConversation("session-saved"); });
    const reloaded = current.conversation.items.filter(item => item.type === "trace");
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({ id: savedTrace.id, delivered: true });
  });
  it("reanchors saved meaning quotes in working memory as the writer edits the passage", async () => {
    vi.mocked(agent.getNoteMemory).mockResolvedValue({
      documentId: "test-document",
      revision: 1,
      entries: [{ key: "meaning-trip", kind: "choice", status: "open", summary: "The writer means: A slow trip", quote: "Trip plan", next: null }],
    });
    await readyWithModels();
    await settle();

    // Editing inside the anchored quote updates its saved quote after idle.
    vi.useFakeTimers();
    act(() => {
      const pos = 1 + editor.getText().indexOf("plan");
      editor.view.dispatch(editor.state.tr.insertText("coastal ", pos));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
    await settle();
    expect(agent.recordTraceMemory).toHaveBeenCalledWith("/notes", "test-document", "me@example.com", {
      kind: "reanchor",
      key: "meaning-trip",
      quote: "Trip coastal plan",
    });
    vi.useRealTimers();
  });
  it("opens chat-authored argument maps, passes open maps to chat, and confirms unsure steps in one click", async () => {
    await readyWithModels();
    editor.commands.setContent("<p>Premise one.</p><p>Trip plan</p>");

    // A main chat turn that maps the argument opens the margin map and saves the trace record.
    await act(async () => { await current.send("Map how my argument connects"); });
    await act(async () => {
      await mocks.toolHandler?.({
        runId: "run-1",
        requestId: "chat-map-1",
        name: "offer_writing_help",
        args: {
          ...offer,
          kind: "question",
          replacement: null,
          question: "How does Premise one lead to Trip plan?",
          trace: [{ quote: "Premise one.", reading: "Assumed premise.", sure: false, source: null, leads_to: null, role: "supports" }],
        },
      });
    });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });
    expect(current.writingOffer?.prepared.offer.trace[0].sure).toBe(false);
    expect(current.conversation.items.find(item => item.type === "trace")).toMatchObject({ requested: "chat", delivered: true });

    // Confirming an unsure assumption turns it solid immediately and saves it to working memory.
    vi.mocked(agent.recordTraceMemory).mockClear();
    act(() => current.confirmArgumentStep(0));
    expect(current.writingOffer?.prepared.offer.trace[0].sure).toBe(true);
    expect(agent.recordTraceMemory).toHaveBeenCalledWith("/notes", "test-document", "me@example.com", {
      kind: "meaning",
      quote: "Premise one.",
      meant: "Assumed premise.",
      read_as: "",
    });
    expect(current.conversation.items.find(item => item.type === "trace")).toMatchObject({
      confirmed: [{ step: 0, quote: "Premise one.", reading: "Assumed premise." }],
    });
  });
  it("suppresses a background check-in gap already answered in conversation and supports 1-click source checks on unsure steps", async () => {
    editor.commands.setContent("<p>Latency dropped 40%.</p><p>Pack light.</p>");
    editor.commands.setTextSelection(30);
    await readyWithModels();

    // Earlier conversation turn answers the latency question.
    await act(async () => { await current.send("The 40% drop refers to p99 tail latency."); });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    await settle();

    // A background check-in later tries to surface that same uncertainty as a question gap: it is suppressed, keeping starters.
    vi.mocked(agent.reviewWriting).mockResolvedValueOnce({ focus: "clarity", anchor: 0, route: "fast" });
    await act(async () => { await current.startCompanion(); });
    const checkInPrompt = vi.mocked(agent.startRun).mock.lastCall![0].prompt;
    expect(checkInPrompt).toContain("p99 tail latency");
    await act(async () => {
      await mocks.toolHandler?.({
        runId: "run-1",
        requestId: "offer-dup",
        name: "offer_writing_help",
        args: {
          ...offer,
          kind: "question",
          quote: "Latency dropped 40%.",
          replacement: null,
          question: "Is this p99 latency?",
          trace: [{ quote: "Latency dropped 40%.", reading: "I took this as p99 latency.", sure: false }],
        },
      });
    });
    act(() => {
      mocks.eventHandler?.({
        runId: "run-1",
        event: { type: "text_delta", text: "Starters:\nCompare median latency\nAdd benchmark setup" },
      });
      mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } });
    });
    await settle();
    expect(current.writingOffer).toBeNull();
    expect(current.writingStarters).toEqual(["Compare median latency", "Add benchmark setup"]);

    // For a genuine new unsure step, 1-click "Check a source" runs web evidence targeted at that step's assumption.
    act(() => current.setWebAccess(true));
    await act(async () => { await current.requestWritingHelp("rewrite"); });
    await deliver({
      ...offer,
      quote: "Latency dropped 40%.",
      replacement: "Tail latency fell by 40%.",
      trace: [{ quote: "Pack light.", reading: "Assumed mobile cold-start budget under 200ms.", sure: false }],
    });
    expect(current.writingOffer?.prepared.offer.trace[0].sure).toBe(false);
    await act(async () => { await current.requestWritingHelp("evidence", { step: 0 }); });
    const evidenceCall = vi.mocked(agent.startRun).mock.lastCall![0];
    expect(evidenceCall.webAccess).toBe(true);
    expect(evidenceCall.prompt).toContain('Check a source for step 1 of how you read this note ("Pack light.")');
    expect(evidenceCall.prompt).toContain("Assumed mobile cold-start budget under 200ms.");
  });
  it("marks an offer stale when its passage changes and prevents acceptance", async () => {
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("rewrite"); });
    await deliver();
    act(() => editor.commands.setContent("<p>A different thought</p>"));
    expect(current.writingOffer?.stale).toBe(true);
    act(() => current.acceptWritingOffer());
    expect(editor.getText()).toBe("A different thought");
  });
  it("keeps the map through an edit to a traced passage, pauses and resumes it, and puts a kept map back on the note", async () => {
    editor.commands.setContent("<p>Pack light.</p><p>Trip plan</p>");
    Element.prototype.scrollIntoView = vi.fn();
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("question"); });
    await deliver({ ...offer, kind: "question", replacement: null, question: "Where does the trip go?",
      trace: [{ quote: "Pack light.", reading: "You start with the bags.", sure: true }] });
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });

    // Pausing holds the step being read; playing again carries on from it, or from the top once it has finished.
    act(() => current.playArgumentMap());
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: false });
    act(() => current.focusArgumentStep(1));
    act(() => current.playArgumentMap());
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });

    // The map is an invitation to fix what it points at. Fixing a step's passage must not take the map away.
    act(() => { editor.commands.insertContentAt(6, "very "); });
    expect(editor.getText()).toContain("Pack very light.");
    expect(current.writingOffer).toMatchObject({ stale: false, prepared: { edited: [true] } });
    const kept = current.writingOffer!.prepared.trace[0]!;
    expect(editor.state.doc.textBetween(kept.from, kept.to)).toBe("Pack very light.");
    expect(current.argumentMap?.id).toBe("run-1");

    // A map kept in the conversation goes back on the note after its card is gone, finding its passages by their
    // text: the step that no longer reads as quoted is kept, without a place.
    const record = current.conversation.items.find(item => item.type === "trace") as TraceRecord;
    act(() => current.dismissWritingSuggestion());
    expect(current.writingOffer).toBeNull();
    act(() => current.reopenTrace(record));
    expect(current.writingOffer).toMatchObject({ id: "run-1", stale: false, prepared: { trace: [null], edited: [true] } });
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });

    // Without the passage the map led to there is nothing to anchor it to, and the writer is told why.
    const failed = vi.spyOn(toast, "error").mockImplementation(() => "");
    act(() => current.dismissWritingSuggestion());
    act(() => { editor.commands.setContent("<p>A different thought</p>"); });
    act(() => current.reopenTrace(record));
    expect(current.writingOffer).toBeNull();
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("can't be shown on the note"));
    failed.mockRestore();
  });
  it("stops playback when the note is typed in, reads the open card's steps, and keeps a card being answered", async () => {
    editor.commands.setContent("<p>Pack light.</p><p>Bring a map.</p><p>Trip plan</p>");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("question"); });
    await deliver({ ...offer, kind: "question", replacement: null, question: "Where does the trip go?", trace: [
      { quote: "Pack light.", reading: "You start with the bags.", sure: false },
      { quote: "Bring a map.", reading: "You expect to get lost.", sure: true }] });
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });

    // Playback scrolls each step into view. Left running while the writer types, it would pull the page off their caret.
    act(() => { editor.commands.insertContentAt(editor.state.doc.content.size - 1, "s"); });
    expect(current.writingOffer?.stale).toBe(false);
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: false });

    // A map kept in the conversation lists the same step numbers; the panel follows the open card's row.
    const panel = document.body.appendChild(document.createElement("div"));
    panel.className = "agent-panel";
    panel.innerHTML = '<div id="kept" data-trace-step="1"></div><div id="live" data-trace-live="true" data-trace-step="1"></div>';
    act(() => current.focusArgumentStep(1));
    const rows = scrolled.mock.contexts.map(element => (element as Element).id).filter(Boolean);
    expect(rows).toEqual(["live"]);
    panel.remove();

    // An assumption about a sentence the writer has since reworded can't be confirmed as it stood.
    act(() => { editor.commands.insertContentAt(6, "very "); });
    expect(current.writingOffer?.prepared.edited).toEqual([true, false]);
    act(() => current.confirmArgumentStep(0));
    expect(current.writingOffer?.prepared.offer.trace[0].sure).toBe(false);
    expect(current.writingOffer?.prepared.confirmedSteps).toBeUndefined();

    // Half an answer is written. Its own map reopens over it; another map is refused, so the answer isn't lost.
    const record = current.conversation.items.find(item => item.type === "trace") as TraceRecord;
    const refused = vi.spyOn(toast, "error").mockImplementation(() => "");
    act(() => current.setWritingOfferDraft("Somewhere quiet"));
    act(() => current.toggleArgumentMap());
    expect(current.argumentMap).toBeNull();
    act(() => current.reopenTrace(record));
    expect(current.argumentMap).toEqual({ id: "run-1", active: 0, playing: true });
    expect(current.writingOfferDraft).toBe("Somewhere quiet");
    act(() => current.reopenTrace({ ...record, id: "trace:other", offerId: "other" }));
    expect(current.writingOffer?.id).toBe("run-1");
    expect(current.writingOfferDraft).toBe("Somewhere quiet");
    expect(refused).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("isn't lost"));

    // A question the writer already answered comes back saying so, and keeps saying so as the note changes.
    act(() => current.dismissWritingSuggestion());
    act(() => current.reopenTrace({ ...record, answer: "The coast." }));
    expect(current.writingOffer?.prepared.answered).toBe("The coast.");
    act(() => { editor.commands.insertContentAt(1, "Always "); });
    expect(current.writingOffer).toMatchObject({ stale: false, prepared: { answered: "The coast." } });

    // The writer is told what is actually in the way: here the passage is in the note twice.
    act(() => current.dismissWritingSuggestion());
    act(() => { editor.commands.setContent("<p>Trip plan</p><p>Trip plan</p>"); });
    act(() => current.reopenTrace(record));
    expect(current.writingOffer).toBeNull();
    expect(refused).toHaveBeenLastCalledWith(expect.stringContaining("more than once"));
    refused.mockRestore();
  });
  it("puts a map traced back from a highlight on the note with its highlight, found again by its text", async () => {
    await readyWithModels();
    Element.prototype.scrollIntoView = vi.fn();
    const from = 1 + editor.getText().indexOf("Trip plan");
    await act(async () => { await current.requestWritingHelp("outcome", { focus: { from, to: from + "Trip plan".length } }); });
    await deliver({ ...offer, kind: "question", replacement: null, question: "Where does the trip go?",
      trace: [{ quote: "Trip plan", reading: "You open with a plan.", sure: true }] });
    const record = current.conversation.items.find(item => item.type === "trace") as TraceRecord;
    expect(record.outcome?.text).toBe("Trip plan");
    act(() => current.dismissWritingSuggestion());
    // Positions saved with the map would be wrong by now; the highlight's words are still there.
    act(() => { editor.commands.insertContentAt(0, "<p>A new opening.</p>"); });
    act(() => current.reopenTrace(record));
    const outcome = current.writingOffer!.prepared.outcome!;
    expect(editor.state.doc.textBetween(outcome.from, outcome.to)).toBe("Trip plan");
  });
  it("rejects invented anchors before a card can become actionable", async () => {
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("rewrite"); });
    await deliver({ ...offer, quote: "Not in this note" });
    expect(agent.toolRespond).toHaveBeenCalledWith("offer-1", false, expect.any(String));
    expect(current.writingOffer).toBeNull();
  });
  it("discards a prepared offer if the passage changes before completion", async () => {
    await readyWithModels();
    await act(async () => { await current.requestWritingHelp("rewrite"); });
    await act(async () => { await mocks.toolHandler?.({ runId: "run-1", requestId: "offer-1", name: "offer_writing_help", args: offer }); });
    act(() => editor.commands.setContent("<p>Changed while working</p>"));
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));
    expect(current.writingOffer).toBeNull();
    expect(current.writingSuggestion).toBeNull();
  });
});

it("coalesces repeated explicit offer requests while the classifier is pending", async () => {
  await act(async () => { await current.refreshStatus(); });
  await settle();
  let resolve!: (value: agent.InlineDecision) => void;
  vi.mocked(agent.classifyInlineContext).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  let first!: Promise<void>;
  act(() => { first = current.requestWritingHelp("question"); });
  await act(async () => { await current.requestWritingHelp("question"); });
  expect(agent.classifyInlineContext).toHaveBeenCalledOnce();
  expect(agent.startRun).not.toHaveBeenCalled();
  await act(async () => { resolve({ intent: "suggest", confidence: .95, route: "fast" }); await first; });
  expect(agent.startRun).toHaveBeenCalledOnce();
});

describe("AgentProvider steer", () => {
  const texts = () => current.conversation.items.map((item) => ("text" in item ? item.text : item.type));

  it("hands the working agent a message, shows it, and lets the reply continue after it", async () => {
    act(() => current.toggle());
    await settle();
    await act(async () => { await current.send("Plan the trip"); });
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Drafting" } }));

    await act(async () => { expect(await current.steer("  Keep it to two days  ")).toBe(true); });
    expect(agent.steerRun).toHaveBeenCalledWith("run-1", "Keep it to two days");
    expect(agent.startRun).toHaveBeenCalledOnce();
    expect(current.conversation.runId).toBe("run-1");

    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "text_delta", text: "Two days it is." } }));
    expect(texts().slice(-3)).toEqual(["Drafting", "Keep it to two days", "Two days it is."]);
  });

  it("steers nothing when no request is running, and keeps the message when Codex refuses", async () => {
    act(() => current.toggle());
    await settle();
    await act(async () => { expect(await current.steer("Keep it short")).toBe(false); });
    expect(agent.steerRun).not.toHaveBeenCalled();

    await act(async () => { await current.send("Plan the trip"); });
    const before = current.conversation.items.length;
    vi.mocked(agent.steerRun).mockRejectedValueOnce("The agent has already finished. Send this as a new message.");
    await act(async () => { expect(await current.steer("Keep it short")).toBe(false); });
    expect(current.conversation.items).toHaveLength(before);
    await act(async () => { expect(await current.steer("   ")).toBe(false); });
    expect(agent.steerRun).toHaveBeenCalledOnce();
  });
});

describe("AgentProvider permission modes", () => {
  it("loads and persists the global mode, lets a chat override it, and resets on new conversation", async () => {
    vi.mocked(notes.getSettings).mockResolvedValue({ agentPermissionMode: "auto" } as never);
    await act(async () => {
      root.render(
        <AgentProvider key="perm-test" editorRef={{ current: editor }} editor={editor}>
          <Probe />
        </AgentProvider>,
      );
    });
    await settle();
    act(() => current.toggle());
    await settle();
    expect(current.permissionMode).toBe("auto");
    expect(current.chatPermissionMode).toBeNull();
    expect(current.effectivePermissionMode).toBe("auto");

    // Global default drives interactive runs when no chat override is set.
    await act(async () => { await current.send("Check this"); });
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
      permissionMode: "auto",
      readOnly: false,
    }));
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));

    // Per-chat override applies to the active chat without changing global settings.
    act(() => current.setChatPermissionMode("full_access"));
    expect(current.permissionMode).toBe("auto");
    expect(current.chatPermissionMode).toBe("full_access");
    expect(current.effectivePermissionMode).toBe("full_access");
    await act(async () => { await current.send("Run the build"); });
    expect(agent.startRun).toHaveBeenLastCalledWith(expect.objectContaining({
      permissionMode: "full_access",
      readOnly: false,
    }));
    act(() => mocks.eventHandler?.({ runId: "run-1", event: { type: "done", stopReason: "completed" } }));

    // Starting a new conversation clears the per-chat override back to the global default.
    act(() => current.newConversation());
    expect(current.chatPermissionMode).toBeNull();
    expect(current.effectivePermissionMode).toBe("auto");

    // Updating the global setting persists agentPermissionMode.
    act(() => current.setPermissionMode("read_only"));
    await settle();
    expect(current.permissionMode).toBe("read_only");
    expect(current.effectivePermissionMode).toBe("read_only");
    expect(notes.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      agentPermissionMode: "read_only",
    }));
  });
});

it("tracks overlapping reply previews and marks only the unconfirmed message as interrupted", async () => {
  await openPanel();
  await act(async () => { await current.send("Compare the teams"); });
  const emit = (event: agent.AgentEvent) => act(() => { mocks.eventHandler?.({ runId: "run-1", event }); });
  emit({ type: "reply_text", messageId: "design", text: "Design reviewed", complete: false });
  emit({ type: "reply_text", messageId: "support", text: "Support joined", complete: false });
  const [first, second] = current.conversation.items.filter(item => item.type === "text");
  expect(current.conversation.pendingReplies).toEqual(new Set([first.id, second.id]));
  emit({ type: "reply_text", messageId: "design", text: "Design reviewed three reports.", complete: true });
  expect(current.conversation.pendingReplies).toEqual(new Set([second.id]));
  emit({ type: "done", stopReason: "completed" });
  await settle();
  expect(current.conversation.pendingReplies).toBeUndefined();
  const [design, support] = current.conversation.items.filter(item => item.type === "text");
  expect(design.text).toBe("Design reviewed three reports.");
  expect(design.stopped).toBeFalsy();
  expect(support.stopped).toBe(true);
  expect(current.conversation.cancelled).toBe(true);
});

it.each(["text_delta", "reply_text"] as const)("marks interrupted %s before a thought", async kind => {
  await openPanel();
  await act(async () => {
    await current.send("Plan the trip");
  });
  const emit = (event: agent.AgentEvent) =>
    act(() => {
      mocks.eventHandler?.({ runId: "run-1", event });
    });
  const text = "The booking covers the first";
  emit(kind === "text_delta" ? { type: kind, text } : { type: kind, text, messageId: "reply", complete: false });
  emit({ type: "thinking_delta", text: "Checking the date." });
  await act(async () => {
    await current.stop();
  });
  emit({ type: "done", stopReason: "cancelled" });
  await settle();
  expect(current.conversation.cancelled).toBe(true);
  expect(current.conversation.items.find(i => i.type === "text" && i.text === text)).toMatchObject({
    text,
    stopped: true,
  });
});

it.each([false, true])(
  "leaves an unfinished preview interrupted when a run ends (final snapshot provided = %s)",
  async complete => {
    await openPanel();
    await act(async () => {
      await current.send("Plan the trip");
    });
    const emit = (event: agent.AgentEvent) =>
      act(() => {
        mocks.eventHandler?.({ runId: "run-1", event });
      });
    emit({ type: "reply_text", messageId: "m", text: "The pilot included", complete: false });
    if (complete)
      emit({ type: "reply_text", messageId: "m", text: "The pilot included eight reports.", complete: true });
    emit({ type: "done", stopReason: "completed" });
    await settle();
    const answer = current.conversation.items.find(i => i.type === "text" && i.text.startsWith("The pilot"));
    if (complete) {
      expect(answer).toMatchObject({ text: "The pilot included eight reports." });
      expect(answer?.type === "text" && !!answer.stopped).toBe(false);
    } else if (answer) {
      expect(answer).toMatchObject({ stopped: true });
    }
  },
);
