// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import type * as AgentContextModule from "../../context/AgentContext";
import { AgentDocumentProvider } from "../../context/AgentDocumentContext";
import { clearMeaningCache } from "../../lib/agent/lens/meaning";
import { TooltipProvider } from "../ui";
import { AgentChanges, ScratchDocument } from "./AgentChanges";
import { Frontmatter } from "./Frontmatter";
import { lowlight } from "./lowlight";
import { ScratchBlockMath } from "./MathExtensions";
import { NoteReadingLens, ReadingLensToggle } from "./NoteReadingLens";
import { readingLensKey } from "./ReadingLens";
import { Wikilink } from "./Wikilink";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  agent: {} as Record<string, unknown>,
  useRealAgent: false,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../services/notes", () => ({
  getSettings: mocks.getSettings,
  updateSettings: mocks.updateSettings,
}));
vi.mock("../../services/agent", async (original) => ({
  ...(await original<typeof import("../../services/agent")>()),
  getStatus: vi.fn().mockResolvedValue({ status: "signed_out", detail: null, account: null }),
  getEngineRoomStatus: vi.fn().mockResolvedValue({
    status: "ready",
    serverUrl: "https://engineroom.sh",
    account: { name: "Ada", email: "ada@example.com" },
    webSearch: false,
    detail: null,
  }),
  listModels: vi.fn().mockResolvedValue([]),
  listConversations: vi.fn().mockResolvedValue([]),
  getNoteMemory: vi.fn().mockResolvedValue(null),
  onAgentEvent: vi.fn().mockResolvedValue(() => {}),
  onToolRequest: vi.fn().mockResolvedValue(() => {}),
  onEngineRoomSessionChanged: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../context/AgentContext", async (original) => {
  const actual = await original<typeof AgentContextModule>();
  return {
    ...actual,
    useAgent: () => (mocks.useRealAgent ? actual.useAgent() : mocks.agent),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const editors: Editor[] = [];
let container: HTMLDivElement;
let root: Root;

function openNote(markdown: string, noteId = "note-1"): { editor: Editor; host: HTMLDivElement } {
  const host = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element: host,
    extensions: [
      ScratchDocument,
      AgentChanges,
      StarterKit.configure({ codeBlock: false, link: false }),
      CodeBlockLowlight.configure({ lowlight, defaultLanguage: null }),
      Link.configure({ openOnClick: false }),
      Image.configure({ inline: false, allowBase64: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit,
      Frontmatter,
      Markdown,
      Wikilink,
      ScratchBlockMath,
    ],
  });
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  Object.assign(editor.storage.scratchDocument, {
    noteId,
    title: "Note",
    session: 1,
  });
  editors.push(editor);
  return { editor, host };
}

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    open: false,
    focusPanel: vi.fn(),
    readingLens: true,
    setReadingLens: vi.fn(),
    lensLabels: false,
    setLensLabels: vi.fn(),
    engineRoomStatus: { status: "ready" },
    pendingQuestion: null,
    send: vi.fn().mockResolvedValue(true),
    conversation: { sessionId: "s1", items: [], runId: null, error: null },
    ...overrides,
  };
}

beforeEach(() => {
  clearMeaningCache();
  mocks.useRealAgent = false;
  mocks.invoke.mockReset();
  mocks.getSettings.mockReset().mockResolvedValue({ theme: { mode: "system" } });
  mocks.updateSettings.mockReset().mockResolvedValue(undefined);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  for (const editor of editors.splice(0)) {
    const parent = editor.view.dom.parentElement;
    editor.destroy();
    parent?.remove();
  }
  vi.useRealTimers();
});

describe("NoteReadingLens", () => {
  it("draws a missing figure mark against mcp_call reads, opens a popover, and sends Check it", async () => {
    const { editor, host } = openNote(
      "Monthly churn fell to 4.4% in May according to the export. The change clearly improved customer retention overall. The team should keep the new pricing tier live.",
    );
    const send = vi.fn().mockResolvedValue(true);
    const focusPanel = vi.fn();
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: false,
      send,
      focusPanel,
      conversation: {
        sessionId: "s1",
        runId: null,
        error: null,
        items: [
          {
            id: "r1",
            type: "tool",
            name: "mcp_call",
            input: { server: "billing", tool: "get_churn" },
            ok: true,
            output: "May churn was 4.8% across Starter.",
          },
        ],
      },
    });

    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });

    // Missing figure is decorated directly inside the editor DOM, and invoke was never called.
    const missingSpan = host.querySelector(".lens-mark.lens-missing");
    expect(missingSpan?.textContent).toBe("4.4%");
    expect(mocks.invoke).not.toHaveBeenCalled();

    // Summary shows the count and the note-specific opt-in wording.
    const summary = container.querySelector(".agent-lens-summary");
    expect(summary?.textContent).toContain("1 figure not in what was read");
    expect(summary?.textContent).toContain(
      "Label what each sentence is doing. Sends this note's text to DeepSeek through Engine Room.",
    );

    // Click the missing figure -> popover opens with description and Check it button.
    const missingPos = 1 + "Monthly churn fell to ".length + 1;
    act(() => {
      editor.view.someProp("handleClick", (fn) =>
        Boolean(fn(editor.view, missingPos, new MouseEvent("mouseup", { button: 0, clientX: 50, clientY: 50 }))),
      );
    });

    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain(
      "Not in anything the agent read from your connected services",
    );

    const checkButton = dialog.querySelector("button")!;
    expect(checkButton.textContent).toBe("Check it");
    act(() => checkButton.click());

    expect(focusPanel).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Check this against a source: Monthly churn fell to 4.4% in May according to the export.",
      undefined,
      "coedit",
    );
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("draws nothing and never invokes lens_label when the reading lens is off", async () => {
    vi.useFakeTimers();
    const { editor, host } = openNote(
      "Monthly churn fell to 4.4% in May according to the export. The change clearly improved customer retention overall. The team should keep the new pricing tier live.",
    );
    mocks.agent = makeAgent({
      readingLens: false,
      lensLabels: true,
      conversation: {
        sessionId: "s1",
        runId: null,
        error: null,
        items: [
          { id: "r1", type: "tool", name: "mcp_call", input: {}, ok: true, output: "May churn was 4.8%." },
        ],
      },
    });

    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(readingLensKey.getState(editor.state)).toBeUndefined();
    expect(host.querySelector(".lens-mark")).toBeNull();
    expect(container.querySelector(".agent-lens-summary")).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("labels visible sentences after 1500 ms idle and clears decorations when turned off", async () => {
    vi.useFakeTimers();
    const { editor, host } = openNote(
      "Monthly churn fell to 4.4% in May according to the export. The change clearly improved customer retention overall. The team should keep the new pricing tier live.",
    );
    mocks.invoke.mockResolvedValue([
      { label: "support", agreeing: 3 },
      { label: "claim", agreeing: 3 },
      { label: "recommendation", agreeing: 2 },
    ]);
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
    });

    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });

    // Not called before the 1500 ms idle window elapses.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mocks.invoke).not.toHaveBeenCalled();

    // Fires after 1500 ms without a doc change.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".lens-mark.lens-support-solid")).not.toBeNull();
    expect(host.querySelector(".lens-mark.lens-claim-solid")).not.toBeNull();
    expect(host.querySelector(".lens-mark.lens-recommendation-dotted")).not.toBeNull();
    // Solid meaning counts only (dotted recommendation is omitted from counts).
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe(
      "1 claim · 1 supporting fact",
    );

    // Turning the lens off unregisters the plugin and clears all editor decorations.
    mocks.agent = makeAgent({ readingLens: false, lensLabels: true });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });
    expect(readingLensKey.getState(editor.state)).toBeUndefined();
    expect(host.querySelector(".lens-mark")).toBeNull();
  });

  it("exempts figures given by the writer and labels newly scrolled-in blocks after 300 ms", async () => {
    vi.useFakeTimers();
    const { editor, host } = openNote(
      [
        "First visible paragraph mentions 4.4% and 9.9% in the summary. Second visible sentence explains why it changed.",
        "",
        "Offscreen paragraph adds a third sentence for the note. Fourth sentence ends the scrolled section.",
      ].join("\n"),
    );

    const scrollContainer = document.createElement("div");
    scrollContainer.getBoundingClientRect = () =>
      ({ top: 0, bottom: 200, left: 0, right: 600, width: 600, height: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const paragraphs = host.querySelectorAll("p");
    paragraphs[0].getBoundingClientRect = () =>
      ({ top: 20, bottom: 80, left: 0, right: 600, width: 600, height: 60, x: 0, y: 20, toJSON: () => ({}) }) as DOMRect;
    let secondTop = 500;
    paragraphs[1].getBoundingClientRect = () =>
      ({ top: secondTop, bottom: secondTop + 60, left: 0, right: 600, width: 600, height: 60, x: 0, y: secondTop, toJSON: () => ({}) }) as DOMRect;

    mocks.invoke.mockImplementation(async (_cmd: string, args: { sentences: string[] }) =>
      args.sentences.map(() => ({ label: "claim", agreeing: 3 })),
    );
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
      conversation: {
        sessionId: "s1",
        runId: null,
        error: null,
        items: [
          { id: "u1", type: "user", text: "Check the 9.9% figure I wrote earlier." },
          { id: "r1", type: "tool", name: "mcp_call", input: {}, ok: true, output: "Churn was 4.8%." },
        ],
      },
    });

    await act(async () => {
      root.render(
        <NoteReadingLens
          editor={editor}
          noteId="note-1"
          scrollContainerRef={{ current: scrollContainer }}
        />,
      );
    });

    // Writer's 9.9% is exempted; only 4.4% is marked missing.
    const missingSpans = [...host.querySelectorAll(".lens-missing")].map((el) => el.textContent);
    expect(missingSpans).toEqual(["4.4%"]);

    // After 1500 ms idle, only the visible first paragraph's 2 sentences are sent.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect((mocks.invoke.mock.calls[0][1] as { sentences: string[] }).sentences).toEqual([
      "First visible paragraph mentions 4.4% and 9.9% in the summary.",
      "Second visible sentence explains why it changed.",
    ]);

    // Scroll the second paragraph into view -> labels after 300 ms with paragraph 1 as context.
    secondTop = 100;
    await act(async () => {
      scrollContainer.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.invoke.mock.calls[1]).toEqual([
      "lens_label",
      {
        sentences: [
          "Offscreen paragraph adds a third sentence for the note.",
          "Fourth sentence ends the scrolled section.",
        ],
        context: [
          "First visible paragraph mentions 4.4% and 9.9% in the summary.",
          "Second visible sentence explains why it changed.",
        ],
        vocabulary: "general",
      },
    ]);
  });

  it("persists agentReadingLens from the note toolbar toggle", async () => {
    mocks.useRealAgent = true;
    mocks.getSettings.mockResolvedValue({
      theme: { mode: "system" },
      agentReadingLens: false,
      agentLensLabels: false,
    });
    const { AgentProvider } = await import("../../context/AgentContext");

    await act(async () => {
      root.render(
        <AgentDocumentProvider
          value={{
            currentNote: { id: "note-1", title: "Note", content: "", path: "/tmp/note.md", modified: 0 },
            notesFolder: "/tmp/notes",
            selectNote: vi.fn(),
          }}
        >
          <AgentProvider editorRef={{ current: null }} editor={null}>
            <TooltipProvider>
              <ReadingLensToggle />
            </TooltipProvider>
          </AgentProvider>
        </AgentDocumentProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Reading lens"]')!;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      toggle.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(mocks.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ agentReadingLens: true }),
    );
  });
});
