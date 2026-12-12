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
import * as AgentContextModule from "../../context/AgentContext";
import * as agentService from "../../services/agent";
import { AgentDocumentProvider } from "../../context/AgentDocumentContext";
import { resetLineLabels, resetLineVerdicts } from "../../lib/agent/lens/feedback";
import { clearMeaningCache } from "../../lib/agent/lens/meaning";
import { clearRolesCache } from "../../lib/agent/lens/roles";
import { TooltipProvider } from "../ui";
import { AgentChanges, ScratchDocument } from "./AgentChanges";
import { Frontmatter } from "./Frontmatter";
import { lowlight } from "./lowlight";
import { ScratchBlockMath } from "./MathExtensions";
import { canLabelMeaning, NoteReadingLens, ReadingLensToggle } from "./NoteReadingLens";
import { readingLensKey } from "./ReadingLens";
import { Wikilink } from "./Wikilink";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  feedback: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  agent: {} as Record<string, unknown>,
  useRealAgent: false,
}));

// The writer's ratings are a local file, apart from the labelling calls these tests count.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, ...rest: unknown[]) =>
    command.startsWith("lens_feedback_")
      ? mocks.feedback(command, ...rest)
      : mocks.invoke(command, ...rest),
}));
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
  getLensModelStatus: vi.fn().mockResolvedValue({
    installed: false,
    version: "1",
    source: "none",
    archiveBytes: 61_477_375,
  }),
  listModels: vi.fn().mockResolvedValue([]),
  getWorkspaceProfile: vi.fn().mockResolvedValue({
    token: "lens-test", isolated: false, identity: null,
    projects: true, skills: true, mcp: true, computer: true, research: true,
  }),
  listConversations: vi.fn().mockResolvedValue([]),
  getNoteMemory: vi.fn().mockResolvedValue(null),
  onAgentEvent: vi.fn().mockResolvedValue(() => {}),
  onWorkspaceChanged: vi.fn().mockResolvedValue(() => {}),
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
    status: { status: "ready", account: { planNoticeSeen: true } },
    pendingQuestion: null,
    send: vi.fn().mockResolvedValue(true),
    conversation: { sessionId: "s1", items: [], runId: null, error: null },
    ...overrides,
  };
}

