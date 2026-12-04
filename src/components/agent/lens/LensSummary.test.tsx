// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgentContextModule from "../../../context/AgentContext";
import { AgentDocumentProvider } from "../../../context/AgentDocumentContext";
import { clearMeaningCache } from "../../../lib/agent/lens/meaning";
import { TooltipProvider } from "../../ui";
import { AgentMessage } from "../AgentMessage";
import { AgentPanel } from "../AgentPanel";
import { LensContext, type LensSettings } from "./LensContext";
import { LensSummary } from "./LensSummary";
import type { LensCounts } from "./useReadingLens";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  agent: {} as Record<string, unknown>,
  useRealAgent: false,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../../services/notes", () => ({
  getSettings: mocks.getSettings,
  updateSettings: mocks.updateSettings,
}));
vi.mock("../../../services/agent", async (original) => ({
  ...(await original<typeof import("../../../services/agent")>()),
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
vi.mock("../../../context/AgentContext", async (original) => {
  const actual = await original<typeof AgentContextModule>();
  return {
    ...actual,
    useAgent: () => (mocks.useRealAgent ? actual.useAgent() : mocks.agent),
  };
});
vi.mock("../../../context/SkillsContext", () => ({
  useSkills: () => ({ skills: [] }),
}));
vi.mock("../../../context/McpContext", () => ({
  useMcp: () => ({ servers: [], error: null, refresh: vi.fn() }),
}));
vi.mock("@pierre/words/react", () => ({
  Markdown: ({ children, className }: { children?: string; className?: string }): ReactNode => {
    const paragraphs = String(children ?? "")
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    return (
      <div className={className}>
        {paragraphs.map((paragraph, i) => (
          <p key={i}>{paragraph}</p>
        ))}
      </div>
    );
  },
}));
vi.mock("@pierre/words/highlights", () => ({
  createHighlightsPlugin: () => ({}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class StubHighlight extends Set<AbstractRange> {
  priority = 0;
  type: HighlightType = "highlight";
  constructor(...ranges: AbstractRange[]) {
    super(ranges);
  }
}

let root: Root;
let container: HTMLDivElement;
const originalCSS = globalThis.CSS;
const originalHighlight = globalThis.Highlight;
const originalCaretRange = (document as { caretRangeFromPoint?: unknown }).caretRangeFromPoint;

beforeEach(() => {
  clearMeaningCache();
  mocks.useRealAgent = false;
  mocks.invoke.mockReset();
  mocks.getSettings.mockReset().mockResolvedValue({ theme: { mode: "system" } });
  mocks.updateSettings.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(globalThis, "CSS", {
    value: { highlights: new Map() },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Highlight", {
    value: StubHighlight,
    configurable: true,
    writable: true,
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  Object.defineProperty(globalThis, "CSS", {
    value: originalCSS,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "Highlight", {
    value: originalHighlight,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(document, "caretRangeFromPoint", {
    value: originalCaretRange,
    configurable: true,
    writable: true,
  });
});

describe("LensSummary states", () => {
  it("shows only non-zero counts in plain words", () => {
    const counts: LensCounts = {
      missing: 3,
      unknown: 0,
      found: 0,
      meaning: { concluded: 5, recommendation: 2, claim: 0 },
      sentences: 10,
    };
    act(() => {
      root.render(
        <LensSummary
          counts={counts}
          meaning="ready"
          labelsAllowed
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toBe(
      "3 figures not in what was read · 5 conclusions · 2 recommendations",
    );
  });

  it("prompts to turn on labelling when Engine Room is ready and labelling is off", () => {
    const onEnable = vi.fn();
    act(() => {
      root.render(
        <LensSummary
          counts={{ missing: 1, unknown: 0, found: 0, meaning: {}, sentences: 4 }}
          meaning="off"
          labelsAllowed={false}
          engineRoomReady
          onEnableLabels={onEnable}
        />,
      );
    });
    expect(container.textContent).toContain("1 figure not in what was read");
    expect(container.textContent).toContain(
      "Label what each sentence is doing. Sends this reply to DeepSeek through Engine Room.",
    );
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Turn on");
    act(() => button.click());
    expect(onEnable).toHaveBeenCalledOnce();
  });

  it("explains when Engine Room is signed out instead of offering Turn on", () => {
    act(() => {
      root.render(
        <LensSummary
          counts={{ missing: 0, unknown: 0, found: 0, meaning: {}, sentences: 5 }}
          meaning="off"
          labelsAllowed={false}
          engineRoomReady={false}
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("Sign in to Engine Room to label sentences.");
    expect(container.querySelector("button")).toBeNull();
  });

  it("shows a gateway error once alongside existing counts", () => {
    act(() => {
      root.render(
        <LensSummary
          counts={{ missing: 2, unknown: 0, found: 0, meaning: { claim: 1 }, sentences: 6 }}
          meaning={{ error: "Engine Room is busy. Try again in a moment (429)." }}
          labelsAllowed
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("2 figures not in what was read · 1 claim");
    expect(container.textContent).toContain("Engine Room is busy. Try again in a moment (429).");
  });

  it("renders nothing for a short reply with no backing marks", () => {
    act(() => {
      root.render(
        <LensSummary
          counts={{ missing: 0, unknown: 0, found: 0, meaning: {}, sentences: 1 }}
          meaning="off"
          labelsAllowed={false}
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.innerHTML).toBe("");
  });
});

describe("AgentMessage reading lens popover and Check it action", () => {
  it("opens a popover for clicked marks and sends Check it as the writer's message", async () => {
    const replyText =
      "Monthly churn fell to 4.4% in May according to the export. The change clearly improved customer retention overall. The team should keep the new pricing tier live.";
    const sendSuggestion = vi.fn();
    mocks.invoke.mockResolvedValue([
      { label: "reported", agreeing: 3 },
      { label: "concluded", agreeing: 3 },
      { label: "recommendation", agreeing: 2 },
    ]);
    const items = [
      {
        id: "r1",
        type: "tool",
        name: "mcp_call",
        input: { tool: "billing" },
        ok: true,
        output: "May churn was 4.8% across Starter.",
      },
      { id: "t1", type: "tool", name: "research", input: {}, ok: true, output: "report" },
      { id: "m1", type: "text", text: replyText },
    ] as ReturnType<LensSettings["items"]>;
    const lens: LensSettings = {
      labelsAllowed: true,
      engineRoomReady: true,
      enableLabels: vi.fn(),
      items: () => items,
      send: sendSuggestion,
    };

    await act(async () => {
      root.render(
        <LensContext.Provider value={lens}>
          <AgentMessage
            item={{ id: "m1", type: "text", text: replyText }}
            streaming={false}
            active={false}
            pendingQuestionId={null}
            onAnswer={vi.fn()}
            onDismissOffer={vi.fn()}
          />
        </LensContext.Provider>,
      );
      await Promise.resolve();
    });

    // Summary shows only solid meaning marks (recommendation was dotted with 2/3, so not counted).
    expect(container.querySelector(".agent-lens-summary")?.textContent).toBe(
      "1 figure not in what was read · 1 conclusion · 1 reported fact",
    );

    const p = container.querySelector("p")!;
    const textNode = p.firstChild as Text;

    // Click inside "4.4%" -> missing backing mark takes precedence over reported sentence mark.
    const missingAt = textNode.data.indexOf("4.4%") + 1;
    Object.defineProperty(document, "caretRangeFromPoint", {
      value: () => {
        const range = document.createRange();
        range.setStart(textNode, missingAt);
        range.setEnd(textNode, missingAt);
        return range;
      },
      configurable: true,
      writable: true,
    });
    act(() => {
      p.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 40, clientY: 40 }));
    });

    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Not in anything the agent read from your connected services");
    const checkIt = dialog.querySelector("button")!;
    expect(checkIt.textContent).toBe("Check it");
    act(() => checkIt.click());
    expect(sendSuggestion).toHaveBeenCalledExactlyOnceWith(
      "Check this against a source: Monthly churn fell to 4.4% in May according to the export.",
    );
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // Click inside the second sentence -> concluded solid meaning mark.
    const concludedAt = textNode.data.indexOf("clearly improved");
    Object.defineProperty(document, "caretRangeFromPoint", {
      value: () => {
        const range = document.createRange();
        range.setStart(textNode, concludedAt);
        range.setEnd(textNode, concludedAt);
        return range;
      },
      configurable: true,
      writable: true,
    });
    act(() => {
      p.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 60, clientY: 60 }));
    });
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe(
      "The report's own conclusion · all three passes agreed",
    );
  });
});

describe("AgentMessage with the reading lens off", () => {
  it("renders the reply as plain markdown and never asks for labels", async () => {
    await act(async () => {
      root.render(
        <AgentMessage
          item={{
            id: "m1",
            type: "text",
            text: "Churn fell to 4.4% in May. The change clearly improved retention. Keep the new tier live for now.",
          }}
          streaming={false}
          active={false}
          pendingQuestionId={null}
          onAnswer={vi.fn()}
          onDismissOffer={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    expect(container.querySelector(".agent-panel-markdown")).not.toBeNull();
    expect(container.querySelector(".agent-panel-lensed")).toBeNull();
    expect(container.querySelector(".agent-lens-summary")).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect((globalThis.CSS.highlights as unknown as Map<string, unknown>).size).toBe(0);
  });
});

describe("Reading lens toggle persistence", () => {
  it("loads and persists agentReadingLens from the AgentPanel header toggle", async () => {
    mocks.useRealAgent = true;
    mocks.getSettings.mockResolvedValue({
      theme: { mode: "system" },
      agentReadingLens: false,
      agentLensLabels: false,
    });
    const { AgentProvider } = await import("../../../context/AgentContext");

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
              <AgentPanel visible />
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

  it("persists agentLensLabels when turning on labelling from a reply summary", async () => {
    mocks.useRealAgent = true;
    mocks.getSettings.mockResolvedValue({
      theme: { mode: "system" },
      agentReadingLens: true,
      agentLensLabels: false,
    });
    const { AgentProvider, useAgent } = await import("../../../context/AgentContext");
    let captured!: ReturnType<typeof useAgent>;
    function Probe() {
      captured = useAgent();
      return (
        <LensSummary
          counts={{ missing: 0, unknown: 0, found: 0, meaning: {}, sentences: 4 }}
          meaning="off"
          labelsAllowed={captured.lensLabels}
          engineRoomReady={captured.engineRoomStatus?.status === "ready"}
          onEnableLabels={() => captured.setLensLabels(true)}
        />
      );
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

    const turnOn = container.querySelector<HTMLButtonElement>("button")!;
    expect(turnOn.textContent).toBe("Turn on");

    await act(async () => {
      turnOn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(captured.lensLabels).toBe(true);
    expect(mocks.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ agentLensLabels: true }),
    );
  });
});
