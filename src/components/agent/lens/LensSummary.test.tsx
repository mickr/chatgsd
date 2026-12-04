// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentDocumentProvider } from "../../../context/AgentDocumentContext";
import { describeMark, NoteLensPopover } from "../../editor/NoteLensPopover";
import { LensSummary, type LensCounts } from "./LensSummary";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));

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
  getLensModelStatus: vi.fn().mockResolvedValue({
    installed: false,
    version: "1",
    source: "none",
    archiveBytes: 61_477_375,
  }),
  listModels: vi.fn().mockResolvedValue([]),
  listConversations: vi.fn().mockResolvedValue([]),
  getNoteMemory: vi.fn().mockResolvedValue(null),
  onAgentEvent: vi.fn().mockResolvedValue(() => {}),
  onToolRequest: vi.fn().mockResolvedValue(() => {}),
  onEngineRoomSessionChanged: vi.fn().mockResolvedValue(() => {}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  mocks.getSettings.mockReset().mockResolvedValue({ theme: { mode: "system" } });
  mocks.updateSettings.mockReset().mockResolvedValue(undefined);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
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
      "Label what each sentence is doing. Sends this note's text to DeepSeek through Engine Room.",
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

  it("renders nothing for a short note with no backing marks", () => {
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

  it("persists agentLensLabels when turning on labelling from the summary strip", async () => {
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

  it("leads the summary with role counts and shows the too_long notice once", () => {
    act(() => {
      root.render(
        <LensSummary
          counts={{
            missing: 1,
            unknown: 0,
            found: 0,
            roles: { main: 1, cornerstone: 2, key_fact: 3 },
            meaning: { claim: 4 },
            sentences: 12,
          }}
          meaning="ready"
          roleEligibility="ok"
          labelsAllowed
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toBe(
      "main point found · 2 cornerstones · 3 key facts · 1 figure not in what was read · 4 claims",
    );

    act(() => {
      root.render(
        <LensSummary
          counts={{
            missing: 0,
            unknown: 0,
            found: 0,
            roles: { main: 2, cornerstone: 1, key_fact: 1 },
            meaning: {},
            sentences: 12,
          }}
          meaning="ready"
          roleEligibility="ok"
          labelsAllowed
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toBe("2 main points · 1 cornerstone · 1 key fact");

    act(() => {
      root.render(
        <LensSummary
          counts={{ missing: 0, unknown: 0, found: 0, roles: {}, meaning: { claim: 2 }, sentences: 160 }}
          meaning="ready"
          roleEligibility="too_long"
          labelsAllowed
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("2 claims");
    expect(container.textContent).toContain(
      "Too long to find the main point (over 150 sentences).",
    );
  });

  it("surfaces a roles error in the same summary error slot without dropping sentence counts", () => {
    act(() => {
      root.render(
        <LensSummary
          counts={{ missing: 0, unknown: 0, found: 0, roles: {}, meaning: { claim: 3 }, sentences: 8 }}
          meaning="ready"
          rolesError="Engine Room is busy (429)."
          labelsAllowed
          engineRoomReady
          onEnableLabels={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("3 claims");
    expect(container.querySelector(".agent-lens-summary-error")?.textContent).toBe(
      "Engine Room is busy (429).",
    );
  });
});

describe("NoteLensPopover role wording", () => {
  it("describes all three whole-note roles with agreement suffixes and stacks meaning on a second line", () => {
    expect(
      describeMark({ kind: "role", block: 0, start: 0, end: 10, role: "main", certainty: "solid" }),
    ).toBe("The note's main point · all three passes picked it");
    expect(
      describeMark({ kind: "role", block: 0, start: 0, end: 10, role: "cornerstone", certainty: "dotted" }),
    ).toBe("A cornerstone: the main point stands on this · two of three passes picked it");
    expect(
      describeMark({ kind: "role", block: 0, start: 0, end: 10, role: "key_fact", certainty: "solid" }),
    ).toBe("A key fact for the argument · all three passes picked it");

    act(() => {
      root.render(
        <NoteLensPopover
          mark={{ kind: "role", block: 0, start: 0, end: 20, role: "main", certainty: "solid" }}
          secondaryMark={{ kind: "meaning", block: 0, start: 0, end: 20, label: "claim", certainty: "dotted" }}
          sentenceText="Pricing drove the retention lift."
          x={20}
          y={20}
          canCheck={false}
          onCheck={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    const lines = [...container.querySelectorAll('[role="dialog"] p')].map((p) => p.textContent);
    expect(lines).toEqual([
      "The note's main point · all three passes picked it",
      "Claim or judgement · the passes did not all agree",
    ]);
  });

  it("words model-settled solid and dotted labels without claiming passes ran", () => {
    const dottedModel = describeMark({
      kind: "meaning",
      block: 0,
      start: 0,
      end: 10,
      label: "assumption",
      certainty: "dotted",
      settledBy: "model",
    });
    expect(dottedModel).toBe("Unstated or unargued assumption · settled by the local model");
    expect(dottedModel).not.toContain("passes");

    const solidModel = describeMark({
      kind: "meaning",
      block: 0,
      start: 0,
      end: 10,
      label: "claim",
      certainty: "solid",
      settledBy: "model",
    });
    expect(solidModel).toBe("Claim or judgement · local model");
    expect(solidModel).not.toContain("passes");

    expect(
      describeMark({
        kind: "meaning",
        block: 0,
        start: 0,
        end: 10,
        label: "claim",
        certainty: "dotted",
        settledBy: "vote",
      }),
    ).toBe("Claim or judgement · the passes did not all agree");
  });
});
