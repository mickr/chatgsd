// @vitest-environment jsdom
import { act, useCallback, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentChanges, ScratchDocument, attachRange } from "../editor/AgentChanges";
import { AgentDocumentProvider } from "../../context/AgentDocumentContext";
import { TooltipProvider } from "../ui";
import { AgentPanel } from "./AgentPanel";
import { useAgentPanelShortcut } from "./useAgentPanelShortcut";
import type * as AgentContext from "../../context/AgentContext";
import { captureRunBinding, executeDocumentTool } from "../../lib/agent/documentTools";
import { prepareWritingOffer } from "../../lib/agent/writingOffers";
import { invoke } from "@tauri-apps/api/core";

const state = vi.hoisted(() => ({ agent: {} as Record<string, unknown>, skills: [] as unknown[] }));
vi.mock("../../context/AgentContext", async (original) => ({
  ...await original<typeof AgentContext>(),
  useAgent: () => state.agent,
}));
vi.mock("../../context/SkillsContext", () => ({
  useSkills: () => ({ skills: state.skills }),
}));
vi.mock("../../context/McpContext", () => ({
  useMcp: () => ({ servers: [], error: null, refresh: vi.fn() }),
}));
vi.mock("../../context/NotesContext", () => ({
  useOptionalNotes: () => ({ currentNote: { id: "note", title: "Note" }, selectNote: vi.fn() }),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
let editor: Editor;
const ENGINE_ROOM_SIGNED_OUT = {
  status: "signed_out", serverUrl: "https://engineroom.sh", account: null, webSearch: false, detail: null,
};

function Workspace() {
  const [open, setOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [request, setRequest] = useState(0);
  const pending = useRef(false);
  state.agent.composerFocusRequest = request;
  state.agent.takeComposerFocus = useCallback(() => {
    const taken = pending.current;
    pending.current = false;
    return taken;
  }, []);
  const focusPanel = useCallback(() => {
    pending.current = true;
    setOpen(true);
    setRequest(value => value + 1);
  }, []);
  state.agent.focusPanel = focusPanel;
  const focusNote = useCallback(() => {
    pending.current = false;
    editor.view.focus();
  }, []);
  const toggle = useCallback(() => {
    if (open) setOpen(false);
    else focusPanel();
  }, [open, focusPanel]);
  useAgentPanelShortcut(true, toggle, focusPanel, focusNote);
  return <TooltipProvider>
    <button onClick={toggle}>Toggle agent</button>
    <button onClick={() => setFocusMode(value => !value)}>Toggle focus mode</button>
    <AgentPanel visible={open && !focusMode} />
  </TooltipProvider>;
}

let logResized: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { logResized = callback; }
    observe() {}
    disconnect() {}
  });
  const editorElement = document.body.appendChild(document.createElement("div"));
  editor = new Editor({ element: editorElement, extensions: [StarterKit, ScratchDocument, AgentChanges], content: "<p>A note that must not become a quote.</p>" });
  editor.storage.scratchDocument.noteId = "note";
  vi.mocked(invoke).mockReset().mockResolvedValue({ intent: "discuss", confidence: 0.95, route: "fast" });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  state.agent = {
    workspaceProfile: { token: "alpha", projects: true, skills: true, mcp: true },
    editor, width: 360, composerFocusRequest: 0,
    status: { status: "ready", account: null },
    statusLoading: false, modelsLoading: false,
    model: "model", models: [{ id: "model", label: "Model" }],
    history: [], conversation: { items: [], runId: null },
    writingOffer: null, writingOfferDraft: "", writingOfferReplay: 0,
    setWritingOfferDraft: vi.fn(), requestWritingHelp: vi.fn().mockResolvedValue(undefined),
    acceptWritingOffer: vi.fn(), showWritingOffer: vi.fn(), dismissWritingSuggestion: vi.fn(),
    send: vi.fn().mockResolvedValue(true), prepareCompanionMessage: vi.fn(), setResearchActive: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined), startCompanion: vi.fn().mockResolvedValue(undefined),
    pendingQuestion: null, coediting: true, openRequest: false, companionChecking: false,
    writingFocus: null, writingTarget: null, writingSuggestion: null, writingStarters: [],
    engineRoomStatus: ENGINE_ROOM_SIGNED_OUT, engineRoomLoading: false, engineRoomModels: [],
    fastEditorHandoff: true, fastEditorModel: "", refreshEngineRoomStatus: vi.fn(),
    companionModel: "", setCompanionModel: vi.fn(), canFollowAlong: true,
  };
  state.skills = [];
  act(() => root.render(<Workspace />));
});

afterEach(() => {
  act(() => root.unmount());
  editor.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function nextFrame() {
  act(() => vi.advanceTimersByTime(20));
}

it.each(["composer", "document", "editor"])("dismisses a challenge from the %s without applying an edit", (focus) => {
  const quote = "A note that must not become a quote.";
  const prepared = prepareWritingOffer(editor, { kind: "evidence", quote, replacement: null,
    explanation: "A reader could disagree.", question: null, destination: null, sources: [],
    trace: [{ quote, reading: "An assumption.", sure: false, role: "tensions" }] }, "challenge", [],
    { from: 1, to: quote.length + 1, text: quote });
  state.agent.writingOffer = { id: "offer", prepared, stale: false };
  openPanel();
  expect(container.textContent).not.toContain("Source check");
  const target = focus === "composer" ? container.querySelector("textarea")! : focus === "editor" ? editor.view.dom : document.body;
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(state.agent.dismissWritingSuggestion).toHaveBeenCalledOnce();
  expect(state.agent.acceptWritingOffer).not.toHaveBeenCalled();
});

it("shares the current proposal and stages Add to chat in the sidebar without sending", () => {
  const prepared = prepareWritingOffer(editor, { kind: "rewrite", quote: "A note that must not become a quote.",
    replacement: "An improved sentence.", explanation: "Keep the thought direct.", question: null,
    destination: null, trace: [], sources: [] });
  state.agent.writingOffer = { id: "offer", prepared, stale: false };
  state.agent.writingOfferDraft = "The writer's revision.";
  act(() => container.querySelector("button")!.click());
  nextFrame();
  expect(container.querySelector('[aria-label="Proposed wording"]')!.textContent).toBe("The writer's revision.");
  const click = (label: string) => act(() => [...container.querySelectorAll("button")].find(button => button.textContent === label)!.click());
  click("Add to chat");
  const input = container.querySelector<HTMLTextAreaElement>('[aria-label="Message agent"]')!;
  expect(input.value).toContain("A note that must not become a quote.");
  expect(input.value).toContain("The writer's revision.");
  expect(input.value).not.toContain("An improved sentence.");
  expect(document.activeElement).toBe(input);
  expect(state.agent.send).not.toHaveBeenCalled();
  click("Show passage");
  expect(state.agent.showWritingOffer).toHaveBeenCalledOnce();
  click("Accept rewrite");
  expect(state.agent.acceptWritingOffer).toHaveBeenCalledExactlyOnceWith("The writer's revision.");
});

it("resolves a model-authored card in the sidebar without adding a duplicate", () => {
  const prepared = prepareWritingOffer(editor, { kind: "question", quote: "A note that must not become a quote.",
    replacement: null, explanation: "One connection is missing.", question: "Why does this follow?",
    destination: null, trace: [], sources: [] });
  state.agent.writingOffer = { id: "offer", prepared, stale: false };
  state.agent.writingOfferDraft = "The incentives changed.";
  state.agent.conversation = { runId: null, items: [{ id: "reply", type: "text", text: [
    "```spec", '{"op":"add","path":"/root","value":"card"}',
    '{"op":"add","path":"/elements/card","value":{"type":"WritingSuggestion","props":{"id":"offer"},"children":[]}}', "```",
  ].join("\n") }] };
  act(() => container.querySelector("button")!.click());
  nextFrame();
  expect(container.querySelectorAll(".writing-offer-card")).toHaveLength(1);
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Answer the writing question"]')!.value).toBe("The incentives changed.");
  act(() => [...container.querySelectorAll("button")].find(button => button.textContent === "Send answer")!.click());
  expect(state.agent.requestWritingHelp).toHaveBeenCalledExactlyOnceWith("question", { answer: "The incentives changed." });
  expect(state.agent.send).not.toHaveBeenCalled();
});

it("shows computer setup as a notice while leaving chat available", () => {
  state.agent.conversation = {
    items: [], runId: null,
    computerUnavailable: { message: "Enable Screen Recording.", permissions: ["screen_recording"] },
  };
  act(() => root.render(<Workspace />));
  expect(container.textContent).toContain("Computer access unavailable");
  expect(container.textContent).toContain("Chat and note editing are still available.");
  expect(container.textContent).not.toContain("Check account again");
  expect(container.querySelector("textarea")!.disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("does not suggest account recovery for unrelated errors", () => {
  state.agent.conversation = { items: [], runId: null, error: { kind: "other", message: "Connection interrupted" } };
  act(() => root.render(<Workspace />));
  expect(container.textContent).toContain("Send another message to try again.");
  expect(container.textContent).not.toContain("Check account again");
});

it("retries a writing check directly from its error", () => {
  state.agent.startCompanion = vi.fn();
  state.agent.conversation = { items: [], runId: null, error: { kind: "writing_review", message: "Decisions timed out." } };
  act(() => root.render(<Workspace />));
  act(() => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(state.agent.startCompanion).toHaveBeenCalledOnce();
  expect(state.agent.send).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Send another message");
});

it("keeps the reader’s place until they jump back to the latest reply", () => {
  act(() => container.querySelector("button")!.click());
  const log = container.querySelector<HTMLElement>('[role="log"]')!;
  Object.defineProperty(log, "scrollHeight", { value: 900 });
  for (const text of ["First", "First and second"]) {
    log.scrollTop = 12;
    act(() => log.dispatchEvent(new Event("scroll")));
    state.agent.conversation = { runId: "run", items: [{ id: "reply", type: "text", text }] };
    act(() => root.render(<Workspace />));
    expect(log.scrollTop).toBe(12);
  }
  act(() => button("Jump to latest").click());
  expect(log.scrollTop).toBe(900);
});

it("keeps the newest message in view when the composer grows, unless the writer scrolled up", () => {
  act(() => container.querySelector("button")!.click());
  const log = container.querySelector<HTMLElement>('[role="log"]')!;
  let height = 300;
  Object.defineProperties(log, { scrollHeight: { value: 900 }, clientHeight: { get: () => height } });
  log.scrollTop = 600;
  act(() => log.dispatchEvent(new Event("scroll")));
  height = 260;
  act(() => logResized());
  expect(log.scrollTop).toBe(900);
  log.scrollTop = 100;
  act(() => log.dispatchEvent(new Event("scroll")));
  act(() => logResized());
  expect(log.scrollTop).toBe(100);
});

it.each(["metaKey", "ctrlKey"] as const)("opens from the editor with %s and focuses chat without changing the note", (modifier) => {
  act(() => {
    editor.view.focus();
    editor.commands.setTextSelection({ from: 1, to: 7 });
  });
  const before = editor.getJSON();
  const pressToggle = (target: Element) => act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key: "∫", code: "KeyB", keyCode: 66, [modifier]: true, altKey: true,
      bubbles: true, cancelable: true,
    }));
  });
  pressToggle(editor.view.dom);
  nextFrame();
  const input = container.querySelector("textarea")!;
  expect(container.querySelector("aside")!.getAttribute("aria-hidden")).toBe("false");
  expect(document.activeElement).toBe(input);
  expect(editor.getJSON()).toEqual(before);
  expect(editor.isActive("blockquote")).toBe(false);

  pressToggle(input);
  nextFrame();
  expect(container.querySelector("aside")!.getAttribute("aria-hidden")).toBe("true");
  expect(editor.getJSON()).toEqual(before);
});

it("leaves Shift+Ctrl+B to the editor's blockquote shortcut", () => {
  // jsdom has no layout geometry for ProseMirror's scroll-to-selection.
  editor.setOptions({ editorProps: { handleScrollToSelection: () => true } });
  act(() => {
    editor.view.focus();
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", {
      key: "B", code: "KeyB", keyCode: 66, ctrlKey: true, shiftKey: true,
      bubbles: true, cancelable: true,
    }));
  });
  nextFrame();
  expect(container.querySelector("aside")!.getAttribute("aria-hidden")).toBe("true");
  expect(editor.isActive("blockquote")).toBe(true);
});

