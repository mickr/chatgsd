// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as McpService from "../../services/mcp";
import type * as AgentService from "../../services/agent";
import type { McpServer } from "../../services/mcp";

const state = vi.hoisted(() => ({ servers: [] as unknown[] }));
vi.mock("../../context/McpContext", () => ({
  useMcp: () => ({ servers: state.servers, error: null, refresh: vi.fn() }),
}));
vi.mock("../../services/mcp", async (original) => ({
  ...await original<typeof McpService>(),
  readTool: vi.fn(),
}));
vi.mock("../../services/agent", async (original) => ({
  ...await original<typeof AgentService>(),
  readMeeting: vi.fn(() => Promise.reject("Sign in with ChatGPT")),
}));
vi.mock("../../services/projects", () => ({ search: vi.fn(() => Promise.resolve([])), readFile: vi.fn(), openFile: vi.fn() }));
vi.mock("../../services/notes", () => ({ searchNotes: vi.fn(() => Promise.resolve([
  { id: "current", title: "Open note", preview: "", modified: 0, score: 1 },
  { id: "refund-plan", title: "Refund plan", preview: "Refunds wait for the ledger", modified: 0, score: 1 },
])) }));
const mcp = await import("../../services/mcp");
const agentService = await import("../../services/agent");
const { ContextCenter } = await import("./ContextCenter");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView = vi.fn();
let root: Root;
let container: HTMLDivElement;

const meetingsHub: McpServer = {
  id: "s1", name: "Meetings Hub", key: "meetings_hub", url: "https://mcp.example.test/mcp", command: null, transport: "http",
  enabled: true, local: false, clientId: null, callbackPort: null, clientSecret: false, needsClient: false,
  auth: "oauth", status: "connected", detail: null, hint: null,
  tools: [
    { name: "search_conversations", title: null, description: "", readOnly: true, policy: "allow",
      inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } } } },
    { name: "get_conversation_context", title: null, description: "", readOnly: true, policy: "allow",
      inputSchema: { type: "object", required: ["conversation_id"] } },
    { name: "create_client_task", title: null, description: "", readOnly: false, policy: "ask" },
  ],
};
const MEETINGS = JSON.stringify({ conversations: [
  { id: "c-7", title: "Checkout sync", summary_excerpt: "Cards first, refunds later." },
  { id: "c-8", title: "Vendor call", summary_excerpt: "Retry limits." },
] });
const DETAIL = JSON.stringify({ title: "Checkout sync", decisions: ["Ship card payments first"], action_items: [{ text: "Ana drafts the refund ticket" }] });

const flush = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
};
const press = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init })); });
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === name)!;

function render(props: Partial<Parameters<typeof ContextCenter>[0]> = {}) {
  const onSend = vi.fn(() => Promise.resolve(true));
  const onClose = vi.fn();
  act(() => root.render(<ContextCenter profile={{ projects: true, mcp: true }} onClose={onClose} onSend={onSend} blocked={null} {...props} />));
  return { onSend, onClose };
}