beforeEach(() => {
  clearMeaningCache();
  clearRolesCache();
  resetLineVerdicts();
  resetLineLabels();
  mocks.useRealAgent = false;
  mocks.invoke.mockReset();
  mocks.feedback.mockReset().mockImplementation(async (command: string) =>
    command === "lens_feedback_verdicts" ? {} : undefined,
  );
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
      "Label what each sentence is doing through Engine Room.",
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
      "Not in anything the agent read",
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
      { label: "hedge", agreeing: 3 },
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
    // Only the hedge asks something of the writer; a fact says what a line is and a split vote draws nothing.
    expect(host.querySelector(".lens-mark.lens-hedge-solid")).not.toBeNull();
    expect(host.querySelector(".lens-mark.lens-support-solid")).toBeNull();
    expect(host.querySelector(".lens-mark.lens-recommendation-dotted")).toBeNull();
    // The summary still counts every solid label (dotted recommendation is omitted from counts).
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe(
      "1 hedge · 1 supporting fact",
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
        labeller: "assisted",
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

  it("requests whole-note roles only when labels are allowed, draws main-point decoration and gutter label, and shows both role and meaning on click", async () => {
    vi.useFakeTimers();
    const s1 = "We should keep the annual pricing tier live.";
    const s2 = "Monthly churn dropped by half after the spring rollout.";
    const s3 = "Enterprise teams renewed at ninety two percent last quarter.";
    const s4 = "Support ticket volume fell steadily across every region.";
    const s5 = "Finance confirmed gross margin stayed above eighty percent.";
    const markdown = [s1, s2, s3, s4, s5].join("\n\n");

    const scrollEl = document.body.appendChild(document.createElement("div"));
    scrollEl.setAttribute("data-editor-scroll", "");
    scrollEl.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600);

    const { editor, host } = openNote(markdown);
    scrollEl.appendChild(host);
    editor.view.dom.getBoundingClientRect = () => new DOMRect(180, 0, 600, 800);
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => {
      const idx = editor.state.doc.textBetween(0, pos, "\n").split("\n").length - 1;
      return { top: 40 + idx * 32, bottom: 60 + idx * 32, left: 180, right: 180 };
    });

    mocks.invoke.mockImplementation(async (command: string, args: { sentences: string[] }) => {
      if (command === "lens_roles") {
        return args.sentences.map((_, i) => {
          if (i === 0) return { role: "main", agreeing: 3, riskAgreeing: 0, dropped: false };
          if (i === 1) return { role: "cornerstone", agreeing: 2, riskAgreeing: 0, dropped: false };
          if (i === 2) return { role: "key_fact", agreeing: 3, riskAgreeing: 0, dropped: false };
          return { role: null, agreeing: 0, riskAgreeing: 0, dropped: false };
        });
      }
      return args.sentences.map((_, i) => ({
        label: i === 0 ? "recommendation" : "support",
        agreeing: 3,
      }));
    });

    // With labels off, lens_roles is never invoked.
    mocks.agent = makeAgent({ readingLens: true, lensLabels: false });
    await act(async () => {
      root.render(
        <NoteReadingLens
          editor={editor}
          noteId="note-1"
          scrollContainerRef={{ current: scrollEl }}
        />,
      );
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(mocks.invoke).not.toHaveBeenCalled();

    // Turning labels on triggers lens_roles immediately once for all 5 sentences.
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });
    await act(async () => {
      root.render(
        <NoteReadingLens
          editor={editor}
          noteId="note-1"
          scrollContainerRef={{ current: scrollEl }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const roleCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles");
    expect(roleCalls).toHaveLength(1);
    expect((roleCalls[0][1] as { sentences: string[] }).sentences).toEqual([s1, s2, s3, s4, s5]);

    expect(host.querySelector(".lens-mark.lens-role-main-solid")?.textContent).toBe(s1);
    expect(host.querySelector(".lens-mark.lens-role-cornerstone-dotted")?.textContent).toBe(s2);
    expect(host.querySelector(".lens-mark.lens-role-key_fact-solid")?.textContent).toBe(s3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    const gutterTexts = [...scrollEl.querySelectorAll(".lens-gutter-label")].map((el) => el.textContent);
    expect(gutterTexts).toContain("main point");
    expect(gutterTexts).toContain("cornerstone?");
    expect(gutterTexts).toContain("key fact");

    // Summary leads with role counts (solid and dotted both counted).
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe(
      "main point found · 1 cornerstone · 1 key fact",
    );

    // Let meaning labelling run too, then click sentence 1 -> the role outranks its meaning label.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    const firstGutter = scrollEl.querySelector(".lens-gutter-label")!;
    expect(firstGutter.textContent).toBe("main point");

    act(() => {
      editor.view.someProp("handleClick", (fn) =>
        Boolean(fn(editor.view, 5, new MouseEvent("mouseup", { button: 0, clientX: 50, clientY: 50 }))),
      );
    });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-label")).toBe("Main point · all three passes picked it");
    expect(dialog.querySelector(".lens-card-also")).toBeNull();

    scrollEl.remove();
  });

  it("drops an edited main-point mark immediately, keeps unrelated edits mapped until 5000 ms, and never reruns roles on scroll", async () => {
    vi.useFakeTimers();
    const s1 = "Opening sentence sets the stage for the team.";
    const s2 = "We should move checkout to the new ledger service.";
    const s3 = "Legacy ledger latency spiked three times last month.";
    const s4 = "Migration takes two weeks with no planned downtime.";
    const s5 = "Every client SDK already supports the v2 payload.";
    const markdown = [s1, s2, s3, s4, s5].join("\n\n");

    const scrollEl = document.body.appendChild(document.createElement("div"));
    scrollEl.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600);
    const { editor, host } = openNote(markdown);

    mocks.invoke.mockImplementation(async (command: string, args: { sentences: string[] }) => {
      if (command === "lens_roles") {
        return args.sentences.map((_, i) => {
          if (i === 1) return { role: "main", agreeing: 3, riskAgreeing: 0, dropped: false };
          if (i === 2) return { role: "cornerstone", agreeing: 3, riskAgreeing: 0, dropped: false };
          return { role: null, agreeing: 0, riskAgreeing: 0, dropped: false };
        });
      }
      return args.sentences.map(() => ({ label: "support", agreeing: 3 }));
    });
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });

    await act(async () => {
      root.render(
        <NoteReadingLens
          editor={editor}
          noteId="note-1"
          scrollContainerRef={{ current: scrollEl }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe(s2);
    expect(host.querySelector(".lens-role-cornerstone-solid")?.textContent).toBe(s3);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(1);

    // Scrolling must never trigger lens_roles.
    await act(async () => {
      scrollEl.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(1);

    // Editing sentence 1 (unrelated) keeps the main-point decoration mapped across backing/meaning timers.
    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText("Today, ", 1));
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe(s2);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(1);

    // Editing inside the main-point sentence drops its role mark immediately while keeping the cornerstone.
    const mainPos = readingLensKey
      .getState(editor.state)!
      .marks.find((entry) => entry.mark.kind === "role" && entry.mark.role === "main")!.from;
    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText("quickly ", mainPos + 10));
    });
    expect(host.querySelector(".lens-role-main-solid")).toBeNull();
    expect(host.querySelector(".lens-role-cornerstone-solid")?.textContent).toBe(s3);
    expect(container.querySelector(".agent-lens-summary")?.textContent).not.toContain(
      "main point found",
    );

    // 5000 ms after the edit, lens_roles runs once on the revised note.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(2);
    expect(host.querySelector(".lens-role-main-solid")).not.toBeNull();

    scrollEl.remove();
  });

  it("keeps sentence labels drawn and surfaces the error when lens_roles fails", async () => {
    vi.useFakeTimers();
    const markdown = Array.from(
      { length: 5 },
      (_, i) => `Sentence number ${i + 1} explains an observed system behaviour.`,
    ).join(" ");
    const { editor, host } = openNote(markdown);

    let failRoles = false;
    mocks.invoke.mockImplementation(async (command: string, args: { sentences: string[] }) => {
      if (command === "lens_roles") {
        if (failRoles) throw new Error("Engine Room is busy (429).");
        return args.sentences.map((_, i) =>
          i === 0 ? { role: "main", agreeing: 3, riskAgreeing: 0, dropped: false } : { role: null, agreeing: 0, riskAgreeing: 0, dropped: false },
        );
      }
      return args.sentences.map((_, i) => ({ label: i === 2 ? "hedge" : "claim", agreeing: 3 }));
    });
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });

    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(host.querySelectorAll(".lens-mark.lens-hedge-solid")).toHaveLength(1);

    // Edit a sentence so meaning re-labels at 1500 ms and roles re-runs at 5000 ms and fails.
    failRoles = true;
    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText("Updated ", 1));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(host.querySelectorAll(".lens-mark.lens-hedge-solid")).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });

    expect(host.querySelectorAll(".lens-mark.lens-hedge-solid")).toHaveLength(1);
    const summary = container.querySelector(".agent-lens-summary")!;
    expect(summary.textContent).toContain("4 claims · 1 hedge");
    expect(summary.querySelector(".agent-lens-summary-error")?.textContent).toBe(
      "Engine Room is busy (429).",
    );
  });

  it("runs lens_roles on notes over 150 sentences and only shows too_long above 2,400 sentences", async () => {
    vi.useFakeTimers();
    const mediumMarkdown = Array.from(
      { length: 180 },
      (_, i) => `Long note sentence ${i + 1} carries one detail.`,
    ).join(" ");
    const { editor: mediumEditor } = openNote(mediumMarkdown, "note-180");

    mocks.invoke.mockImplementation(async (cmd: string, args?: { sentences?: string[] }) => {
      if (cmd === "lens_roles") {
        return (args?.sentences ?? []).map((_, i) => ({
          role: i === 0 ? "main" : null,
          agreeing: i === 0 ? 3 : 0,
          dropped: false,
          riskAgreeing: i === 2 ? 3 : 0,
        }));
      }
      return [];
    });
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });

    await act(async () => {
      root.render(<NoteReadingLens editor={mediumEditor} noteId="note-180" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(1);
    const mediumSummary = container.querySelector(".agent-lens-summary")?.textContent ?? "";
    expect(mediumSummary).toContain("main point found · 1 risk");
    expect(mediumSummary).not.toContain("Too long to find main ideas and risks");

    mocks.invoke.mockClear();
    const hugeMarkdown = Array.from(
      { length: 2401 },
      (_, i) => `Huge note sentence ${i + 1} carries one detail.`,
    ).join(" ");
    const { editor: hugeEditor } = openNote(hugeMarkdown, "note-2401");

    await act(async () => {
      root.render(<NoteReadingLens editor={hugeEditor} noteId="note-2401" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(0);
    const summaryText = container.querySelector(".agent-lens-summary")?.textContent ?? "";
    expect(summaryText.match(/Too long to find main ideas and risks \(over 2,400 sentences\)\./g)).toHaveLength(
      1,
    );
  });

  it("defaults agentLensLabeller to assisted in AgentProvider", async () => {
    mocks.useRealAgent = true;
    mocks.getSettings.mockResolvedValue({ theme: { mode: "system" } });
    const { AgentProvider, useAgent } = await import("../../context/AgentContext");
    let captured!: ReturnType<typeof useAgent>;

    function Probe() {
      captured = useAgent();
      return null;
    }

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
            <Probe />
          </AgentProvider>
        </AgentDocumentProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(captured.lensLabeller).toBe("assisted");
  });

  it("evaluates canLabel across Engine Room, local mode, and model install combinations", () => {
    expect(
      canLabelMeaning({
        labelsAllowed: true,
        engineRoomReady: true,
        labeller: "assisted",
        modelInstalled: false,
      }),
    ).toBe(true);
    expect(
      canLabelMeaning({
        labelsAllowed: true,
        engineRoomReady: false,
        labeller: "assisted",
        modelInstalled: true,
      }),
    ).toBe(false);
    expect(
      canLabelMeaning({
        labelsAllowed: true,
        engineRoomReady: false,
        labeller: "local",
        modelInstalled: true,
      }),
    ).toBe(true);
    expect(
      canLabelMeaning({
        labelsAllowed: true,
        engineRoomReady: false,
        labeller: "local",
        modelInstalled: false,
      }),
    ).toBe(false);
    expect(
      canLabelMeaning({
        labelsAllowed: false,
        engineRoomReady: true,
        labeller: "local",
        modelInstalled: true,
      }),
    ).toBe(false);
  });

  it.each([true, false])("keeps local sentence checks on device with cloud accounts ready=%s", async signedIn => {
    vi.useFakeTimers();
    const { editor, host } = openNote(
      "The audit covered one site [1]. The count excludes temporary staff [2]. What happened at the other site [3]? Fourth sentence adds detail. Fifth sentence closes the note.",
    );
    mocks.invoke.mockImplementation(async (_cmd: string, args: { sentences: string[] }) =>
      args.sentences.map((_, i) => ({
        label: i === 0 ? "hedge" : i === 2 ? "question" : "support",
        agreeing: i === 0 ? 1 : 3,
        settledBy: "model",
      })),
    );
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
      lensLabeller: "local",
      lensModelStatus: { installed: true, version: "1", source: "installed", archiveBytes: 61_477_375 },
      engineRoomStatus: { status: signedIn ? "ready" : "signed_out" },
      status: signedIn ? { status: "ready", account: { planNoticeSeen: true } } : { status: "signed_out", account: null },
    });

    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_roles")).toHaveLength(0);
    const labelCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_label");
    expect(labelCalls).toHaveLength(1);
    expect(labelCalls[0][1]).toMatchObject({ labeller: "local", vocabulary: "general" });
    expect(host.querySelector(".lens-mark.lens-question-solid")).not.toBeNull();
    expect(host.querySelector(".lens-mark.lens-hedge-dotted")).toBeNull();
  });

  it("does not fall back to either provider if the local model is removed", async () => {
    vi.useFakeTimers();
    const { editor } = openNote(
      "An auditor requested evidence. The owner supplied a screenshot. It names one system. The other systems are unknown. Ask for their records.",
    );
    mocks.agent = makeAgent({
      readingLens: true, lensLabels: true, lensLabeller: "local",
      lensModelStatus: { installed: false, source: "none" },
    });
    await act(async () => root.render(<NoteReadingLens editor={editor} noteId="note-1" />));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "lens_label" || cmd === "lens_roles")).toEqual([]);
  });
});