it("focuses chat after toolbar focus restoration and when reopened", () => {
  const button = container.querySelector("button")!;
  act(() => button.click());
  act(() => editor.view.focus());
  nextFrame();
  expect(document.activeElement).toBe(container.querySelector("textarea"));
  act(() => button.click());
  nextFrame();
  act(() => editor.view.focus());
  act(() => button.click());
  nextFrame();
  expect(document.activeElement).toBe(container.querySelector("textarea"));
});

it("does not steal editor focus when a pending send finishes", async () => {
  let finishSend!: (sent: boolean) => void;
  state.agent.send = vi.fn(() => new Promise<boolean>(resolve => { finishSend = resolve; }));
  act(() => container.querySelector("button")!.click());
  nextFrame();
  const input = container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Help with this note");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(); });
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining("Help with this note"), undefined, "coedit", expect.anything());
  act(() => editor.view.focus());
  await act(async () => { finishSend(true); });
  nextFrame();
  expect(document.activeElement).toBe(editor.view.dom);
});

it("moves focus to chat with Cmd+Option+→ and back with Cmd+Option+← without closing the panel", () => {
  const press = (target: Element, code: string) => act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key: code, code, metaKey: true, altKey: true, bubbles: true, cancelable: true,
    }));
  });
  act(() => {
    editor.view.focus();
    editor.commands.setTextSelection(5);
  });
  const before = editor.getJSON();
  press(editor.view.dom, "ArrowRight");
  nextFrame();
  const input = container.querySelector("textarea")!;
  const panel = container.querySelector("aside")!;
  expect(panel.getAttribute("aria-hidden")).toBe("false");
  expect(document.activeElement).toBe(input);

  press(input, "ArrowLeft");
  nextFrame();
  expect(document.activeElement).toBe(editor.view.dom);
  expect(panel.getAttribute("aria-hidden")).toBe("false");
  expect(editor.state.selection.from).toBe(5);
  expect(editor.getJSON()).toEqual(before);

  press(editor.view.dom, "ArrowRight");
  nextFrame();
  expect(document.activeElement).toBe(input);
  expect(panel.getAttribute("aria-hidden")).toBe("false");
});

it("focuses chat on open and leaves the note focused when the account check finishes later", () => {
  state.agent.statusLoading = true;
  act(() => container.querySelector("button")!.click());
  nextFrame();
  expect(document.activeElement).toBe(container.querySelector("textarea"));
  act(() => editor.view.focus());
  state.agent.statusLoading = false;
  act(() => root.render(<Workspace />));
  nextFrame();
  expect(document.activeElement).toBe(editor.view.dom);
});

it("keeps the first draft while Engine Room is ready and Codex is still connecting", () => {
  Object.assign(state.agent, {
    status: null, statusLoading: true,
    engineRoomStatus: { status: "ready" },
  });
  const input = openPanel();
  type(input, "Is this accurate?");
  const button = () => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
  expect(button().disabled).toBe(true);
  act(() => button().click());
  expect(state.agent.send).not.toHaveBeenCalled();
  Object.assign(state.agent, { status: { status: "ready", account: null }, statusLoading: false });
  act(() => root.render(<Workspace />));
  expect(input.value).toBe("Is this accurate?");
  expect(button().disabled).toBe(false);
});

it("allows an Engine Room question while the other account is still connecting", async () => {
  Object.assign(state.agent, {
    status: null, statusLoading: true, engineRoomStatus: { status: "ready" },
    model: "er:deepseek-v4p1-flash",
  });
  const input = openPanel();
  type(input, "Can I say every team?");
  await send();
  expect(state.agent.send).toHaveBeenCalledOnce();
});

it("leaves the note focused when leaving focus mode shows the panel again", () => {
  const [toggle, focusMode] = container.querySelectorAll("button");
  act(() => toggle.click());
  nextFrame();
  act(() => editor.view.focus());
  act(() => focusMode.click());
  nextFrame();
  act(() => focusMode.click());
  nextFrame();
  expect(container.querySelector("aside")!.getAttribute("aria-hidden")).toBe("false");
  expect(document.activeElement).toBe(editor.view.dom);
});

it("offers a runtime retry rather than sign-in when Codex cannot start", () => {
  const refreshStatus = vi.fn();
  state.agent.status = { status: "error", detail: "The bundled Codex runtime is missing.", account: null };
  state.agent.refreshStatus = refreshStatus;
  act(() => container.querySelector("button")!.click());
  expect(container.textContent).toContain("The bundled Codex runtime is missing.");
  const buttons = [...container.querySelectorAll("button")];
  expect(buttons.some(button => button.textContent === "Continue with ChatGPT")).toBe(false);
  const retry = buttons.find(button => button.textContent === "Try again")!;
  act(() => retry.click());
  expect(refreshStatus).toHaveBeenCalledOnce();
  expect(state.agent.refreshEngineRoomStatus).toHaveBeenCalledOnce();
});

it("lets a writer signed in only to Engine Room chat without a ChatGPT sign-in", () => {
  state.agent.status = { status: "signed_out", detail: null, account: null };
  state.agent.engineRoomStatus = { ...ENGINE_ROOM_SIGNED_OUT, status: "ready", account: { name: "Ada", email: "ada@example.com" } };
  state.agent.model = "er:deepseek-v4p1-flash";
  state.agent.models = [{ id: "er:deepseek-v4p1-flash", label: "DeepSeek V4.1 Flash", provider: "engineroom" }];
  state.agent.engineRoomModels = state.agent.models;
  state.agent.fastEditorModel = "er:deepseek-v4p1-flash";
  const input = openPanel();
  expect(container.textContent).not.toContain("Sign in with ChatGPT");
  expect(container.textContent).toContain("Using Engine Room");
  expect(container.querySelector('[aria-label="Agent model"] [data-provider]')!.getAttribute("data-provider")).toBe("engineroom");
  expect(input.disabled).toBe(false);
  // No reason holds the composer back.
  expect(container.querySelector('.agent-panel-composer p[role="status"]')).toBeNull();
});

function openPanel() {
  act(() => container.querySelector("button")!.click());
  nextFrame();
  return container.querySelector<HTMLTextAreaElement>('[aria-label="Message agent"]')!;
}
function type(input: HTMLTextAreaElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send() {
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(); });
}
const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label)!;

it("routes an edit request to the classifier's model and leaves it open for the writer's later edits", async () => {
  vi.mocked(invoke).mockResolvedValue({ intent: "edit", confidence: 0.95, route: "fast" });
  const input = openPanel();
  type(input, "Tighten this paragraph");
  await send();
  expect(state.agent.prepareCompanionMessage).toHaveBeenCalledOnce();
  const [prompt, computer, mode, options] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(prompt).toContain("Response mode: edit.");
  expect(prompt).toContain("User instruction:\n\nTighten this paragraph");
  // Computer access follows the user's setting, not the surface the message came from.
  expect(computer).toBeUndefined();
  expect(mode).toBe("coedit");
  expect(options).toEqual({ route: "fast", openRequest: true });
  expect(input.value).toBe("");
});

it("keeps a question from turning the writer's next edits into agent edits", async () => {
  const input = openPanel();
  type(input, "Does this argument hold?");
  await send();
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining("Response mode: discuss."), undefined, "coedit",
    { route: "fast", openRequest: false });
});

it.each([
  ["the classifier fails", () => vi.mocked(invoke).mockRejectedValue(new Error("Offline")), "Help me anyway"],
  ["the classifier is slow", () => vi.mocked(invoke).mockReturnValue(new Promise(() => {})), "Help me anyway"],
  ["the message is too long to classify", () => {}, "x".repeat(8001)],
])("sends the message unrouted on the selected model when %s", async (_case, arrange, text) => {
  arrange();
  const input = openPanel();
  type(input, text);
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  const [prompt, , , options] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(prompt).toContain(text);
  expect(prompt).not.toContain("Response mode:");
  expect(options).toEqual({ route: undefined, openRequest: true });
});