beforeEach(() => {
  vi.useFakeTimers();
  state.servers = [meetingsHub];
  vi.mocked(mcp.readTool).mockReset().mockImplementation((_server, tool) =>
    Promise.resolve(tool === "search_conversations" ? MEETINGS : DETAIL));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it("does not query unshared services or projects when opening context", async () => {
  const projects = await import("../../services/projects");
  vi.mocked(projects.search).mockClear();
  render({ profile: { projects: false, mcp: false } });
  await flush();
  expect(mcp.readTool).not.toHaveBeenCalled();
  expect(projects.search).not.toHaveBeenCalled();
});

it("lists recent meetings on open and reads the focused one in full", async () => {
  render();
  await flush();
  await flush();
  expect([...document.querySelectorAll(".context-title")].map((title) => title.textContent)).toEqual(["Checkout sync", "Vendor call"]);
  expect(mcp.readTool).toHaveBeenCalledWith("s1", "search_conversations", { limit: 15 });
  expect(mcp.readTool).toHaveBeenCalledWith("s1", "get_conversation_context", { conversation_id: "c-7" });
  expect(document.querySelector(".context-preview")!.textContent).toContain("Ship card payments first");
  expect(document.querySelector(".context-preview")!.textContent).toContain("Ana drafts the refund ticket");
  // Browsing never reaches a tool that could change something.
  expect(vi.mocked(mcp.readTool).mock.calls.map(([, tool]) => tool)).not.toContain("create_client_task");
});

it("sends the agent off with what was picked and closes", async () => {
  const { onSend, onClose } = render();
  await flush();
  const search = document.querySelector<HTMLInputElement>(".context-search input")!;
  press(search, "ArrowDown");
  press(search, "Enter");
  expect(document.querySelector(".context-chip")!.textContent).toContain("Vendor call");
  await act(async () => buttonNamed("Bring decisions into the note").click());
  expect(onSend).toHaveBeenCalledTimes(1);
  const [message, attached] = (onSend.mock.calls[0] as unknown) as [string, Array<{ title: string; brief: string }>];
  expect(message).toMatch(/decisions, actions with owners/);
  expect(attached.map((item) => item.title)).toEqual(["Vendor call"]);
  expect(attached[0].brief).toContain('{"conversation_id":"c-8"}');
  expect(onClose).toHaveBeenCalled();
});

it("keeps the picks while the agent is busy and says why nothing can go", async () => {
  const { onSend } = render({ blocked: "The agent is working on something." });
  await flush();
  const search = document.querySelector<HTMLInputElement>(".context-search input")!;
  press(search, "Enter");
  expect(buttonNamed("Bring decisions into the note").disabled).toBe(true);
  expect(document.querySelector(".context-blocked")!.textContent).toBe("The agent is working on something.");
  expect(onSend).not.toHaveBeenCalled();
});

it("shows a service's error where its results would be", async () => {
  vi.mocked(mcp.readTool).mockImplementation(() => Promise.reject("Sign in again"));
  render();
  await flush();
  expect(document.querySelector(".context-warn")!.textContent).toContain("Sign in again");
});

it("lets the writer quote a meeting as they read it, and records the read with the message", async () => {
  const transcript = JSON.stringify({ conversation: {
    title: "Checkout sync", owner_name: "Sam", summary_markdown: "Cards first.",
    transcript: [
      { speaker_name: "Ana", start_time: "2026-12-01T10:00:00Z", text: "Let's not hold cards for refunds." },
      { speaker_name: "Ravi", start_time: "2026-12-01T10:00:09Z", text: "Agreed, refunds after the ledger." },
    ],
  } });
  vi.mocked(mcp.readTool).mockImplementation((_server, tool) =>
    Promise.resolve(tool === "search_conversations" ? MEETINGS : transcript));
  const { onSend } = render();
  await flush();
  await flush();
  const turns = [...document.querySelectorAll(".transcript-turn")];
  expect(turns.map((turn) => turn.querySelector(".transcript-speaker")!.textContent)).toEqual(["Ana", "Ravi"]);
  await act(async () => turns[0].querySelector<HTMLButtonElement>(".transcript-quote")!.click());
  expect(document.querySelector(".context-chip")!.textContent).toContain("“Let's not hold cards for refunds.”");
  await act(async () => buttonNamed("Bring decisions into the note").click());
  const [, attached, reads] = (onSend.mock.calls[0] as unknown) as [string, Array<{ noun: string }>, unknown[]];
  expect(attached.map((item) => item.noun)).toEqual(["quote"]);
  expect(reads).toEqual([{
    input: { server: "Meetings Hub", tool: "get_conversation_context", arguments: { conversation_id: "c-7" } },
    output: "Summary:\nCards first.\n\nTranscript:\n[0:00] Ana: Let's not hold cards for refunds.\n[0:09] Ravi: Agreed, refunds after the ledger.",
  }]);
});

it("marks where the search turns up in the meeting", async () => {
  const transcript = JSON.stringify({ transcript: [
    { speaker_name: "Ana", text: "Refunds wait." },
    { speaker_name: "Ravi", text: "Cards first." },
    { speaker_name: "Ana", text: "Refunds after the ledger." },
  ] });
  vi.mocked(mcp.readTool).mockImplementation((_server, tool) =>
    Promise.resolve(tool === "search_conversations" ? MEETINGS : transcript));
  render({ note: { id: "current", title: "Open note", content: "" } });
  const search = document.querySelector<HTMLInputElement>(".context-search input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "refunds");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
  await flush();
  expect(document.querySelector(".transcript-bar")!.textContent).toContain("Said 2 times");
  // The writer's other notes come up too, never the one the agent is already in.
  const titles = [...document.querySelectorAll(".context-title")].map((title) => title.textContent);
  expect(titles).toContain("Refund plan");
  expect(titles).not.toContain("Open note");
  expect([...document.querySelectorAll(".transcript-turn mark")].map((mark) => mark.textContent)).toEqual(["Refunds", "Refunds"]);
});

it("reads a meeting saved as a Markdown file in a project as a meeting", async () => {
  const projects = await import("../../services/projects");
  state.servers = [];
  vi.mocked(projects.search).mockResolvedValueOnce([
    { id: "project:Work/hex/2026-12-03 Ticket sync", title: "Ticket sync", modified: 0, snippet: "", meeting: true },
    { id: "project:Work/docs/architecture", title: "Architecture", modified: 0, snippet: "", meeting: false },
  ]);
  vi.mocked(projects.readFile).mockResolvedValue(
    "# Ticket sync\n\n## Transcript\n\n**Them** · 00:00\nWe adopted a standard.\n\n**You** · 00:39\nWho enforces it?\n\n**Them** · 01:52\nNobody yet.\n");
  render();
  await flush();
  await flush();
  expect([...document.querySelectorAll(".context-group-label")].map((label) => label.textContent))
    .toEqual(["Meetings · Projects", "Docs · Projects"]);
  expect(projects.readFile).toHaveBeenCalledWith("project:Work/hex/2026-12-03 Ticket sync");
  expect([...document.querySelectorAll(".transcript-speaker")].map((speaker) => speaker.textContent)).toEqual(["Them", "You", "Them"]);
});

it("calls out what matters in a meeting, and sends one moment off as a ticket", async () => {
  const transcript = JSON.stringify({ transcript: [
    { speaker_name: "Ana", text: "Morning all." },
    { speaker_name: "Ravi", text: "x".repeat(850) },
    { speaker_name: "Ana", text: "I'll add retry limits to the capture job by Friday." },
    { speaker_name: "Ravi", text: "Good, and refunds stay after the ledger." },
  ] });
  vi.mocked(mcp.readTool).mockImplementation((_server, tool) =>
    Promise.resolve(tool === "search_conversations" ? MEETINGS : transcript));
  const empty = { decision: null, commitment: null, risk: null, ticket: null, openQuestion: null, bearsOnNote: null, importance: 1 };
  vi.mocked(agentService.readMeeting).mockResolvedValue({
    kind: "decision", worthReading: 0.9, leftOpen: 0.2, bearsOnNote: 0.8,
    stretches: [empty, { ...empty, commitment: 0.97, ticket: 0.9, importance: 2 }],
  });
  const { onSend } = render({ note: { id: "current", title: "Checkout plan", content: "Retries: undecided." } });
  await flush();
  await flush();
  await flush();
  const [meeting] = vi.mocked(agentService.readMeeting).mock.calls[0];
  expect(meeting.note).toEqual({ title: "Checkout plan", text: "Retries: undecided." });
  expect(meeting.stretches.map((stretch) => stretch.turns.length)).toEqual([2, 2]);
  const flags = document.querySelector(".moments-flags")!.textContent;
  expect(flags).toContain("Worth reading");
  expect(flags).toContain("Bears on your note");
  expect(flags).not.toContain("Left open");
  const moments = [...document.querySelectorAll(".moment")];
  expect(moments.map((moment) => moment.querySelector(".moment-tags")!.textContent)).toEqual(["CommitmentTicket"]);
  expect(document.querySelectorAll(".transcript-timeline button")).toHaveLength(1);
  await act(async () => [...moments[0].querySelectorAll("button")].find((button) => button.textContent === "Create ticket")!.click());
  const [message, attached, reads] = (onSend.mock.calls[0] as unknown) as [string, Array<{ noun: string; title: string }>, Array<{ output: string }>];
  expect(message).toMatch(/Draft a ticket from this moment/);
  // The moment's own turns go word for word, so the agent's card can vouch for them.
  expect(attached.map((item) => [item.noun, item.title])).toEqual([
    ["quote", "I'll add retry limits to the capture job by Friday."],
    ["quote", "Good, and refunds stay after the ledger."],
  ]);
  expect(reads[0].output).toContain("Ana: I'll add retry limits to the capture job by Friday.");
});

it("still shows the meeting when what matters in it can't be found", async () => {
  const transcript = JSON.stringify({ transcript: [
    { speaker_name: "Ana", text: "Refunds wait." },
    { speaker_name: "Ravi", text: "Cards first." },
  ] });
  vi.mocked(mcp.readTool).mockImplementation((_server, tool) =>
    Promise.resolve(tool === "search_conversations" ? MEETINGS : transcript));
  vi.mocked(agentService.readMeeting).mockRejectedValue("Sign in with ChatGPT to use Decisions.");
  render();
  await flush();
  await flush();
  await flush();
  expect(document.querySelector(".moments-note")!.textContent).toContain("Sign in with ChatGPT");
  expect(document.querySelectorAll(".transcript-turn")).toHaveLength(2);
});