describe("rating the reading lens", () => {
  const lines = [
    "Decision: we ship the importer behind a flag in March.",
    "Ana will draft the migration plan for the team.",
    "Sam to book the room for the offsite next week.",
    "We talked about pricing for a while after lunch.",
    "Ravi owns the on-call rota from the next sprint.",
  ];
  const [decision, draft, room] = lines;
  const markdown = lines.map((line) => `- ${line}`).join("\n");
  const BACKING_RECOMPUTE_MS = 500;

  function lensAnswers() {
    mocks.invoke.mockImplementation(async (command: string, args: { sentences: string[] }) => {
      if (command === "lens_roles") {
        return args.sentences.map((_, i) => {
          if (i === 0) return { role: "main", agreeing: 3, dropped: false, riskAgreeing: 0 };
          if (i === 1) return { role: "key_fact", agreeing: 2, dropped: true, riskAgreeing: 0 };
          return { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 };
        });
      }
      return args.sentences.map(() => ({ label: "support", agreeing: 3 }));
    });
  }

  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  async function openLens(lensLabels = true) {
    vi.useFakeTimers();
    const { editor, host } = openNote(markdown);
    lensAnswers();
    mocks.agent = makeAgent({ readingLens: true, lensLabels });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });
    await settle();
    return { editor, host };
  }

  function posOf(editor: Editor, text: string): number {
    let found = -1;
    editor.state.doc.descendants((node, pos) => {
      if (found < 0 && node.isText && node.text?.includes(text)) found = pos + node.text.indexOf(text);
    });
    return found + 3;
  }

  function altClick(editor: Editor, text: string, altKey = true) {
    act(() => {
      editor.view.someProp("handleClick", (fn) =>
        Boolean(
          fn(editor.view, posOf(editor, text), new MouseEvent("mouseup", { button: 0, altKey, clientX: 40, clientY: 40 })),
        ),
      );
    });
  }

  /** Types into the last line, so the roles cache no longer holds the note and the next pass is 5000 ms away. */
  async function editElsewhere(editor: Editor) {
    await act(async () => {
      editor.commands.insertContentAt(posOf(editor, "Ravi") - 3, "Then ");
    });
  }

  const roleCalls = () => mocks.invoke.mock.calls.filter(([command]) => command === "lens_roles");
  const roleMarks = (host: HTMLElement) =>
    [...host.querySelectorAll(".lens-mark[class*='lens-role-']")].map((el) => [el.textContent, el.className]);

  const popoverFirstLine = () => container.querySelector('[role="dialog"]')?.getAttribute("aria-label");
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const saved = () =>
    mocks.feedback.mock.calls
      .filter(([command]) => command === "lens_feedback_record")
      .map(([, args]) => (args as { entry: unknown }).entry);

  it("rates any line with ⌥-click: a pick draws at once, a turned-off mark goes, and each verdict is saved with what the lens made of the line", async () => {
    const { editor, host } = await openLens();
    expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe(decision);
    expect(host.querySelectorAll(".lens-mark[class*='lens-role-']")).toHaveLength(1);

    altClick(editor, draft);
    expect(popoverFirstLine()).toBe("The lens didn't mark this line.");
    act(() => button("This line matters").click());

    expect(host.querySelector(".lens-role-picked-solid")?.textContent).toBe(draft);
    expect(popoverFirstLine()).toBe("Your pick · you marked this line");
    expect(button("This line matters").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe("main point found · 1 line you marked");

    altClick(editor, decision);
    expect(popoverFirstLine()).toBe("Main point · all three passes picked it");
    act(() => button("Don't mark this line").click());
    expect(host.querySelector(".lens-role-main-solid")).toBeNull();
    expect(popoverFirstLine()).toBe("You turned off the lens's mark here.");

    act(() => button("Don't mark this line").click());
    expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe(decision);
    expect(button("Don't mark this line").getAttribute("aria-pressed")).toBe("false");

    await settle();
    const line = { note: "note-1", size: 5, listed: true };
    const decisionLens = { role: "main", voted: "main", agreeing: 3 };
    expect(saved()).toEqual([
      { kind: "line", ...line, sentence: draft, place: 1, lens: { role: null, voted: "key_fact", agreeing: 2 }, wanted: true },
      { kind: "line", ...line, sentence: decision, place: 0, lens: decisionLens, wanted: false },
      { kind: "line", ...line, sentence: decision, place: 0, lens: decisionLens, wanted: null },
    ]);
  });

  it("rates everything drawn with the summary thumbs and holds the thumb until the next roles pass", async () => {
    const { editor } = await openLens();
    altClick(editor, draft);
    act(() => button("This line matters").click());

    act(() => button("These are the right lines").click());
    expect(button("These are the right lines").getAttribute("aria-pressed")).toBe("true");
    await settle();
    const entries = saved();
    expect(entries[entries.length - 1]).toEqual({
      kind: "generation",
      note: "note-1",
      size: 5,
      listed: true,
      marked: [
        { sentence: decision, place: 0, role: "main" },
        { sentence: draft, place: 1, role: "picked" },
      ],
      wanted: true,
    });

    act(() => {
      editor.commands.insertContentAt(posOf(editor, "Ravi") - 3, "Then ");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "lens_roles")).toHaveLength(2);
    expect(button("These are the right lines").getAttribute("aria-pressed")).toBe("false");
  });

  it("puts the mark back and says why when a rating can't be saved", async () => {
    const { editor, host } = await openLens();
    mocks.feedback.mockImplementation(async (command: string) => {
      if (command === "lens_feedback_record") throw "Couldn't save your rating: disk full";
      return {};
    });

    altClick(editor, decision);
    act(() => button("Don't mark this line").click());
    expect(host.querySelector(".lens-role-main-solid")).toBeNull();
    await settle();

    expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe(decision);
    expect(popoverFirstLine()).toBe("Main point · all three passes picked it");
    expect(button("Don't mark this line").getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe(
      "Couldn't save your rating: disk full",
    );
  });

  it("draws a line the writer wants on a note without role results at once, until they withdraw it or edit that line", async () => {
    const { editor, host } = await openLens(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(button("These are the right lines")).toBeNull();

    altClick(editor, draft);
    expect(popoverFirstLine()).toBe("The lens didn't mark this line.");
    act(() => button("This line matters").click());
    expect(roleMarks(host)).toEqual([[draft, "lens-mark lens-role-picked-solid"]]);
    expect(popoverFirstLine()).toBe("Your pick · you marked this line");
    expect(container.querySelector(".agent-lens-summary")?.textContent).toContain("1 line you marked");
    expect(button("These are the right lines")).toBeNull();

    act(() => button("This line matters").click());
    expect(roleMarks(host)).toEqual([]);
    expect(popoverFirstLine()).toBe("The lens didn't mark this line.");

    act(() => button("This line matters").click());
    await editElsewhere(editor);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKING_RECOMPUTE_MS);
    });
    expect(roleMarks(host)).toEqual([[draft, "lens-mark lens-role-picked-solid"]]);

    await act(async () => {
      editor.commands.insertContentAt(posOf(editor, "migration") - 3, "whole ");
    });
    expect(roleMarks(host)).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKING_RECOMPUTE_MS);
    });
    expect(roleMarks(host)).toEqual([]);
    expect(mocks.invoke).not.toHaveBeenCalled();

    const line = { kind: "line", note: "note-1", sentence: draft, place: 1, size: 5, listed: true, lens: null };
    expect(saved()).toEqual([
      { ...line, wanted: true },
      { ...line, wanted: null },
      { ...line, wanted: true },
    ]);
  });

  it("draws a roles pass that arrives before the note is loaded into the lens", async () => {
    vi.useFakeTimers();
    const { editor, host } = openNote(markdown, "another-note");
    lensAnswers();
    mocks.agent = makeAgent({ readingLens: true, lensLabels: false });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });
    // The editor now holds this note, with no edit to tell the lens.
    editor.storage.scratchDocument.noteId = "note-1";

    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });
    await settle();

    expect(roleCalls()).toHaveLength(1);
    expect(roleMarks(host)).toEqual([[decision, "lens-mark lens-role-main-solid"]]);
  });

  it("draws the writer's picks on a note too short for roles", async () => {
    vi.useFakeTimers();
    const { editor, host } = openNote(lines.slice(0, 3).map((line) => `- ${line}`).join("\n"));
    lensAnswers();
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    });

    altClick(editor, room);
    act(() => button("This line matters").click());

    expect(roleCalls()).toHaveLength(0);
    expect(roleMarks(host)).toEqual([[room, "lens-mark lens-role-picked-solid"]]);
  });

  it("rates lines between an edit and the next roles pass, drawing at once and keeping what the lens made of each line", async () => {
    const { editor, host } = await openLens();
    await editElsewhere(editor);

    altClick(editor, decision);
    act(() => button("Don't mark this line").click());
    expect(roleMarks(host)).toEqual([]);
    expect(popoverFirstLine()).toBe("You turned off the lens's mark here.");

    // Opened again while it is off, the line still says the lens marked it.
    altClick(editor, decision);
    expect(popoverFirstLine()).toBe("You turned off the lens's mark here.");
    act(() => button("Don't mark this line").click());
    expect(roleMarks(host)).toEqual([[decision, "lens-mark lens-role-main-solid"]]);
    expect(popoverFirstLine()).toBe("Main point · all three passes picked it");

    altClick(editor, room);
    expect(popoverFirstLine()).toBe("The lens didn't mark this line.");
    act(() => button("This line matters").click());
    expect(roleMarks(host)).toEqual([
      [decision, "lens-mark lens-role-main-solid"],
      [room, "lens-mark lens-role-picked-solid"],
    ]);

    await settle();
    expect(roleCalls()).toHaveLength(1);
    const line = { kind: "line", note: "note-1", size: 5, listed: true };
    const mainLens = { role: "main", voted: "main", agreeing: 3 };
    expect(saved()).toEqual([
      { ...line, sentence: decision, place: 0, lens: mainLens, wanted: false },
      { ...line, sentence: decision, place: 0, lens: mainLens, wanted: null },
      { ...line, sentence: room, place: 2, lens: null, wanted: true },
    ]);
  });

  it("records what the lens makes of a line as of the rating when a roles pass lands while its popover is open", async () => {
    const { editor } = await openLens();
    await editElsewhere(editor);
    altClick(editor, draft);
    expect(popoverFirstLine()).toBe("The lens didn't mark this line.");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    await settle();
    expect(roleCalls()).toHaveLength(2);
    act(() => button("This line matters").click());

    await settle();
    expect(saved()).toEqual([
      {
        kind: "line",
        note: "note-1",
        size: 5,
        listed: true,
        sentence: draft,
        place: 1,
        lens: { role: null, voted: "key_fact", agreeing: 2 },
        wanted: true,
      },
    ]);
  });

  it("puts the lens's mark back when a rating made between an edit and the next roles pass can't be saved", async () => {
    const { editor, host } = await openLens();
    await editElsewhere(editor);
    mocks.feedback.mockImplementation(async (command: string) => {
      if (command === "lens_feedback_record") throw "Couldn't save your rating: disk full";
      return {};
    });

    altClick(editor, decision);
    act(() => button("Don't mark this line").click());
    expect(roleMarks(host)).toEqual([]);
    await settle();

    expect(roleMarks(host)).toEqual([[decision, "lens-mark lens-role-main-solid"]]);
    expect(popoverFirstLine()).toBe("Main point · all three passes picked it");
    expect(button("Don't mark this line").getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe(
      "Couldn't save your rating: disk full",
    );
    expect(roleCalls()).toHaveLength(1);
  });

  it("redraws the marks and an open popover when the writer's saved verdicts finish loading", async () => {
    let release!: (verdicts: Record<string, boolean>) => void;
    mocks.feedback.mockImplementation((command: string) =>
      command === "lens_feedback_verdicts"
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve(),
    );
    const { editor, host } = await openLens();
    expect(roleMarks(host)).toEqual([[decision, "lens-mark lens-role-main-solid"]]);

    altClick(editor, decision);
    expect(button("Don't mark this line").getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      release({ [decision]: false, [room]: true });
    });

    expect(roleMarks(host)).toEqual([[room, "lens-mark lens-role-picked-solid"]]);
    expect(button("Don't mark this line").getAttribute("aria-pressed")).toBe("true");
    expect(popoverFirstLine()).toBe("You turned off the lens's mark here.");
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe("1 line you marked");
  });

  it("leaves a mark the writer turned off out of the margin, the counts, clicks and the note's rating, and carries it through edits", async () => {
    vi.useFakeTimers();
    const scrollEl = document.body.appendChild(document.createElement("div"));
    scrollEl.setAttribute("data-editor-scroll", "");
    scrollEl.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600);
    const { editor, host } = openNote(markdown);
    scrollEl.appendChild(host);
    editor.view.dom.getBoundingClientRect = () => new DOMRect(180, 0, 600, 800);
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => {
      const idx = editor.state.doc.textBetween(0, pos, "\n").split("\n").length - 1;
      return { top: 40 + idx * 32, bottom: 60 + idx * 32, left: 180, right: 180 };
    });
    lensAnswers();
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={{ current: scrollEl }} />);
    });
    const gutter = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(32);
      });
      return [...scrollEl.querySelectorAll(".lens-gutter-label")].map((el) => el.textContent);
    };
    expect(await gutter()).toEqual(["main point"]);

    altClick(editor, decision);
    act(() => button("Don't mark this line").click());

    expect(await gutter()).toEqual([]);
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe("no lines marked");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    altClick(editor, decision, false);
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    act(() => button("These are not the right lines").click());
    await settle();
    const entries = saved();
    expect(entries[entries.length - 1]).toEqual({
      kind: "generation",
      note: "note-1",
      size: 5,
      listed: true,
      marked: [],
      wanted: false,
    });

    // A line added above moves it; withdrawing the verdict draws it where its line now is.
    await act(async () => {
      editor.commands.insertContentAt(0, {
        type: "paragraph",
        content: [{ type: "text", text: "Notes from the planning call on Monday." }],
      });
    });
    altClick(editor, decision);
    act(() => button("Don't mark this line").click());
    expect(roleMarks(host)).toEqual([[decision, "lens-mark lens-role-main-solid"]]);
    expect(await gutter()).toEqual(["main point"]);
    expect(roleCalls()).toHaveLength(1);

    scrollEl.remove();
  });

  it("labels every line under a selection in one family, keeps the lens's other marks, saves each for training, and takes it back", async () => {
    const { editor, host } = await openLens();
    // Let the sentence labeller answer, so each saved label carries what it said of the line.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    editor.view.hasFocus = () => true;
    editor.view.coordsAtPos = () => ({ left: 100, right: 100, top: 200, bottom: 216 });
    const textOf = (selector: string) => [...host.querySelectorAll(selector)].map((el) => el.textContent).join("");

    await act(async () => {
      editor.commands.setTextSelection({ from: posOf(editor, decision), to: posOf(editor, draft) });
      await vi.advanceTimersByTimeAsync(250);
    });
    const bar = container.querySelector('[role="toolbar"]')!;
    expect(bar.getAttribute("aria-label")).toBe("Rate or label these 2 lines");

    const chip = (title: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".lens-picker .lens-chip")].find((el) => el.textContent === title)!;
    const labelAs = () => [...bar.querySelectorAll("button")].find((el) => el.getAttribute("aria-expanded") !== null)!;
    act(() => labelAs().click());
    act(() => chip("Padding").click());
    await settle();

    // Padding is what the lines do; the decision is still the note's main point.
    expect(textOf(".lens-padding-solid")).toBe(decision + draft);
    expect(textOf(".lens-role-main-solid")).toBe(decision);
    expect(bar.querySelector('[role="status"]')?.textContent).toBe("Saved for training");
    const line = { kind: "label", note: "note-1", size: 5, listed: true, meaning: "support", family: "meaning", label: "padding" };
    expect(saved()).toEqual([
      { ...line, sentence: decision, place: 0, lens: { role: "main", voted: "main", agreeing: 3 } },
      { ...line, sentence: draft, place: 1, lens: { role: null, voted: "key_fact", agreeing: 2 } },
    ]);

    // A role label replaces the lens's role on the line.
    act(() => labelAs().click());
    act(() => chip("Key fact").click());
    await settle();
    expect(textOf(".lens-role-main-solid")).toBe("");
    expect(textOf(".lens-role-key_fact-solid")).toBe(decision + draft);
    expect(textOf(".lens-padding-solid")).toBe(decision + draft);

    // Pressing a shared label again takes back that family only, and the lens's main point draws again.
    act(() => labelAs().click());
    expect(chip("Padding").getAttribute("aria-pressed")).toBe("true");
    expect(chip("Key fact").getAttribute("aria-pressed")).toBe("true");
    act(() => chip("Key fact").click());
    await settle();
    expect(textOf(".lens-role-main-solid")).toBe(decision);
    expect(textOf(".lens-padding-solid")).toBe(decision + draft);
    expect(saved().slice(4)).toEqual([
      expect.objectContaining({ sentence: decision, family: "role", label: null }),
      expect.objectContaining({ sentence: draft, family: "role", label: null }),
    ]);
  });
});