it("does not send a message to a note that was opened while it was being routed", async () => {
  let classify!: (decision: unknown) => void;
  vi.mocked(invoke).mockReturnValue(new Promise(resolve => { classify = resolve; }));
  const input = openPanel();
  type(input, "Tighten this paragraph");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click());
  editor.storage.scratchDocument.session++;
  await act(async () => { classify({ intent: "edit", confidence: 0.95, route: "fast" }); });
  expect(state.agent.send).not.toHaveBeenCalled();
  expect(input.value).toBe("Tighten this paragraph");
});

it("keeps a message that could not be sent", async () => {
  state.agent.send = vi.fn().mockResolvedValue(false);
  const input = openPanel();
  type(input, "Tighten this paragraph");
  await send();
  expect(input.value).toBe("Tighten this paragraph");
});

it("shows what the writer typed, not the context sent with it", () => {
  state.agent.conversation = { runId: null, items: [{ id: "u", type: "user",
    text: "Inline agent request. Respond to the user's instruction.\n\nUser instruction:\n\nTighten this paragraph" }] };
  openPanel();
  const log = container.querySelector('[role="log"]')!;
  expect(log.textContent).toContain("Tighten this paragraph");
  expect(log.textContent).not.toContain("Inline agent request");
});

it("offers the whole-note actions until the writer starts typing", () => {
  const input = openPanel();
  act(() => button("Check the order").click());
  expect(state.agent.requestWritingHelp).toHaveBeenCalledExactlyOnceWith("move", { whole: true });
  expect(state.agent.send).not.toHaveBeenCalled();
  type(input, "My own question");
  expect(button("Check the order")).toBeUndefined();
});

it("shows the reason for a concern, and lets the writer explore or dismiss the suggestion", async () => {
  state.agent.writingFocus = "evidence";
  state.agent.writingSuggestion = { id: "s", text: "This claim needs a source.", documentSession: 0 };
  const input = openPanel();
  expect(container.querySelector('[role="status"]')!.textContent).toBe("A claim worth checking");
  type(input, "Half a thought");
  await act(async () => { button("Explore this").click(); });
  // The suggestion goes straight to the agent and the writer's own draft stays put.
  expect(state.agent.send).toHaveBeenCalledOnce();
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining("This claim needs a source."), undefined, "coedit", expect.anything());
  expect(input.value).toBe("Half a thought");
  expect(state.agent.dismissWritingSuggestion).toHaveBeenCalledOnce();
});

it("says the agent is paused after Pause, and offers to write again", () => {
  state.agent.conversation = { runId: "run", items: [{ id: "u", type: "user", text: "Hi" }] };
  openPanel();
  act(() => button("Pause").click());
  expect(state.agent.stop).toHaveBeenCalledOnce();
  state.agent.conversation = { runId: null, items: [], cancelled: true };
  state.agent.coediting = false;
  act(() => root.render(<Workspace />));
  expect(container.querySelector('[role="status"]')!.textContent).toBe("Paused");
  act(() => button("Write with me").click());
  expect(state.agent.startCompanion).toHaveBeenCalledOnce();
});

it("sends an uncertain classification without a response mode, so the agent reads the message itself", async () => {
  vi.mocked(invoke).mockResolvedValue({ intent: "suggest", confidence: 0.6, route: "deep" });
  const input = openPanel();
  type(input, "Rewrite this paragraph");
  await send();
  const [prompt, , , options] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(prompt).not.toContain("Response mode:");
  expect(options).toEqual({ route: "deep", openRequest: true });
});

it("tells the writer what the agent changed on its own and offers the way back", () => {
  state.agent.writingSuggestion = { id: "s", text: "Tightened the opening.", documentSession: 0, applied: true };
  state.agent.undoAppliedSuggestion = vi.fn();
  openPanel();
  expect(container.querySelector(".agent-panel-observation")!.textContent).toContain("I changed this: Tightened the opening.");
  expect(button("Explore this")).toBeUndefined();
  act(() => button("Undo").click());
  expect(state.agent.undoAppliedSuggestion).toHaveBeenCalledOnce();
});

it("says when an earlier request is still open for the writer's edits", () => {
  state.agent.openRequest = true;
  openPanel();
  expect(container.querySelector('[role="status"]')!.textContent).toBe("Coediting with you");
});

it("opens the composer with Cmd+Option+Enter from the note, and nowhere else", () => {
  const press = (target: Element) => act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", metaKey: true, altKey: true, bubbles: true, cancelable: true }));
  });
  const panel = container.querySelector("aside")!;
  const unrelated = document.body.appendChild(document.createElement("input"));
  unrelated.focus();
  press(unrelated);
  nextFrame();
  expect(panel.getAttribute("aria-hidden")).toBe("true");

  editor.view.dom.parentElement!.setAttribute("data-writing-workspace", "");
  act(() => { editor.view.focus(); editor.commands.setTextSelection(5); });
  const before = editor.getJSON();
  press(editor.view.dom);
  nextFrame();
  expect(panel.getAttribute("aria-hidden")).toBe("false");
  expect(document.activeElement).toBe(container.querySelector("textarea"));
  expect(editor.state.selection.from).toBe(5);
  expect(editor.getJSON()).toEqual(before);
});

const suggestions = (id: string, ...items: string[]) => ({ id, type: "text", text: [
  "Done.", "```spec", '{"op":"add","path":"/root","value":"next"}',
  JSON.stringify({ op: "add", path: "/elements/next", value: { type: "Suggestions", props: { items }, children: [] } }), "```",
].join("\n") });

it("sends a suggested next step exactly as shown, from the latest reply only, and leaves the draft alone", async () => {
  state.agent.conversation = { runId: null, items: [
    { id: "u1", type: "user", text: "First" }, suggestions("a1", "Old idea"),
    { id: "u2", type: "user", text: "Second" }, suggestions("a2", "Tighten the ending", "Check the dates"),
  ] };
  const input = openPanel();
  type(input, "A half-written thought");
  expect(button("Old idea").disabled).toBe(true);
  await act(async () => { button("Tighten the ending").click(); });
  const [prompt] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(prompt).toContain("User instruction:\n\nTighten the ending");
  expect(state.agent.send).toHaveBeenCalledOnce();
  expect(input.value).toBe("A half-written thought");
});

it("holds suggested next steps while the agent is working, but keeps them clickable across background check-ins and traces", async () => {
  state.agent.conversation = { runId: "run", items: [{ id: "u", type: "user", text: "Go" }, suggestions("a", "Check the dates")] };
  openPanel();
  expect(button("Check the dates").disabled).toBe(true);

  // A background companion check-in or recorded argument map must not strand the latest reply's suggestions.
  state.agent.companionChecking = true;
  state.agent.conversation = {
    runId: "bg-check",
    items: [
      { id: "u", type: "user", text: "Go" },
      suggestions("a", "Check the dates"),
      {
        id: "trace:1",
        type: "trace",
        offerId: "1",
        offer: { kind: "question", quote: "Hello", explanation: "Why?", question: "When?", trace: [{ quote: "Hello", reading: "Greeting", sure: true }] },
        provenance: [null],
        outcome: null,
        corrections: [],
      },
    ],
  };
  act(() => root.render(<Workspace />));
  expect(button("Check the dates").disabled).toBe(false);
  await act(async () => { button("Check the dates").click(); });
  expect(state.agent.send).toHaveBeenCalledOnce();
});

it("offers work on the whole note, reading it through first, and sends each to the right place", async () => {
  openPanel();
  const group = container.querySelector('[aria-label="Work on the whole note"]')!;
  const actions = [...group.querySelectorAll("button")];
  expect(actions.map(item => item.textContent)).toEqual(["Read it through", "Lead with the point", "Tighten the note", "Add a summary", "Check the order"]);
  expect(actions[0].hasAttribute("data-primary")).toBe(true);
  // A review and a whole-note edit go to the main agent in a mode it already knows, unrouted.
  await act(async () => { button("Tighten the note").click(); });
  expect(invoke).not.toHaveBeenCalled();
  const [prompt, , mode] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(mode).toBe("coedit");
  expect(prompt).toContain("Response mode: tighten-note.");
  expect(prompt).toContain("one edit_document call");
  expect(prompt).toContain("User instruction:\n\nTighten the whole note");
  // A summary is written from the note itself, at its top, replacing one that's already there.
  await act(async () => { button("Add a summary").click(); });
  const [summary] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[1];
  expect(summary).toContain("Response mode: summary.");
  expect(summary).toContain("Draw only on what the note says");
  expect(summary).toContain("rewrite that one in place instead of adding another");
  // The order is a read-only offer about the whole note, not the passage at the cursor.
  act(() => button("Check the order").click());
  expect(state.agent.requestWritingHelp).toHaveBeenCalledExactlyOnceWith("move", { whole: true });
});

it("checks a tightened note for names and numbers it dropped, and offers to put them back", async () => {
  editor.commands.setContent("<p>Hubs keeps its own build until Q3.</p><p>Automate owns 70+ permutations.</p>");
  // Sending starts the run, the edit lands, the run ends.
  state.agent.send = vi.fn(async () => { state.agent.conversation = { runId: "run", items: [] }; return true; });
  openPanel();
  await act(async () => { button("Tighten the note").click(); });
  editor.commands.setContent("<p>Hubs keeps its own build.</p><p>Automate owns 70+ permutations.</p>");
  state.agent.conversation = { runId: null, items: [] };
  act(() => root.render(<Workspace />));
  const notice = container.querySelector('[aria-label="What the edit dropped"]')!;
  expect(notice.textContent).toContain("That edit dropped Q3 from the note.");
  await act(async () => { button("Put them back").click(); });
  const [prompt] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.lastCall!;
  expect(prompt).toContain("Put back what your last edit dropped: Q3. Keep the rest of that edit.");
  expect(container.querySelector('[aria-label="What the edit dropped"]')).toBeNull();
});

