// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentDocument, type AgentDocument } from "../../context/AgentDocumentContext";

const mocks = vi.hoisted(() => ({
  readFileDirect: vi.fn(),
  getNotesFolder: vi.fn(),
  emitTo: vi.fn(),
  listen: vi.fn(),
  mainShow: vi.fn(),
  mainSetFocus: vi.fn(),
  windowGetByLabel: vi.fn(),
  agentToggle: vi.fn(),
  agentFocusPanel: vi.fn(),
  agentFocusNote: vi.fn(),
  agentState: { open: false },
  capturedDocument: null as AgentDocument | null,
}));

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: (...args: unknown[]) => mocks.emitTo(...args),
  listen: (...args: unknown[]) => mocks.listen(...args),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: vi.fn() }),
  Window: {
    getByLabel: (...args: unknown[]) => mocks.windowGetByLabel(...args),
  },
}));

vi.mock("../../services/files", () => ({
  readFileDirect: (...args: unknown[]) => mocks.readFileDirect(...args),
  saveFileDirect: vi.fn(),
  importFileToFolder: vi.fn(),
}));

vi.mock("../../services/notes", () => ({
  getNotesFolder: (...args: unknown[]) => mocks.getNotesFolder(...args),
}));

vi.mock("../../services/projects", () => ({
  openFile: vi.fn(),
}));