it("draws main and risk with ChatGPT alone, preserves headings, and requires plan consent", async () => {
  const sentences = [
    "The service keeps two copies of every record.",
    "Failover can lose writes before the second copy arrives.",
    "Each client receives an acknowledgement after the first copy.",
    "Operators can inspect the replication lag on the dashboard.",
    "The team will evaluate synchronous writes next week.",
  ];
  const { editor, host } = openNote(`# Current durability\n\n${sentences.join("\n\n")}`);
  mocks.agent = makeAgent({
    lensLabels: true,
    engineRoomStatus: { status: "signed_out" },
    status: { status: "ready", account: { planNoticeSeen: false } },
  });
  mocks.invoke.mockImplementation(async (command: string, args: { sentences: string[] }) => {
    if (command !== "lens_roles") throw new Error(`Unexpected call: ${command}`);
    return args.sentences.map((_, i) => ({
      role: i === 0 ? "main" : null, agreeing: i === 0 ? 3 : 0,
      dropped: false, riskAgreeing: i === 1 ? 2 : 0,
    }));
  });
  await act(async () => {
    root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
  });
  expect(mocks.invoke).not.toHaveBeenCalled();
  mocks.agent = { ...mocks.agent, status: { status: "ready", account: { planNoticeSeen: true } } };
  await act(async () => {
    root.render(<NoteReadingLens editor={editor} noteId="note-1" />);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.invoke).toHaveBeenCalledWith("lens_roles", {
    sentences, headings: [{ before: 0, level: 1, text: "Current durability" }], notes: false,
  });
  expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe(sentences[0]);
  expect(host.querySelector(".lens-risk-dotted")?.textContent).toBe(sentences[1]);
  expect(container.querySelector(".agent-lens-summary")?.textContent).toContain("main point found · 1 risk");

  // Clicking the risk mark offers risk thumbs that dismiss and restore the risk without saving a role verdict.
  let riskFrom = -1;
  editor.state.doc.descendants((node, pos) => {
    if (riskFrom < 0 && node.isText && node.text?.includes(sentences[1])) riskFrom = pos + 3;
  });
  act(() => {
    editor.view.someProp("handleClick", (fn) =>
      Boolean(fn(editor.view, riskFrom, new MouseEvent("mouseup", { button: 0, clientX: 40, clientY: 40 }))),
    );
  });
  const notRisk = () => container.querySelector<HTMLButtonElement>('button[aria-label="Not a risk"]')!;
  expect(notRisk().getAttribute("aria-pressed")).toBe("false");
  await act(async () => {
    notRisk().click();
  });
  expect(host.querySelector(".lens-risk-dotted")).toBeNull();
  expect(container.querySelector(".agent-lens-summary")?.textContent).not.toContain("risk");
  expect(container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(
    "You turned off the risk mark here.",
  );
  expect(notRisk().getAttribute("aria-pressed")).toBe("true");
  expect(mocks.feedback.mock.calls.filter(([cmd]) => cmd === "lens_feedback_record").map(([, arg]) => arg)).toEqual([
    {
      entry: expect.objectContaining({
        kind: "label",
        sentence: sentences[1],
        family: "risk",
        label: "not_risk",
        lens: { role: null, voted: null, agreeing: 0, risk_agreeing: 2 },
      }),
    },
  ]);

  // Pressing Not a risk again withdraws the dismissal and restores the lens's risk mark.
  await act(async () => {
    notRisk().click();
  });
  expect(host.querySelector(".lens-risk-dotted")?.textContent).toBe(sentences[1]);
  expect(container.querySelector(".agent-lens-summary")?.textContent).toContain("main point found · 1 risk");

  // Address risk attaches the sentence without moving the writer's cursor and sends an interview prompt to the sidebar.
  const cursorBefore = editor.state.selection.from;
  const send = mocks.agent.send as ReturnType<typeof vi.fn>;
  const focusPanel = mocks.agent.focusPanel as ReturnType<typeof vi.fn>;
  send.mockClear();
  focusPanel.mockClear();
  const addressBtn = [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] .lens-card-action')].find(
    (btn) => btn.textContent === "Address risk",
  )!;
  act(() => addressBtn.click());
  expect(editor.state.selection.from).toBe(cursorBefore);
  expect(focusPanel).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toContain("Response mode: interview.");
  expect(send.mock.calls[0][0]).toContain(`Address this risk: "${sentences[1]}"`);
  expect(send.mock.calls[0][3]).toEqual({ openRequest: true });

  // Work through 1 risk in the summary bar sends all standing risks with their section headings.
  send.mockClear();
  const batchBtn = [...container.querySelectorAll<HTMLButtonElement>(".agent-lens-summary button")].find((btn) =>
    btn.textContent?.startsWith("Work through"),
  )!;
  expect(batchBtn.textContent).toBe("Work through 1 risk");
  act(() => batchBtn.click());
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toContain("Work through the open risk in this note:");
  expect(send.mock.calls[0][0]).toContain(`1. [Current durability] ${sentences[1]}`);
});

it("finds main ideas with the real agent provider while the panel stays closed", async () => {
  mocks.useRealAgent = true;
  mocks.getSettings.mockResolvedValue({
    theme: { mode: "system" }, agentReadingLens: true, agentLensLabels: true,
  });
  vi.mocked(agentService.getStatus).mockResolvedValueOnce({
    status: "ready", detail: null,
    account: { email: "reader@example.com", planUsage: true, planNoticeSeen: true },
  });
  const markdown = [
    "The service keeps two copies of every record.",
    "Failover can lose writes before the second copy arrives.",
    "Each client receives an acknowledgement after the first copy.",
    "Operators inspect the replication lag on their dashboard.",
    "The team will evaluate synchronous writes next week.",
  ].join("\n\n");
  const { editor, host } = openNote(markdown);
  mocks.invoke.mockImplementation(async (command: string, args: { sentences: string[] }) =>
    command === "lens_roles"
      ? args.sentences.map((_, i) => ({ role: i === 0 ? "main" : null, agreeing: i === 0 ? 3 : 0, dropped: false, riskAgreeing: i === 1 ? 3 : 0 }))
      : [],
  );
  await act(async () => {
    root.render(
      <AgentDocumentProvider value={{
        currentNote: { id: "note-1", title: "Note", content: markdown, path: "/tmp/note.md", modified: 0 },
        notesFolder: "/tmp/notes", selectNote: vi.fn(),
      }}>
        <AgentContextModule.AgentProvider editorRef={{ current: editor }} editor={editor}>
          <NoteReadingLens editor={editor} noteId="note-1" />
        </AgentContextModule.AgentProvider>
      </AgentDocumentProvider>,
    );
  });
  expect(host.querySelector(".lens-role-main-solid")?.textContent).toBe("The service keeps two copies of every record.");
  expect(host.querySelector(".lens-risk-solid")?.textContent).toBe("Failover can lose writes before the second copy arrives.");
});