it("says nothing when an edit kept every name and number", async () => {
  editor.commands.setContent("<p>Hubs keeps its own build until Q3, as planned and agreed.</p>");
  state.agent.send = vi.fn(async () => { state.agent.conversation = { runId: "run", items: [] }; return true; });
  openPanel();
  await act(async () => { button("Tighten the note").click(); });
  editor.commands.setContent("<p>Hubs keeps its own build until Q3.</p>");
  state.agent.conversation = { runId: null, items: [] };
  act(() => root.render(<Workspace />));
  expect(container.querySelector('[aria-label="What the edit dropped"]')).toBeNull();
});

it("uses a couple of relevant starters in place of generic actions and sends one as a message", async () => {
  state.agent.writingStarters = ["Connect Venus to the opening", "Find a source for the Venus day", "Cut the second list"];
  openPanel();
  expect(container.querySelector('[aria-label="Work on the whole note"]')).toBeNull();
  const starters = [...container.querySelectorAll(".agent-panel-starters button")];
  expect(starters.map(item => item.textContent)).toEqual(["Connect Venus to the opening", "Find a source for the Venus day"]);
  await act(async () => { button("Connect Venus to the opening").click(); });
  expect(state.agent.requestWritingHelp).not.toHaveBeenCalled();
  const [prompt] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(prompt).toContain("User instruction:\n\nConnect Venus to the opening");
});

it("docks a highlight on the composer and points every action at that passage, not the cursor's surroundings", () => {
  // The preview is rendered from markdown, so this note needs the markdown serializer.
  const note = new Editor({ element: document.createElement("div"), extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
    content: "<p>A note that must not become a quote.</p>" });
  onTestFinished(() => note.destroy());
  state.agent.editor = note;
  act(() => root.render(<Workspace />));
  openPanel();
  act(() => { note.commands.setTextSelection({ from: 3, to: 7 }); });
  const composerBox = container.querySelector(".agent-panel-input-wrap")!;
  const card = composerBox.querySelector('[aria-label="Selected passage"]')!;
  expect(card.textContent).toContain("note");
  // The highlight's own actions replace the general starters, with the trace leading.
  expect(container.querySelector('[aria-label="Work on the whole note"]')).toBeNull();
  const actions = [...card.querySelectorAll('[role="group"] button')];
  expect(actions.map(item => item.getAttribute("aria-label"))).toEqual(["Trace this argument", "Tighten it against the rest of the note", "Ask me questions, then improve it", "Check a claim", "Challenge this claim", "Read it back as your reader"]);
  expect(actions[0].hasAttribute("data-primary")).toBe(true);
  expect(container.querySelector("textarea")!.placeholder).toBe("Ask about this passage…");
  // Once the writer starts asking, the passage steps back to a line.
  expect(card.hasAttribute("data-compact")).toBe(false);
  type(container.querySelector("textarea")!, "Is this too long?");
  expect(card.hasAttribute("data-compact")).toBe(true);
  type(container.querySelector("textarea")!, "");
  act(() => button("Read back").click());
  expect(state.agent.requestWritingHelp).toHaveBeenCalledExactlyOnceWith("readback", { focus: { from: 3, to: 7 } });
  act(() => button("Challenge").click());
  expect(state.agent.requestWritingHelp).toHaveBeenLastCalledWith("challenge", { focus: { from: 3, to: 7 } });
  // Clearing lets go of the passage and brings the general starters back.
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Clear selection"]')!.click());
  expect(composerBox.querySelector('[aria-label="Selected passage"]')).toBeNull();
  expect(container.querySelector('[aria-label="Work on the whole note"]')).not.toBeNull();
});

it("keeps a single composer and preserves its draft through the research shortcut and report history", async () => {
  vi.mocked(invoke).mockImplementation(async (name, args) => {
    if (name === "agent_ideas" && (args as { action: { kind: string } }).action.kind === "history")
      return { documentId: "book", entries: [] };
    return [];
  });
  const currentNote = { id: "note", title: "Note", content: "", path: "notes/note.md", modified: 0 };
  await act(async () => root.render(<AgentDocumentProvider value={{ currentNote, notesFolder: "notes", selectNote: vi.fn() }}>
    <Workspace />
  </AgentDocumentProvider>));
  const shortcut = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", {
    code: "KeyR", key: "R", metaKey: true, shiftKey: true, cancelable: true,
  })); });
  const field = () => container.querySelector<HTMLTextAreaElement>('[aria-label="Message agent"]')!;
  type(field(), "Compare the public documents.");
  await shortcut();
  nextFrame();
  expect(document.activeElement).toBe(field());
  expect(field().value).toBe("Compare the public documents.");
  expect(container.querySelector(".chat-source-summary")).not.toBeNull();
  expect(container.querySelector(".research-question, #idea-input")).toBeNull();
  await act(async () => button("Sources").click());
  await act(async () => button("Past reports").click());
  expect(container.textContent).toContain("Reports for this document");
  await act(async () => button("← Back to chat").click());
  expect(field().value).toBe("Compare the public documents.");
  expect(state.agent.send).not.toHaveBeenCalled();
});

describe("Reports in document windows", () => {
  const linked = "project:Guide/book/README";
  const direct = "/drafts/README.markdown";
  const selected = "How long did the pilot run?";

  async function openDocument(id: string) {
    const doc = new Editor({ element: document.createElement("div"),
      extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
      content: `<p>${selected}</p><p>Unselected text.</p>` });
    onTestFinished(() => doc.destroy());
    doc.storage.scratchDocument.noteId = id;
    state.agent.editor = doc;
    vi.mocked(invoke).mockImplementation(async (name, args) => {
      if (name === "agent_ideas" && (args as { action: { kind: string } }).action.kind === "history")
        return { documentId: "book", entries: [] };
      return [];
    });
    const currentNote = { id, title: "README", content: "", path: id === direct ? direct : "/book/README.md", modified: 0 };
    await act(async () => root.render(<AgentDocumentProvider value={{
      currentNote, notesFolder: "/notes", standalone: id === direct, selectNote: vi.fn(),
    }}><Workspace /></AgentDocumentProvider>));
    await act(async () => { openPanel(); });
    act(() => attachRange(doc, { from: 1, to: selected.length + 1 }));
    return doc;
  }

  async function shortcut(code: string) {
    const event = new KeyboardEvent("keydown", { code, ctrlKey: true, shiftKey: true, cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  it.each([linked, direct])("uses the current passage and history for %s, even when signed out", async id => {
    state.agent.status = { status: "signed_out" };
    const doc = await openDocument(id);
    expect(button("Ideas")).toBeUndefined();
    expect(container.querySelector(".agent-panel-context")?.textContent).not.toContain("Research");
    expect(button("Track this hypothesis")).toBeUndefined();
    const action = (label: string) => container.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!;
    const field = container.querySelector<HTMLTextAreaElement>('[aria-label="Message agent"]')!;
    await act(async () => action("Research this selection").click());
    expect(field.value).toBe("");
    expect(container.querySelector(".chat-source-summary")?.textContent).toContain("Selection");
    expect(container.textContent).not.toContain("Ready");
    await act(async () => action("Develop this idea").click());
    expect(field.value).toBe("Develop this idea.");
    expect(await shortcut("KeyK")).toBe(true);
    expect(container.querySelector('[aria-label="Link or source text"]')).not.toBeNull();
    await act(async () => button("Past reports").click());
    expect(invoke).toHaveBeenCalledWith("agent_ideas", { scopeToken: "alpha", action: { kind: "history", noteId: id } });
    expect(await shortcut("KeyR")).toBe(true);
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Message agent"]')?.value).toBe("Develop this idea.");
    expect(doc.getText()).toContain("Unselected text.");
    expect(state.agent.send).not.toHaveBeenCalled();
  });

  it.each([linked, direct])("keeps unauthorized documents out of history and both shortcuts (%s)", async id => {
    state.agent.workspaceProfile = { token: "isolated", isolated: true, projects: false, research: true };
    await openDocument(id);
    expect(button("Sources")).toBeUndefined();
    expect(button("Ideas")).toBeUndefined();
    expect(await shortcut("KeyR")).toBe(false);
    expect(await shortcut("KeyK")).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith("agent_ideas", expect.anything());
  });

  it("allows local research on a permitted linked document with web access off", async () => {
    state.agent.workspaceProfile = { token: "private", isolated: true, projects: true, research: false };
    await openDocument(linked);
    await act(async () => button("Sources").click());
    expect(container.textContent).not.toContain("Enable web for folder");
    await act(async () => button("Past reports").click());
    expect(invoke).toHaveBeenCalledWith("agent_ideas", {
      scopeToken: "private", action: { kind: "history", noteId: linked },
    });
    expect(container.textContent).not.toContain("Enable web for folder");
  });
});

it("tracks the full formatted passage attached to the panel without moving the writer's cursor", async () => {
  const note = new Editor({ element: document.createElement("div"), extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
    content: "<p>Buyers <strong>will</strong> pay.</p><p>Demand rises.</p>" });
  onTestFinished(() => note.destroy());
  note.storage.scratchDocument.noteId = "note";
  state.agent.editor = note;
  vi.mocked(invoke).mockResolvedValue([]);
  const currentNote = { id: "note", title: "Note", content: "", path: "notes/note.md", modified: 0 };
  await act(async () => root.render(<AgentDocumentProvider value={{ currentNote, notesFolder: "notes", selectNote: vi.fn() }}>
    <Workspace />
  </AgentDocumentProvider>));
  await act(async () => { openPanel(); });
  act(() => attachRange(note, { from: 1, to: note.state.doc.content.size - 1 }));
  await act(async () => button("Track this hypothesis").click());
  expect(invoke).toHaveBeenLastCalledWith("agent_hypotheses", { folder: "notes", action: {
    kind: "track", sourceId: "note", claim: "Buyers will pay.\nDemand rises.", quote: "Buyers **will** pay.\n\nDemand rises.",
  } });
  act(() => attachRange(note, { from: 1, to: 17 }));
  await act(async () => button("Track this hypothesis").click());
  expect(invoke).toHaveBeenLastCalledWith("agent_hypotheses", { folder: "notes", action: {
    kind: "track", sourceId: "note", claim: "Buyers will pay.", quote: "Buyers **will** pay.",
  } });
  act(() => attachRange(note, { from: 9, to: 12 }));
  await act(async () => button("Track this hypothesis").click());
  expect(invoke).toHaveBeenLastCalledWith("agent_hypotheses", { folder: "notes", action: {
    kind: "track", sourceId: "note", claim: "ill", quote: "ill",
  } });
  expect(note.state.selection.empty).toBe(true);
});

describe("the passage attached to a running turn", () => {
  function start() {
    const note = new Editor({ element: document.createElement("div"),
      extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges], content: "<p>A blue boat.</p>" });
    onTestFinished(() => note.destroy());
    note.storage.scratchDocument.noteId = "note";
    note.commands.setTextSelection({ from: 3, to: 7 });
    const binding = captureRunBinding(note, "run")!;
    state.agent.editor = note;
    state.agent.conversation = { runId: "run", items: [], context: { selection: binding.selectionMarkdown } };
    const input = openPanel();
    const card = () => container.querySelector(".agent-selection-card");
    expect(card()?.textContent).toContain("blue");
    return { note, binding, input, card };
  }

  it("follows a rewrite and clears the card when the agent deletes the passage", async () => {
    const { note, binding, card } = start();
    async function replace(text: string) {
      await act(async () => {
        const result = await executeDocumentTool(note, binding, "replace_selection", { new_text: text });
        expect(result.ok, result.output).toBe(true);
      });
    }
    await replace("pink");
    expect(card()?.textContent).toContain("pink");
    await replace("");
    expect(card()).toBeNull();
    act(() => { note.view.dispatch(note.state.tr.insertText("other text", 3)); });
    expect(card()).toBeNull();
  });

  it.each(["button", "Escape"])("dismisses the card with %s while keeping the draft and run", (action) => {
    const { input, card } = start();
    type(input, "Keep the ending");
    if (action === "button") {
      const clear = card()?.querySelector<HTMLButtonElement>('[aria-label="Clear selection"]');
      expect(clear).toBeTruthy();
      act(() => clear!.click());
    } else {
      act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    }
    expect(card()).toBeNull();
    expect(input.value).toBe("Keep the ending");
    expect(state.agent.stop).not.toHaveBeenCalled();
  });
});

it("sends Ask me questions to the main agent as an interview that edits the highlight once answered", async () => {
  const note = new Editor({ element: document.createElement("div"), extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
    content: "<p>A note that must not become a quote.</p>" });
  onTestFinished(() => note.destroy());
  note.storage.scratchDocument.noteId = "note";
  state.agent.editor = note;
  act(() => root.render(<Workspace />));
  openPanel();
  act(() => { note.commands.setTextSelection({ from: 3, to: 7 }); });
  await act(async () => { button("Ask me questions").click(); });
  // The panel already knows what this is, so the classifier isn't asked and no read-only offer starts.
  expect(invoke).not.toHaveBeenCalled();
  expect(state.agent.requestWritingHelp).not.toHaveBeenCalled();
  const [prompt, , mode, options] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(mode).toBe("coedit");
  expect(options).toMatchObject({ openRequest: true });
  expect(prompt).toContain("Response mode: interview.");
  expect(prompt).toContain("call ask_user once");
  expect(prompt).toContain("replace_selection");
  expect(prompt).toContain("User instruction:\n\nAsk me a few questions about this passage");
});

it("tightens the highlight in place with a map of the whole note, so later sections keep what they rely on", async () => {
  const note = new Editor({ element: document.createElement("div"), extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges] });
  onTestFinished(() => note.destroy());
  note.commands.setContent(note.storage.markdown.manager.parse(
    "## Scope\n\nTeams fork Blueprint and pad every page.\n\n## Risks\n\nBlueprint drift grows."));
  note.storage.scratchDocument.noteId = "note";
  state.agent.editor = note;
  act(() => root.render(<Workspace />));
  openPanel();
  let passage = { from: 0, to: 0 };
  note.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent.startsWith("Teams")) passage = { from: pos + 1, to: pos + 1 + node.content.size };
  });
  act(() => { note.commands.setTextSelection(passage); });
  await act(async () => { button("Tighten").click(); });
  // An edit the panel already understands: no classifier, no read-only offer.
  expect(invoke).not.toHaveBeenCalled();
  expect(state.agent.requestWritingHelp).not.toHaveBeenCalled();
  const [prompt, , mode] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
  expect(mode).toBe("coedit");
  expect(prompt).toContain("Response mode: tighten.");
  expect(prompt).toContain("replace_selection");
  expect(prompt).toContain('"outline":["Scope","Risks"]');
  expect(prompt).toContain('"keep":["Blueprint"]');
  expect(prompt).toContain("User instruction:\n\nTighten this passage");
});