vi.mock("../../context/SkillsContext", () => ({
  SkillsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("../../context/McpContext", () => ({
  McpProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("../../context/AgentContext", () => ({
  AgentProvider: ({ children }: { children: ReactNode }) => {
    mocks.capturedDocument = useAgentDocument();
    return <>{children}</>;
  },
  useAgent: () => ({
    open: mocks.agentState.open,
    toggle: mocks.agentToggle,
    focusPanel: mocks.agentFocusPanel,
    focusNote: mocks.agentFocusNote,
  }),
}));

vi.mock("../editor/Editor", () => ({
  Editor: ({
    previewMode,
    agentPanelOpen,
    onToggleAgentPanel,
  }: {
    previewMode?: { noteId: string; title: string };
    agentPanelOpen?: boolean;
    onToggleAgentPanel?: () => void;
  }) => (
    <div data-testid="editor" data-note-id={previewMode?.noteId ?? ""}>
      {onToggleAgentPanel && (
        <button
          type="button"
          aria-label="Toggle agent panel"
          aria-pressed={agentPanelOpen}
          onClick={onToggleAgentPanel}
        >
          AI Icon
        </button>
      )}
    </div>
  ),
}));


vi.mock("../agent/AgentPanel", () => ({
  AgentPanel: ({ visible, onChooseWorkspace }: { visible: boolean; onChooseWorkspace?: () => void }) => (
    <aside data-testid="agent-panel" data-visible={String(visible)}>
      {onChooseWorkspace && <button onClick={onChooseWorkspace}>Choose folder</button>}
    </aside>
  ),
}));

import { PreviewApp } from "./PreviewApp";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("PreviewApp", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.agentState.open = false;
    mocks.capturedDocument = null;
    mocks.listen.mockResolvedValue(() => {});
    mocks.getNotesFolder.mockResolvedValue("/Users/mickr/Notes");
    mocks.readFileDirect.mockResolvedValue({
      path: "/Users/mickr/Desktop/standalone.md",
      content: "# Standalone\n\nBody text.",
      title: "Standalone",
      modified: 1700000000,
    });
    mocks.windowGetByLabel.mockResolvedValue({
      show: mocks.mainShow,
      setFocus: mocks.mainSetFocus,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("renders the AI toolbar icon and agent sidebar in a standalone single-file window", async () => {
    await act(async () => {
      root.render(<PreviewApp filePath="/Users/mickr/Desktop/standalone.md" projectId={null} />);
    });
    await flush();

    const toggleButton = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle agent panel"]');
    const panel = container.querySelector<HTMLElement>('[data-testid="agent-panel"]');
    const editor = container.querySelector<HTMLElement>('[data-testid="editor"]');

    expect(toggleButton).not.toBeNull();
    expect(toggleButton?.getAttribute("aria-pressed")).toBe("false");
    expect(panel?.getAttribute("data-visible")).toBe("false");
    expect(editor?.getAttribute("data-note-id")).toBe("/Users/mickr/Desktop/standalone.md");

    act(() => toggleButton?.click());
    expect(mocks.agentToggle).toHaveBeenCalledTimes(1);
  });

  it("shows the agent sidebar when the panel is open in a standalone window", async () => {
    mocks.agentState.open = true;
    await act(async () => {
      root.render(<PreviewApp filePath="/Users/mickr/Desktop/standalone.md" projectId={null} />);
    });
    await flush();

    const toggleButton = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle agent panel"]');
    const panel = container.querySelector<HTMLElement>('[data-testid="agent-panel"]');

    expect(panel?.getAttribute("data-visible")).toBe("true");
    expect(toggleButton?.getAttribute("aria-pressed")).toBe("true");
  });

  it("reveals and focuses the main window when opening a regular note from a standalone window's agent panel", async () => {
    await act(async () => {
      root.render(<PreviewApp filePath="/Users/mickr/Desktop/standalone.md" projectId={null} />);
    });
    await flush();

    expect(mocks.capturedDocument).not.toBeNull();
    await mocks.capturedDocument?.selectNote("daily-notes");

    expect(mocks.emitTo).toHaveBeenCalledWith("main", "select-note", "daily-notes");
    expect(mocks.mainShow).toHaveBeenCalledTimes(1);
    expect(mocks.mainSetFocus).toHaveBeenCalledTimes(1);
  });

  it("keeps projectId as the document ID when opened from a linked project", async () => {
    await act(async () => {
      root.render(
        <PreviewApp
          filePath="/Users/mickr/code/proj/README.md"
          projectId="project:Proj/proj/README"
        />,
      );
    });
    await flush();

    const editor = container.querySelector<HTMLElement>('[data-testid="editor"]');
    expect(editor?.getAttribute("data-note-id")).toBe("project:Proj/proj/README");
    expect(mocks.capturedDocument?.standalone).toBe(false);
  });

  it("lets a standalone window join the first workspace without importing the file", async () => {
    mocks.getNotesFolder.mockResolvedValueOnce(null);
    await act(async () => root.render(<PreviewApp filePath="/drafts/report.md" />));
    expect(mocks.capturedDocument?.standalone).toBe(true);
    expect(mocks.capturedDocument?.notesFolder).toBeNull();
    const choose = () => container.querySelector<HTMLButtonElement>("aside button");
    await act(async () => choose()!.click());
    expect(mocks.mainShow).toHaveBeenCalledOnce();
    expect(mocks.mainSetFocus).toHaveBeenCalledOnce();
    const changed = mocks.listen.mock.calls.find(([event]) => event === "agent:workspace-changed")![1];
    mocks.getNotesFolder.mockResolvedValueOnce("/new-workspace");
    await act(async () => { await changed(); });
    expect(mocks.capturedDocument?.notesFolder).toBe("/new-workspace");
    expect(mocks.capturedDocument?.currentNote?.id).toBe("/drafts/report.md");
    expect(choose()).toBeNull();
    expect(mocks.readFileDirect).toHaveBeenCalledOnce();
  });

  it("does not restore an older workspace over a newer folder choice", async () => {
    let finish!: (folder: string) => void;
    mocks.getNotesFolder.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<PreviewApp filePath="/drafts/report.md" projectId="project:Docs/drafts/report" />));
    const changed = mocks.listen.mock.calls.find(([event]) => event === "agent:workspace-changed")![1];
    mocks.getNotesFolder.mockResolvedValueOnce("/new");
    await act(async () => { await changed(); });
    await act(async () => finish("/old"));
    expect(mocks.capturedDocument?.notesFolder).toBe("/new");
    expect(mocks.capturedDocument?.currentNote?.id).toBe("project:Docs/drafts/report");
  });

  it("leaves Command-Shift-R to Research and reloads only on Command-R", async () => {
    await act(async () => root.render(<PreviewApp filePath="/drafts/report.md" />));
    const reload = (shiftKey: boolean) => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "r", code: "KeyR", metaKey: true, shiftKey, cancelable: true,
    }));
    await act(async () => { expect(reload(true)).toBe(true); });
    expect(mocks.readFileDirect).toHaveBeenCalledOnce();
    await act(async () => { expect(reload(false)).toBe(false); });
    expect(mocks.readFileDirect).toHaveBeenCalledTimes(2);
  });
});