describe("while the agent works on a request", () => {
  const working = () => {
    Object.assign(state.agent, {
      conversation: { runId: "run", items: [{ id: "u", type: "user", text: "Tighten the intro" }] },
      steer: vi.fn().mockResolvedValue(true),
    });
    return openPanel();
  };
  const control = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const enter = (input: HTMLTextAreaElement) =>
    act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });

  it("offers Stop, and Steer once there is something to steer with", async () => {
    const input = working();
    expect(input.placeholder).toBe("Steer the agent…");
    expect(control("Stop agent")).not.toBeNull();
    expect(control("Steer agent")).toBeNull();
    expect(control("Send message")).toBeNull();

    type(input, "Keep the first sentence");
    expect(control("Steer agent")).not.toBeNull();
    expect(container.textContent).toContain("Enter to steer");

    await act(async () => { control("Stop agent")!.click(); });
    expect(state.agent.stop).toHaveBeenCalledOnce();
    expect(state.agent.steer).not.toHaveBeenCalled();
  });

  it("shows the agent working whenever no text is arriving, and steps aside while a reply streams", () => {
    working();
    const indicator = () => container.querySelector(".agent-working");
    expect(indicator()?.textContent).toBe("Thinking");
    // Words arriving take its place.
    const reply = (text: string) => {
      state.agent.conversation = { runId: "run", items: [{ id: "u", type: "user", text: "Tighten the intro" }, { id: "r", type: "text", text }] };
      act(() => root.render(<Workspace />));
    };
    reply("The intro");
    expect(container.querySelectorAll("[data-transcript-item][data-latest]")).toHaveLength(1);
    expect(container.querySelector("[data-latest] > .agent-panel-markdown")?.textContent).toContain("The intro");
    // It stays a moment once shown and fades out, so a run trading tools and text doesn't blink.
    expect(indicator()?.hasAttribute("data-leaving")).toBe(false);
    act(() => vi.advanceTimersByTime(600));
    expect(indicator()?.hasAttribute("data-leaving")).toBe(true);
    act(() => vi.advanceTimersByTime(200));
    expect(indicator()).toBeNull();
    reply("The intro now opens");
    act(() => vi.advanceTimersByTime(1000));
    expect(indicator()).toBeNull();
    // A reply that stops growing mid-run means the agent is thinking again, and it says for how long.
    act(() => vi.advanceTimersByTime(600));
    expect(indicator()?.textContent).toBe("Thinking");
    act(() => vi.advanceTimersByTime(4000));
    expect(indicator()?.textContent).toMatch(/^Thinking · \ds$/);
  });

  it("leaves a background check to the face in the header", () => {
    Object.assign(state.agent, { companionChecking: true, companionRequested: false,
      conversation: { runId: "check", items: [{ id: "r", type: "text", text: "An earlier answer." }] } });
    openPanel();
    expect(container.querySelector(".agent-working")).toBeNull();
  });

  it("names what the writer asked for and the passage it's on, one click from the note", () => {
    const note = new Editor({ element: document.createElement("div"), extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
      content: "<p>A note that must not become a quote.</p>" });
    onTestFinished(() => note.destroy());
    // jsdom has no layout geometry for scrolling a passage into view.
    note.setOptions({ editorProps: { handleScrollToSelection: () => true } });
    state.agent.editor = note;
    state.agent.requestWritingHelp = vi.fn(() => {
      Object.assign(state.agent, { companionChecking: true, companionRequested: true });
      return Promise.resolve();
    });
    act(() => root.render(<Workspace />));
    openPanel();
    act(() => { note.commands.setTextSelection({ from: 3, to: 7 }); });
    act(() => button("Trace argument").click());
    const indicator = container.querySelector(".agent-working")!;
    expect(indicator.textContent).toBe("Tracing the argument · your highlight");
    expect(indicator.querySelector("button")!.title).toBe("Show in note");
  });

  it("shows the agent at work on a request that adds no message, not a caret on the last reply", () => {
    Object.assign(state.agent, { conversation: { runId: null, items: [{ id: "r", type: "text", text: "An earlier answer." }] } });
    openPanel();
    expect(container.querySelector(".agent-working")).toBeNull();
    Object.assign(state.agent, { companionChecking: true, companionRequested: true, conversation: { runId: "trace", items: [{ id: "r", type: "text", text: "An earlier answer." }] } });
    act(() => root.render(<Workspace />));
    expect(container.querySelector(".agent-working")?.getAttribute("data-state")).toBe("reading");
  });

  it("steers with the message instead of starting another request", async () => {
    const input = working();
    type(input, "Keep the first sentence");
    await enter(input);
    expect(state.agent.steer).toHaveBeenCalledWith("Keep the first sentence");
    expect(state.agent.send).not.toHaveBeenCalled();
    expect(input.value).toBe("");

    type(input, "And the title");
    await act(async () => { control("Steer agent")!.click(); });
    expect(state.agent.steer).toHaveBeenLastCalledWith("And the title");
  });

  it("puts the message back when it could not be delivered", async () => {
    const input = working();
    vi.mocked(state.agent.steer as () => Promise<boolean>).mockResolvedValue(false);
    type(input, "Keep the first sentence");
    await enter(input);
    expect(input.value).toBe("Keep the first sentence");
  });

  it("still sends a message over a background check, with no Stop and no steering", async () => {
    Object.assign(state.agent, { companionChecking: true });
    const input = working();
    expect(control("Stop agent")).toBeNull();
    type(input, "Tighten this paragraph");
    await enter(input);
    expect(state.agent.steer).not.toHaveBeenCalled();
    expect(state.agent.send).toHaveBeenCalledOnce();
  });
});

describe("invoking a skill with /", () => {
  const skill = (name: string, description: string, enabled = true) =>
    ({ name, description, enabled, source: null, installedAt: 0, content: "", files: [], digest: null });
  beforeEach(() => {
    state.skills = [
      skill("press-release", "Write launch announcements"),
      skill("release-notes", "Summarize changes for a version"),
      skill("archived", "Old instructions", false),
    ];
  });
  const options = () => [...document.querySelectorAll('[role="option"]')].map(item => item.textContent);
  const key = (input: HTMLTextAreaElement, key: string) =>
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

  it("keeps global skills out of the menu when the workspace does not share them", () => {
    state.agent.workspaceProfile = { token: "private", skills: false };
    const input = openPanel();
    type(input, "/");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("lists the enabled skills as the writer types the command, and completes the highlighted one", () => {
    const input = openPanel();
    type(input, "/");
    expect(options()).toEqual(["/press-releaseWrite launch announcements", "/release-notesSummarize changes for a version"]);
    type(input, "/rel");
    expect(options().map(text => text?.split(/[A-Z]/)[0])).toEqual(["/release-notes", "/press-release"]);
    key(input, "ArrowDown");
    expect(document.querySelector('[aria-selected="true"]')?.textContent).toContain("/press-release");
    key(input, "Tab");
    nextFrame();
    expect(input.value).toBe("/press-release ");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(state.agent.send).not.toHaveBeenCalled();
  });

  it("closes on Escape without leaving the composer or dropping the draft", () => {
    const input = openPanel();
    input.focus();
    type(input, "/pre");
    key(input, "Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(input.value).toBe("/pre");
    expect(document.activeElement).toBe(input);
  });

  // The backend loads the named skill into the request, so the panel must name
  // it; the classifier would only guess at a kind of work the skill defines.
  it("sends the invoked skill with the message, unrouted, and keeps what the writer typed", async () => {
    const input = openPanel();
    type(input, "/press-release the spring launch");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(container.textContent).toContain("Enter to run /press-release");
    await send();
    const [prompt, , , sent] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0];
    expect(prompt).toContain("User instruction:\n\n/press-release the spring launch");
    expect(sent).toEqual({ route: undefined, openRequest: true, skill: "press-release" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("sends a fully typed name on Enter instead of completing it again", async () => {
    const input = openPanel();
    type(input, "/release-notes");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0][3]).toMatchObject({ skill: "release-notes" });
  });

  it("treats a turned-off skill or an unknown command as ordinary text", async () => {
    const input = openPanel();
    type(input, "/archived run this");
    await send();
    expect(vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0][3]).not.toHaveProperty("skill");
  });
});

describe("AgentPanel permission mode override", () => {
  const openPanel = () => {
    const toggle = [...container.querySelectorAll("button")].find(b => b.textContent === "Toggle agent")!;
    act(() => toggle.click());
    return container.querySelector<HTMLButtonElement>(".agent-panel-permission-trigger");
  };

  it("shows the global default for Codex and Antigravity and marks chat overrides", () => {
    const setChatPermissionMode = vi.fn();
    state.agent = {
      ...state.agent,
      permissionMode: "ask",
      chatPermissionMode: null,
      effectivePermissionMode: "ask",
      setChatPermissionMode,
    };
    const trigger = openPanel()!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain("Ask");
    expect(trigger.dataset.mode).toBe("ask");
    expect(trigger.dataset.override).toBeUndefined();

    state.agent = {
      ...state.agent,
      permissionMode: "ask",
      chatPermissionMode: "full_access",
      effectivePermissionMode: "full_access",
      setChatPermissionMode,
    };
    act(() => root.render(<Workspace />));
    const overridden = container.querySelector<HTMLButtonElement>(".agent-panel-permission-trigger")!;
    expect(overridden.textContent).toContain("Full access");
    expect(overridden.dataset.mode).toBe("full_access");
    expect(overridden.dataset.override).toBe("true");
  });

  it("hides harness permission controls when an Engine Room model is active", () => {
    state.agent = {
      ...state.agent,
      model: "er:deepseek-v4p1-flash",
      models: [{ id: "er:deepseek-v4p1-flash", label: "DeepSeek V4.1 Flash", provider: "engineroom" }],
      engineRoomStatus: {
        status: "ready",
        serverUrl: "https://engineroom.sh",
        account: { name: "Ada", email: "ada@example.com" },
        webSearch: true,
        detail: null,
      },
      permissionMode: "ask",
      chatPermissionMode: null,
    };
    const trigger = openPanel();
    expect(trigger).toBeNull();
  });
});

describe("referencing a passage with @", () => {
  const handbook = {
    docId: "work/handbook", source: "note", projectName: null, folderLabel: null, title: "Handbook", section: "Sign-in",
    startLine: 12, endLine: 19, snippet: "Everyone authenticates with the company identity provider.",
    anchor: "## Sign-in\nEveryone authenticates with the company identity provider.", modified: 0, score: 0.6,
  };
  const spec = {
    ...handbook, docId: "project:Docs/linked/spec", source: "project", projectName: "Docs", folderLabel: "linked",
    title: "Spec", section: null, startLine: 3, endLine: 8, snippet: "The login flow, step by step.", anchor: "# Spec", score: 0.4,
  };
  const live = {
    token: "@[Handbook#L12-L19]", docId: "work/handbook", source: "note", title: "Handbook", section: "Sign-in",
    startLine: 14, endLine: 21, totalLines: 40, relocated: true,
    exactExcerpt: "14: ## Sign-in\n15: \n16: Everyone authenticates with the company identity provider.",
  };
  let resolveFails = false;
  beforeEach(() => {
    resolveFails = false;
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "semantic_search") return [handbook, spec];
      if (command === "resolve_note_references") {
        if (resolveFails) throw new Error("index unavailable");
        return [live];
      }
      return { intent: "discuss", confidence: 0.95, route: "fast" };
    });
  });
  const options = () => [...document.querySelectorAll('[role="option"]')];
  const key = (input: HTMLTextAreaElement, name: string) =>
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
  const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
  async function search(input: HTMLTextAreaElement, text: string) {
    input.focus();
    type(input, text);
    await act(async () => { vi.advanceTimersByTime(100); });
  }
  async function pick(input: HTMLTextAreaElement, text: string, moves = 0) {
    await search(input, text);
    for (let move = 0; move < moves; move++) key(input, "ArrowDown");
    key(input, "Enter");
    nextFrame();
  }

  it("searches notes and projects by meaning inside the composer container as the writer types after @", async () => {
    const input = openPanel();
    await search(input, "Compare @how users sign in");
    expect(calls("semantic_search").slice(-1)[0]?.[1]).toEqual({
      request: { query: "how users sign in", limit: 8, scope: null, project: null, excludeDocId: null },
    });
    const menu = container.querySelector<HTMLElement>(".agent-panel-input-wrap > .agent-mention-menu")!;
    expect(menu).not.toBeNull();
    expect(menu.style.transform).toBe("");
    expect(document.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Semantic matches");
    const [note, file] = options().map((option) => option.textContent);
    expect(note).toBe("HandbookNoteL12–19§ Sign-inEveryone authenticates with the company identity provider.");
    expect(file).toBe("SpecDocsL3–8The login flow, step by step.");
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[0].id);
    expect(state.agent.send).not.toHaveBeenCalled();
  });

  it("drops the draft and picked references when the same note ID opens in another workspace", async () => {
    await pick(openPanel(), "Compare @login", 1);
    expect(container.textContent).toContain("@Spec");
    state.agent.workspaceProfile = { token: "beta", projects: false };
    act(() => root.render(<Workspace />));
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(container.textContent).not.toContain("@Spec");
  });

  it("strips the @query from the textarea and attaches the passage as a pill", async () => {
    const input = openPanel();
    await pick(input, "Compare @login", 1);
    expect(input.value).toBe("Compare ");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    const pill = container.querySelector('[aria-label="Referenced passages"] li')!;
    expect(pill.textContent).toBe("@SpecL3–8×");
    act(() => pill.querySelector<HTMLButtonElement>("button")!.click());
    expect(calls("projects_open_file").slice(-1)[0]?.[1]).toEqual({ id: "project:Docs/linked/spec" });
    act(() => pill.querySelector<HTMLButtonElement>('[aria-label="Remove reference to Spec"]')!.click());
    expect(input.value).toBe("Compare ");
    expect(container.querySelector('[aria-label="Referenced passages"]')).toBeNull();
  });

  it("shows a reference-aware placeholder when a pill is attached to an empty draft", async () => {
    const input = openPanel();
    await pick(input, "@sign");
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Ask about this reference…");
  });

  it("closes on Escape for that @ only, keeping the draft and the composer's focus", async () => {
    const input = openPanel();
    await search(input, "Ask @sign");
    key(input, "Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(input.value).toBe("Ask @sign");
    expect(document.activeElement).toBe(input);
    await search(input, "Ask @sign in");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await search(input, "Ask @sign in or @spec");
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
  });

  it("leaves an email address alone", async () => {
    const input = openPanel();
    await search(input, "Write to me@example.com");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(calls("semantic_search")).toEqual([]);
  });

  it("sends the referenced passage's live lines with the clean message and clears the pill", async () => {
    const input = openPanel();
    await pick(input, "Tighten @sign");
    type(input, `${input.value}against the policy`);
    await send();
    expect(calls("resolve_note_references")[0][1]).toEqual({
      tokens: [{
        token: "@[Handbook#L12-L19]", docId: "work/handbook", title: "Handbook", section: "Sign-in",
        startLine: 12, endLine: 19, anchor: handbook.anchor,
      }],
    });
    const [prompt, , , sent] = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[0] as [string, unknown, unknown, { attached: { noun: string; title: string }[]; reads: { input: { tool: string }; output: string }[] }];
    expect(prompt).toContain("User instruction:\n\nTighten against the policy");
    expect(prompt).not.toContain("Tighten @[Handbook");
    expect(sent.attached).toEqual([expect.objectContaining({ noun: "L14–21", title: "Handbook › Sign-in" })]);
    expect(sent.reads[0].input.tool).toBe("resolve_reference");
    expect(sent.reads[0].output).toContain("Lines 14-21 of 40\n\n14: ## Sign-in");
    expect(input.value).toBe("");
    expect(container.querySelector('[aria-label="Referenced passages"]')).toBeNull();
  });

  it("still sends the pill's file and line range when pre-reading fails, and restores pills if send fails", async () => {
    resolveFails = true;
    const input = openPanel();
    await pick(input, "Tighten @sign");
    vi.mocked(state.agent.send as () => Promise<boolean>).mockResolvedValueOnce(false);
    await send();
    expect(input.value).toBe("Tighten ");
    expect(container.querySelector('[aria-label="Referenced passages"] li')?.textContent).toBe("@Handbook§ Sign-inL12–19×");

    await send();
    const sent = vi.mocked(state.agent.send as (...args: unknown[]) => unknown).mock.calls[1][3] as { attached?: { noun: string; title: string }[]; reads?: unknown };
    expect(sent.reads).toBeUndefined();
    expect(sent.attached).toEqual([expect.objectContaining({ noun: "L12–19", title: "Handbook › Sign-in" })]);
    expect(input.value).toBe("");
    expect(container.querySelector('[aria-label="Referenced passages"]')).toBeNull();
  });
});

it("keeps the writer's highlight and the note's title while a background check-in reads a newly opened note", () => {
  // A read-only check-in keeps the conversation's earlier context, which a note just opened doesn't have.
  const note = new Editor({ element: document.createElement("div"),
    extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges], content: "<p>A blue boat.</p>" });
  onTestFinished(() => note.destroy());
  note.storage.scratchDocument.noteId = "note";
  note.commands.setTextSelection({ from: 3, to: 7 });
  state.agent.editor = note;
  state.agent.conversation = { runId: "check-in", items: [], context: null };
  state.agent.companionChecking = true;
  openPanel();

  const card = container.querySelector(".agent-selection-card")!;
  expect(card).not.toBeNull();
  expect(card.getAttribute("aria-label")).toBe("Selected passage");
  const actions = [...card.querySelectorAll<HTMLButtonElement>(".agent-selection-card button")]
    .filter((button) => button.title !== "Show in note" && button.getAttribute("aria-label") !== "Clear selection");
  expect(actions.length).toBeGreaterThan(0);
  expect(actions.every((button) => !button.disabled)).toBe(true);
  expect(container.textContent).toContain("Note");
  expect(container.textContent).not.toContain("No note selected");
});

it("routes an obvious chat question immediately, without starting a classification request", async () => {
  const input = openPanel();
  vi.mocked(invoke).mockClear();
  type(input, "Can I say every team?");
  await send();
  expect(invoke).not.toHaveBeenCalled();
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining("Response mode: discuss."), undefined,
    "coedit", { route: "fast", openRequest: false, plainReply: true, quickReply: true });
});

it("can warm a connection on the first keystroke without sending any text", () => {
  const prepareReply = vi.fn();
  Object.assign(state.agent, { prepareReply });
  const input = openPanel();
  prepareReply.mockClear();
  type(input, "Can");
  type(input, "Can I say this?");
  expect(prepareReply.mock.calls).toEqual([[]]);
  expect(state.agent.send).not.toHaveBeenCalled();
});

it("asks for the proposed line itself, with the facts and scope of the draft", async () => {
  const input = openPanel();
  type(input, "Give me a stronger opening sentence.");
  await send();
  const [prompt, , , options] = vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls[0];
  expect(prompt).toContain("Response mode: suggest.");
  expect(prompt).toContain("Return only the proposed line.");
  expect(prompt).toContain("exact facts and scope");
  expect(options).toMatchObject({ quickReply: true, openRequest: false });
});

it.each([
  ["Does this sound too formal?", true],
  ["Does this opening sound too broad?", true],
  ["How does this paragraph read?", true],
  ["What do you think of my opening? Reply briefly.", true],
  ["Which result is strongest?", true],
  ["Which result is strongest in the latest study?", false],
  ["How does this paragraph read? Make it punchier.", false],
  ["What do you think of the argument in the other file?", false],
  ["Is my headline clear? Reply briefly.", true],
  ["Give me a better line.", true],
  ["Suggest a shorter headline.", true],
  ["Give me a better opening sentence with the pilot date. Just the line in chat. Don't edit.", true],
  ["Give me a new title and replace the existing one.", false],
  ["Suggest a new title. Put it in the draft.", false],
  ["Give me a headline after you check the sources.", false],
  ["Does this read naturally? Rewrite it if needed.", false],
  ["Does this sound right? What do my other notes say?", false],
  ["Can I say the same thing as [[Other memo]]?", false],
  ["Can I say every team? Answer in two short sentences. Don't edit.", true],
  ["Can I say every team? Check the other notes first.", false],
  ["Can I say this after we verify the sources?", false],
  ["Explain the tradeoffs in this draft. Don't edit.", false],
  ["Change the first line to the shorter one.", false],
  ["Why did the rollout take so long?", false],
])("chooses the quick reply route only for short wording questions (%s)", async (text, eligible) => {
  Object.assign(state.agent, { model: "agy:gemini-4-neon", antigravityEnabled: true,
    antigravityStatus: { status: "ready" }, quickReplies: { enabled: true, label: "Gemini 4 Hydrogen" } });
  const input = openPanel();
  type(input, text);
  await send();
  expect(state.agent.send).toHaveBeenCalledTimes(1);
  const options = vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls[0][3];
  expect(!!options?.quickReply).toBe(eligible);
});

it("identifies the sentence at the insertion point without asking the writer to select it", async () => {
  act(() => {
    editor.commands.setContent("<p>We started in March. Design joined in April. Sales came last.</p>");
    editor.commands.setTextSelection(28);
  });
  const input = openPanel();
  type(input, "Does this sentence sound natural?");
  await send();
  const prompt = vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls[0][0];
  expect(prompt).toContain('Current sentence in the draft: "Design joined in April."');
  expect(prompt).not.toContain("We started in March.");
});

it("allows a quick tone revision and leaves Continue to the selected model", async () => {
  const item = { id: "a", type: "text", text: "Design got reviews back in five days." };
  Object.assign(state.agent, { model: "agy:gemini-4-neon", antigravityEnabled: true, antigravityStatus: { status: "ready" },
    quickReplies: { enabled: true, label: "Gemini 4 Hydrogen" }, conversation: { runId: null, items: [item] } });
  const input = openPanel();
  type(input, "A little less formal.");
  await send();
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining(item.text), undefined,
    "coedit", expect.objectContaining({ plainReply: true, quickReply: true }));
  state.agent.conversation = { runId: null, items: [{ ...item, stopped: true }] };
  act(() => root.render(<Workspace />));
  type(input, "Continue");
  await send();
  expect(state.agent.send).toHaveBeenCalledTimes(2);
  expect(vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls[1][3]?.quickReply).toBeUndefined();
});

it("keeps a tone follow-up with the last proposal and makes no reads or edits", async () => {
  state.agent.conversation = { runId: null, items: [
    { id: "q", type: "user", text: "Give me a better line." },
    { id: "a", type: "text", text: "Design got reviews back in five days." },
  ] };
  const input = openPanel();
  vi.mocked(invoke).mockClear();
  const before = editor.state.doc;
  type(input, "A little less formal.");
  await send();
  expect(invoke).not.toHaveBeenCalled();
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringMatching(/Response mode: suggest\.[\s\S]*Design got reviews/),
    undefined, "coedit", { route: undefined, openRequest: false, plainReply: true, quickReply: true });
  expect(editor.state.doc).toBe(before);
});

it("dispatches an edit queued during a Codex wording reply as one new turn with editing tools", async () => {
  const conversation = { runId: "quick" as string | null, sessionId: "session", items: [
    { id: "user", type: "user", text: "Give me a better opening sentence." },
    { id: "answer", type: "text", text: "In March" },
  ] };
  Object.assign(state.agent, { model: "gpt-6-luna", quickReplyActive: true, conversation });
  const input = openPanel();
  type(input, "Replace the opening with that sentence.");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Queue message"]')!.click());
  expect(state.agent.send).not.toHaveBeenCalled();
  conversation.items[1].text += ", Design cut review time in half.";
  conversation.runId = null;
  Object.assign(state.agent, { quickReplyActive: false });
  await act(async () => root.render(<Workspace />));
  expect(state.agent.send).toHaveBeenCalledOnce();
  const [prompt,,, options] = vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls[0];
  expect(prompt).toContain("Replace the opening with that sentence.");
  expect(options?.quickReply).toBeUndefined();
  expect(container.textContent).not.toContain("Queued ·");
});

it.each([
  ["agy:gemini", false],
  ["gpt-6-luna", true],
] as const)("keeps a busy %s follow-up editable and pauses it on Stop", (model, quickReplyActive) => {
  Object.assign(state.agent, { model, quickReplyActive, antigravityEnabled: true, antigravityStatus: { status: "ready" } });
  state.agent.conversation = { runId: "run", sessionId: "session", items: [
    { id: "u", type: "user", text: "Suggest a line." },
  ] };
  const input = openPanel();
  type(input, "Try again.");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Queue message"]')!.click());
  expect(input.value).toBe("");
  expect(container.textContent).toContain("Queued · Try again.");
  Object.assign(state.agent.conversation as object, { runId: null, cancelled: true });
  act(() => root.render(<Workspace />));
  expect(container.textContent).toContain("Paused · Try again.");
  expect(state.agent.send).not.toHaveBeenCalled();
  act(() => button("Edit").click());
  expect(input.value).toBe("Try again.");
});

it("keeps completed answers interactive during a background writing check", () => {
  state.agent.conversation = { runId: "background", items: [{ id: "a", type: "text", text: "Done." }] };
  state.agent.companionChecking = true;
  openPanel();
  expect(container.querySelector(".agent-reply-body[data-pending]")).toBeNull();
});

it.each(["stop", "error"] as const)("halts dependent edits on research %s", async outcome => {
  const doc = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
    content: "<p>Design tried the pilot.</p>",
  });
  onTestFinished(() => doc.destroy());
  Object.assign(doc.storage.scratchDocument, { noteId: "note", session: 4, title: "Note" });
  const currentNote = { id: "note", title: "Note", content: "", path: "notes/note.md", modified: 0 };
  const conversation = {
    runId: "running" as string | null,
    sessionId: "session",
    items: [
      { id: "u", type: "user", text: "Which result is strongest?" },
      { id: "a", type: "text", text: "Review time halved." },
    ],
  };
  let reject!: (e: Error) => void;
  const investigate = vi.fn(
    (_prompt: string, signal: AbortSignal) =>
      new Promise((_resolve, fail) => {
        reject = fail;
        signal.addEventListener("abort", () => fail(signal.reason));
      }),
  );
  Object.assign(state.agent, {
    editor: doc,
    model: "gpt-6-luna",
    quickReplyActive: true,
    conversation,
    investigate,
    webAccess: false,
  });
  vi.mocked(invoke).mockImplementation(async (name, args: any) => {
    if (name === "agent_ideas") return { documentId: "book", entries: [] };
    if (name === "agent_capture_source")
      return { id: "source", kind: "paste", title: args.input.title, text: args.input.text, capturedAt: "now" };
    if (name === "evidence_model_status") return { installed: false };
    if (String(name).includes("classif")) return { intent: "edit", route: "fast", confidence: 0.95 };
    return [];
  });
  const tree = () => (
    <AgentDocumentProvider value={{ currentNote, notesFolder: "notes", selectNote: vi.fn() }}>
      <Workspace />
    </AgentDocumentProvider>
  );
  await act(async () => root.render(tree()));
  const input = openPanel();
  for (const text of ["Research this note only", "Replace the intro with that finding."]) {
    type(input, text);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Queue message"]')!.click());
  }
  expect(container.querySelectorAll(".reply-queue .reply-stopped")).toHaveLength(2);
  conversation.runId = null;
  state.agent.quickReplyActive = false;
  await act(async () => root.render(tree()));
  await vi.waitFor(() => expect(investigate).toHaveBeenCalledOnce());
  expect(state.agent.send).not.toHaveBeenCalled();
  if (outcome === "stop") {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Stop agent"]')!.click());
    expect(investigate.mock.calls[0][1].aborted).toBe(true);
  } else {
    await act(async () => {
      reject(new Error("Search failed."));
    });
  }
  expect(container.textContent).toContain(outcome === "stop" ? "Research stopped." : "Search failed.");
  const sends = vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls;
  expect.soft(sends.map(([prompt]) => prompt.split("User instruction:").pop()?.trim())).toEqual([]);
  expect.soft(container.textContent).toContain("Paused · Replace the intro with that finding.");
});

it("keeps an unsent research prompt in the composer when access is off", async () => {
  const currentNote = { id: "note", title: "Note", content: "", path: "notes/note.md", modified: 0 };
  vi.mocked(invoke).mockResolvedValue([]);
  const doc = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges],
    content: "<p>Design tried the pilot.</p>",
  });
  onTestFinished(() => doc.destroy());
  Object.assign(doc.storage.scratchDocument, { noteId: "note", session: 4, title: "Note" });
  state.agent.editor = doc;
  state.agent.webAccess = false;
  state.agent.workspaceProfile = { token: "desk", research: true };
  await act(async () =>
    root.render(
      <AgentDocumentProvider value={{ currentNote, notesFolder: "notes", selectNote: vi.fn() }}>
        <Workspace />
      </AgentDocumentProvider>,
    ),
  );
  const input = openPanel();
  const prompt = "Research this on the web using the published minutes for May.";
  type(input, prompt);
  await send();
  expect(container.textContent).toContain("Web research is off");
  expect(input.value).toBe(prompt);
});

it.each([
  ["Does this sound awkward, and can you tighten it in the draft?", false],
  ["Does this sound awkward, and can you rewrite it in the draft?", false],
  ["Does this sound awkward?", true],
] as const)("respects edit intent in %s", async (text, expected) => {
  const input = openPanel();
  type(input, text);
  await send();
  expect(state.agent.send).toHaveBeenCalledOnce();
  const options = vi.mocked(state.agent.send as AgentContext.AgentContextValue["send"]).mock.calls[0][3];
  expect(!!options?.quickReply).toBe(expected);
});


it("edits directly when the draft is the only permitted source", async () => {
  const input = openPanel();
  type(input, "Using only this note, rewrite the last sentence.");
  await send();
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining("rewrite the last sentence"), undefined,
    "coedit", expect.objectContaining({ noWeb: true }));
});

it.each(["saved", "rejected", "unchecked"] as const)("waits for a checked and saved first turn before editing (%s)", async result => {
  const doc = new Editor({ element: document.createElement("div"),
    extensions: [StarterKit, Markdown, ScratchDocument, AgentChanges], content: "<p>Support joined in April.</p>" });
  onTestFinished(() => doc.destroy());
  Object.assign(doc.storage.scratchDocument, { noteId: "note", session: 2 });
  const currentNote = { id: "note", title: "Note", content: "", path: "notes/note.md", modified: 0 };
  const quote = "Support joined in April.";
  const profile = { token: "alpha", projects: true, research: true };
  const send = vi.fn().mockResolvedValue(true);
  const conversation = { items: [] as object[], runId: null, sessionId: null as string | null };
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const recordResearch = vi.fn((_note: string, question: string, text: string, researchId: string) => {
    conversation.sessionId = "new-session";
    conversation.items = [{ id: "ask", type: "user", text: question }, { id: "checked", type: "text", text, researchId }];
    return new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  });
  const investigate = vi.fn(async (_prompt, _signal, _activity, review) => ({
    text: JSON.stringify(review
      ? { checks: [{ id: "C1", citations: [{ id: "C1.1", verdict: result === "unchecked" ? "partial" : "supports", reason: "Review." }] }] }
      : { title: "Start date", markdown: quote,
        claims: [{ text: quote, status: "supported", reason: "Log.", citations: [{ quote }] }] }),
    sources: [], failures: [],
  }));
  Object.assign(state.agent, { editor: doc, conversation, investigate, send, recordResearch, workspaceProfile: profile, webAccess: true });
  vi.mocked(invoke).mockImplementation(async (command, args: any) => {
    if (command === "agent_workspace_profile") return profile;
    if (command === "agent_ideas") return { documentId: "book", entries: args.action.entry ? [args.action.entry] : [] };
    if (command === "agent_capture_source") return { id: "source", kind: "paste", title: args.input.title, text: args.input.text, capturedAt: "now" };
    if (command === "evidence_model_status") return { installed: false, bytes: 100, progress: null };
    if (String(command).includes("classif")) return { intent: "edit", route: "fast", confidence: 0.95 };
    return [];
  });
  const tree = () => <AgentDocumentProvider value={{ currentNote, notesFolder: "notes", selectNote: vi.fn() }}><Workspace /></AgentDocumentProvider>;
  await act(async () => root.render(tree()));
  const input = openPanel();
  type(input, "Research this draft only. When did Support join?");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click());
  type(input, "Replace the opening with that finding.");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Queue message"]')!.click());
  await act(async () => { await vi.waitFor(() => expect(recordResearch).toHaveBeenCalledOnce()); });
  expect(recordResearch.mock.calls[0][2]).toContain(result === "unchecked" ? "couldn’t verify" : quote);
  await act(async () => root.render(tree()));
  expect(container.textContent).toContain("Queued · Replace the opening");
  expect(send).not.toHaveBeenCalled();
  await act(async () => { if (result !== "rejected") resolve(); else reject(new Error("Write interrupted")); });
  if (result === "saved") {
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(send, container.textContent ?? "").toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toContain("Replace the opening with that finding.");
    expect(send.mock.calls[0][3].noWeb).toBe(true);
    expect(container.textContent).not.toContain("Queued ·");
  } else {
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Paused · Replace the opening");
    expect(container.textContent).toContain(result === "rejected" ? "Retry save" : "couldn’t verify");
  }
});

it.each([false, true])("counts the first visible words once even when the first frame was clipped (%s)", async clipped => {
  const input = openPanel();
  type(input, "Does this sound awkward?");
  const measure = vi.spyOn(performance, "measure");
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  let visible = !clipped;
  bounds.mockImplementation(function (this: HTMLElement) {
    const top = this.classList.contains("agent-panel-prose") && !visible ? 120 : 10;
    return new DOMRect(0, top, 240, 40);
  });
  try {
    await send();
    expect(document.visibilityState).toBe("visible");
    const show = (text: string) => {
      state.agent.conversation = {
        runId: "answer",
        items: [
          { id: "u", type: "user", text: "Does this sound awkward?" },
          { id: "a", type: "text", text },
        ],
      };
      act(() => root.render(<Workspace />));
      const prose = container.querySelector<HTMLElement>("[data-latest] .agent-panel-prose")!;
      expect(prose.textContent).toContain("The first line");
      Object.defineProperty(prose, "innerText", { configurable: true, get: () => prose.textContent });
      nextFrame();
    };
    show("The first line");
    expect(measure.mock.calls.filter(([name]) => name === "chat:layout")).toHaveLength(1);
    if (clipped) expect(measure.mock.calls.filter(([name]) => name === "chat:visible")).toHaveLength(0);
    visible = true;
    show("The first line is clear.");
    nextFrame();
    expect(measure.mock.calls.filter(([name]) => name === "chat:visible")).toHaveLength(1);
  } finally {
    measure.mockRestore();
    bounds.mockRestore();
  }
});

it.each([false, true])("keeps Continue for interrupted text with a later thought (%s)", async hasThought => {
  state.agent.conversation = {
    runId: null,
    cancelled: true,
    items: [
      { id: "u", type: "user", text: "Plan the trip" },
      { id: "a", type: "text", text: "The booking covers the first", stopped: true },
      ...(hasThought ? [{ id: "t", type: "thinking", text: "Checking the date." }] : []),
    ],
  };
  openPanel();
  expect(container.querySelector("[data-transcript-item=a] .agent-reply-body[data-pending]")).toBeTruthy();
  const resume = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Continue");
  expect(resume).toBeTruthy();
  await act(async () => { resume!.click(); });
  expect(state.agent.send).toHaveBeenCalledWith(expect.stringContaining("The booking covers the first"),
    undefined, "coedit", expect.anything());
});
