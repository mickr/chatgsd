// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import type * as AgentContextModule from "../../context/AgentContext";
import { clearMeaningCache } from "../../lib/agent/lens/meaning";
import { clearRolesCache } from "../../lib/agent/lens/roles";
import { AgentChanges, ScratchDocument } from "./AgentChanges";
import { LensGutter } from "./LensGutter";
import { NoteReadingLens } from "./NoteReadingLens";
import {
  createReadingLensPlugin,
  setReadingLensMarks,
  type PositionedMark,
} from "./ReadingLens";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  agent: {} as Record<string, unknown>,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../context/AgentContext", async (original) => {
  const actual = await original<typeof AgentContextModule>();
  return {
    ...actual,
    useAgent: () => mocks.agent,
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const editors: Editor[] = [];
let root: Root;
let uiHost: HTMLDivElement;
let scroll: HTMLDivElement;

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
    argumentMap: null,
    send: vi.fn().mockResolvedValue(true),
    conversation: { sessionId: "s1", items: [], runId: null, error: null },
    ...overrides,
  };
}

function createEditorInScroll(
  markdown: string,
  options: {
    proseLeft?: number;
    viewportHeight?: number;
    coordsForPos: (pos: number, scrollTop: number) => { top: number; bottom: number };
    withPlugin?: boolean;
  },
): { editor: Editor; scrollEl: HTMLDivElement } {
  scroll = document.body.appendChild(document.createElement("div"));
  scroll.setAttribute("data-editor-scroll", "");
  const viewportHeight = options.viewportHeight ?? 600;
  scroll.getBoundingClientRect = () => new DOMRect(0, 0, 900, viewportHeight);

  const host = scroll.appendChild(document.createElement("div"));
  const editor = new Editor({
    element: host,
    extensions: [ScratchDocument, AgentChanges, StarterKit, Markdown],
  });
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  Object.assign(editor.storage.scratchDocument, {
    noteId: "note-1",
    title: "Note",
    session: 1,
  });

  const proseLeft = options.proseLeft ?? 180;
  editor.view.dom.getBoundingClientRect = () => new DOMRect(proseLeft, 0, 600, 2000);
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => {
    const { top, bottom } = options.coordsForPos(pos, scroll.scrollTop);
    return { top, bottom, left: proseLeft, right: proseLeft };
  });

  if (options.withPlugin) {
    editor.registerPlugin(createReadingLensPlugin());
  }

  editors.push(editor);
  return { editor, scrollEl: scroll };
}

beforeEach(() => {
  clearMeaningCache();
  clearRolesCache();
  mocks.invoke.mockReset();
  mocks.agent = makeAgent();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  uiHost = document.body.appendChild(document.createElement("div"));
  root = createRoot(uiHost);
});

afterEach(() => {
  act(() => root.unmount());
  uiHost.remove();
  for (const editor of editors.splice(0)) {
    editor.destroy();
  }
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("LensGutter", () => {
  it("groups sentences starting on the same line into 'claim · fact' and puts a later line at its own top", () => {
    const text = "Pricing drove retention. Churn fell 3%. Retention held up. Keep the tier live.";
    const s2 = 1 + text.indexOf("Churn");
    const s3 = 1 + text.indexOf("Retention");
    const s4 = 1 + text.indexOf("Keep");
    const { editor, scrollEl } = createEditorInScroll(text, {
      withPlugin: true,
      coordsForPos: (pos) => {
        if (pos < s2) return { top: 100, bottom: 120 };
        if (pos < s3) return { top: 101.4, bottom: 121.4 };
        if (pos < s4) return { top: 102, bottom: 122 };
        return { top: 148, bottom: 168 };
      },
    });

    const marks: PositionedMark[] = [
      {
        from: 1,
        to: s2 - 1,
        mark: { kind: "meaning", block: 0, start: 0, end: s2 - 2, label: "claim", certainty: "dotted" },
      },
      {
        from: s2,
        to: s3 - 1,
        mark: { kind: "meaning", block: 0, start: s2 - 1, end: s3 - 2, label: "support", certainty: "solid" },
      },
      {
        from: s3,
        to: s4 - 1,
        mark: { kind: "meaning", block: 0, start: s3 - 1, end: s4 - 2, label: "claim", certainty: "solid" },
      },
      {
        from: s4,
        to: 1 + text.length,
        mark: {
          kind: "meaning",
          block: 0,
          start: s4 - 1,
          end: text.length,
          label: "recommendation",
          certainty: "solid",
        },
      },
    ];
    setReadingLensMarks(editor, marks);

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });

    const buttons = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    expect(buttons).toHaveLength(2);
    // Duplicate 'claim' on the same line is deduplicated and upgraded from dotted to solid.
    expect(buttons[0].textContent).toBe("claim · fact");
    expect(buttons[0].getAttribute("aria-label")).toBe("Line holds: claim, fact");
    expect(buttons[0].style.top).toBe("100px");

    expect(buttons[1].textContent).toBe("recommend");
    expect(buttons[1].getAttribute("aria-label")).toBe("Line holds: recommend");
    expect(buttons[1].style.top).toBe("148px");

    // Gutter lives outside .ProseMirror so copied text and document exports never include it.
    const gutter = scrollEl.querySelector(".lens-gutter")!;
    expect(editor.view.dom.contains(gutter)).toBe(false);
  });

  it("renders a 2-of-3 label with '?' and the lighter class, adds 'unbacked' for missing figures, and adds nothing for found figures", () => {
    const text = "Revenue may dip 4.4% soon. Churn hit 3.2% in May. Margin stayed 12% last year.";
    const pctMissing = 1 + text.indexOf("4.4%");
    const s2 = 1 + text.indexOf("Churn");
    const pctFound = 1 + text.indexOf("3.2%");
    const s3 = 1 + text.indexOf("Margin");
    const pctUnknown = 1 + text.indexOf("12%");

    const { editor, scrollEl } = createEditorInScroll(text, {
      withPlugin: true,
      coordsForPos: (pos) => {
        if (pos < s2) return { top: 100, bottom: 120 };
        if (pos < s3) return { top: 140, bottom: 160 };
        return { top: 180, bottom: 200 };
      },
    });

    setReadingLensMarks(editor, [
      {
        from: 1,
        to: s2 - 1,
        mark: { kind: "meaning", block: 0, start: 0, end: s2 - 2, label: "hedge", certainty: "dotted" },
      },
      {
        from: pctMissing,
        to: pctMissing + 4,
        mark: {
          kind: "backing",
          block: 0,
          start: pctMissing - 1,
          end: pctMissing + 3,
          specific: "4.4%",
          verdict: "missing",
          readId: null,
        },
      },
      {
        from: pctFound,
        to: pctFound + 4,
        mark: {
          kind: "backing",
          block: 0,
          start: pctFound - 1,
          end: pctFound + 3,
          specific: "3.2%",
          verdict: "found",
          readId: "r1",
        },
      },
      {
        from: pctUnknown,
        to: pctUnknown + 3,
        mark: {
          kind: "backing",
          block: 0,
          start: pctUnknown - 1,
          end: pctUnknown + 2,
          specific: "12%",
          verdict: "unknown",
          readId: null,
        },
      },
    ]);

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });

    const buttons = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    // Line 2 has only a found figure, so only lines 1 and 3 render labels.
    expect(buttons).toHaveLength(2);

    expect(buttons[0].textContent).toBe("hedge? · unbacked");
    expect(buttons[0].querySelector(".lens-gutter-word-dotted")?.textContent).toBe("hedge?");
    expect(buttons[0].querySelector(".lens-gutter-word-missing")?.textContent).toBe("unbacked");

    expect(buttons[1].textContent).toBe("unchecked");
    expect(buttons[1].querySelector(".lens-gutter-word-unknown")?.textContent).toBe("unchecked");
  });

  it("hides labels when the lens turns off, in source mode, and while the argument map is showing", async () => {
    vi.useFakeTimers();
    const text =
      "Monthly churn fell to 4.4% in May according to the export. The change clearly improved customer retention overall. The team should keep the new pricing tier live.";
    const { editor, scrollEl } = createEditorInScroll(text, {
      proseLeft: 8,
      coordsForPos: (pos) => ({ top: 100 + Math.floor(pos / 60) * 24, bottom: 120 + Math.floor(pos / 60) * 24 }),
    });

    mocks.invoke.mockResolvedValue([
      { label: "support", agreeing: 3 },
      { label: "claim", agreeing: 3 },
      { label: "recommendation", agreeing: 3 },
    ]);
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
      argumentMap: null,
    });

    const scrollRef = { current: scrollEl };

    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={scrollRef} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    expect(scrollEl.querySelectorAll(".lens-gutter-label").length).toBeGreaterThan(0);
    expect(scrollEl.dataset.lensGutter).toBe("left");

    // While the argument map ("How I got here") is showing, the lens gutter hides and releases room.
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
      argumentMap: { id: "offer-1", active: 0, playing: false },
    });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={scrollRef} />);
    });
    expect(scrollEl.querySelectorAll(".lens-gutter-label")).toHaveLength(0);
    expect(scrollEl.dataset.lensGutter).toBeUndefined();

    // Closing the argument map brings the lens gutter back.
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
      argumentMap: null,
    });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={scrollRef} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(scrollEl.querySelectorAll(".lens-gutter-label").length).toBeGreaterThan(0);

    // Turning the reading lens off removes the gutter labels.
    mocks.agent = makeAgent({ readingLens: false, lensLabels: true, argumentMap: null });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={scrollRef} />);
    });
    expect(scrollEl.querySelectorAll(".lens-gutter-label")).toHaveLength(0);
    expect(scrollEl.dataset.lensGutter).toBeUndefined();

    // Switching to source mode unmounts NoteReadingLens (as Editor.tsx does when sourceMode is true).
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true, argumentMap: null });
    await act(async () => {
      root.render(<NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={scrollRef} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(scrollEl.querySelectorAll(".lens-gutter-label").length).toBeGreaterThan(0);

    await act(async () => {
      root.render(null);
    });
    expect(scrollEl.querySelectorAll(".lens-gutter-label")).toHaveLength(0);
    expect(scrollEl.dataset.lensGutter).toBeUndefined();
  });

  it("opens the popover for that line's first mark when a gutter label is clicked", async () => {
    vi.useFakeTimers();
    const text =
      "Customer retention jumped clearly after launch. Churn fell to 4.4% in May. Keep the new pricing tier live.";
    const s3 = 1 + text.indexOf("Keep");
    const { editor, scrollEl } = createEditorInScroll(text, {
      coordsForPos: (pos) => (pos < s3 ? { top: 100, bottom: 120 } : { top: 140, bottom: 160 }),
    });

    mocks.invoke.mockResolvedValue([
      { label: "hedge", agreeing: 3 },
      { label: "support", agreeing: 3 },
      { label: "recommendation", agreeing: 3 },
    ]);
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: true,
      argumentMap: null,
    });

    await act(async () => {
      root.render(
        <NoteReadingLens
          editor={editor}
          noteId="note-1"
          scrollContainerRef={{ current: scrollEl }}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    // Three sentences earn one label: the hedge asks more of the writer than the recommendation.
    const buttons = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    expect(buttons.map((button) => button.textContent)).toEqual(["hedge"]);

    act(() => {
      buttons[0].click();
    });

    const dialog = uiHost.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Hedged or qualified statement · all three passes agreed");
  });

  it("labels a run of lines once and brackets it from its first line to its last", async () => {
    vi.useFakeTimers();
    const lines = Array.from({ length: 12 }, (_, i) => `Line number ${i} of the meeting notes.`);
    // Paragraph i's text starts at 1 + the lengths before it, each paragraph adding its two boundaries.
    const starts = lines.map((_, i) => 1 + lines.slice(0, i).reduce((sum, line) => sum + line.length + 2, 0));
    const lineAt = (pos: number) => starts.filter((start) => start <= pos).length - 1;
    const { editor, scrollEl } = createEditorInScroll(lines.join("\n\n"), {
      coordsForPos: (pos) => {
        const top = 100 + 30 * Math.max(0, lineAt(pos));
        return { top, bottom: top + 20 };
      },
    });
    mocks.invoke.mockResolvedValue(
      lines.map((_, i) => ({ label: i >= 1 && i <= 3 ? "commitment" : "support", agreeing: 3 })),
    );
    mocks.agent = makeAgent({ readingLens: true, lensLabels: true, argumentMap: null });

    await act(async () => {
      root.render(
        <NoteReadingLens editor={editor} noteId="note-1" scrollContainerRef={{ current: scrollEl }} />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    const labels = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    expect(labels.map((label) => label.textContent)).toEqual(["commitment"]);
    expect(labels[0].getAttribute("aria-label")).toBe("3 lines hold: commitment");
    const bracket = scrollEl.querySelector<HTMLElement>(".lens-gutter-run");
    expect(bracket?.style.top).toBe("130px");
    expect(bracket?.style.height).toBe("80px");
    // The bracket stands in for underlines on the run's lines.
    expect(scrollEl.querySelector(".lens-commitment-solid")).toBeNull();
    expect(scrollEl.querySelector(".lens-run")).not.toBeNull();
  });

  it("shows only backing tags on backing-only notes and opens Check it from the gutter", async () => {
    vi.useFakeTimers();
    const text = "Monthly churn fell to 4.4% in May according to the export.";
    const { editor, scrollEl } = createEditorInScroll(text, {
      coordsForPos: () => ({ top: 100, bottom: 120 }),
    });
    const send = vi.fn().mockResolvedValue(true);
    mocks.agent = makeAgent({
      readingLens: true,
      lensLabels: false,
      send,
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
      root.render(
        <NoteReadingLens
          editor={editor}
          noteId="note-1"
          scrollContainerRef={{ current: scrollEl }}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });

    const buttons = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe("unbacked");

    act(() => {
      buttons[0].click();
    });

    const dialog = uiHost.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Not in anything the agent read from your connected services");
    act(() => {
      dialog?.querySelector("button")?.click();
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Check this against a source: Monthly churn fell to 4.4% in May according to the export.",
      undefined,
      "coedit",
    );
  });

  it("omits lines outside the visible scroll range plus one screen either side, and updates on scroll", async () => {
    vi.useFakeTimers();
    const p1 = "First visible claim on line one.";
    const p2 = "Second buffered fact below the fold.";
    const p3 = "Third far offscreen recommendation.";
    const markdown = `${p1}\n\n${p2}\n\n${p3}`;

    const { editor, scrollEl } = createEditorInScroll(markdown, {
      withPlugin: true,
      viewportHeight: 400,
      coordsForPos: (pos, scrollTop) => {
        const textBefore = editor.state.doc.textBetween(0, pos, "\n");
        const paragraphIndex = textBefore.split("\n").length - 1;
        const docTop = [100, 650, 1200][paragraphIndex] ?? 1200;
        return { top: docTop - scrollTop, bottom: docTop + 20 - scrollTop };
      },
    });

    const paraPositions: { from: number; to: number }[] = [];
    editor.state.doc.forEach((node, offset) => {
      paraPositions.push({ from: offset + 1, to: offset + 1 + node.content.size });
    });

    setReadingLensMarks(editor, [
      {
        from: paraPositions[0].from,
        to: paraPositions[0].to,
        mark: { kind: "meaning", block: 0, start: 0, end: p1.length, label: "claim", certainty: "solid" },
      },
      {
        from: paraPositions[1].from,
        to: paraPositions[1].to,
        mark: { kind: "meaning", block: 1, start: 0, end: p2.length, label: "support", certainty: "solid" },
      },
      {
        from: paraPositions[2].from,
        to: paraPositions[2].to,
        mark: {
          kind: "meaning",
          block: 2,
          start: 0,
          end: p3.length,
          label: "recommendation",
          certainty: "solid",
        },
      },
    ]);

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });

    // At scrollTop 0 with height 400, range is [-400, 800]: lines at 100 and 650 render; 1200 does not.
    const initialLabels = [...scrollEl.querySelectorAll(".lens-gutter-label")].map((el) => el.textContent);
    expect(initialLabels).toEqual(["claim", "fact"]);

    // Scroll down to 1000: range is [600, 1800]: line at 100 drops out and 1200 renders.
    scrollEl.scrollTop = 1000;
    await act(async () => {
      scrollEl.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(32);
    });

    const scrolledLabels = [...scrollEl.querySelectorAll(".lens-gutter-label")].map((el) => el.textContent);
    expect(scrolledLabels).toEqual(["fact", "recommend"]);
  });

  it("requests a gutter only when the left margin is too narrow, and never after unmount", async () => {
    let fontsLoaded!: () => void;
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        ready: new Promise<void>((resolve) => {
          fontsLoaded = resolve;
        }),
      },
    });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const text = "Revenue jumped clearly.";
    const { editor, scrollEl } = createEditorInScroll(text, {
      withPlugin: true,
      proseLeft: 200,
      coordsForPos: () => ({ top: 100, bottom: 120 }),
    });
    setReadingLensMarks(editor, [
      {
        from: 1,
        to: 1 + text.length,
        mark: { kind: "meaning", block: 0, start: 0, end: text.length, label: "claim", certainty: "solid" },
      },
    ]);

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });
    expect(scrollEl.dataset.lensGutter).toBeUndefined();

    // Narrow the margin via editor width style mutation: gutter is requested.
    editor.view.dom.getBoundingClientRect = () => new DOMRect(8, 0, 600, 2000);
    await act(async () => {
      document.documentElement.style.setProperty("--editor-max-width", "100%");
      await Promise.resolve();
      for (const callback of frames.splice(0)) callback(0);
    });
    expect(scrollEl.dataset.lensGutter).toBe("left");

    // Unmount clears the gutter; late fonts.ready resolution must not restore it.
    act(() => {
      root.render(null);
    });
    expect(scrollEl.dataset.lensGutter).toBeUndefined();

    fontsLoaded();
    await Promise.resolve();
    await Promise.resolve();
    for (const callback of frames.splice(0)) callback(0);
    expect(scrollEl.dataset.lensGutter).toBeUndefined();

    document.documentElement.style.removeProperty("--editor-max-width");
    Reflect.deleteProperty(document, "fonts");
  });

  it("uses binary search on long notes so offscreen marks are not all measured", () => {
    const paragraphs = Array.from({ length: 100 }, (_, i) => `Paragraph ${i + 1} makes a clear point.`);
    const markdown = paragraphs.join("\n\n");
    const { editor, scrollEl } = createEditorInScroll(markdown, {
      withPlugin: true,
      viewportHeight: 200,
      coordsForPos: (pos, scrollTop) => {
        const idx = editor.state.doc.textBetween(0, pos, "\n").split("\n").length - 1;
        const docTop = idx * 40;
        return { top: docTop - scrollTop, bottom: docTop + 20 - scrollTop };
      },
    });

    const marks: PositionedMark[] = [];
    let blockIndex = 0;
    editor.state.doc.forEach((node, offset) => {
      marks.push({
        from: offset + 1,
        to: offset + 1 + node.content.size,
        mark: {
          kind: "meaning",
          block: blockIndex++,
          start: 0,
          end: node.content.size,
          label: "claim",
          certainty: "solid",
        },
      });
    });
    setReadingLensMarks(editor, marks);

    const coordsSpy = vi.mocked(editor.view.coordsAtPos);
    coordsSpy.mockClear();

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });

    // At scrollTop 0 with height 200, range is [-200, 400] -> indices 0..10 (11 lines).
    const buttons = [...scrollEl.querySelectorAll(".lens-gutter-label")];
    expect(buttons).toHaveLength(11);
    expect(coordsSpy.mock.calls.length).toBeLessThan(marks.length);
  });

  it("places role words before sentence-level words with '?' on dotted roles", () => {
    const text =
      "Pricing drove the retention lift clearly. Churn fell 4.4% after launch. Retention stayed high all quarter.";
    const s2 = 1 + text.indexOf("Churn");
    const pctPos = 1 + text.indexOf("4.4%");
    const s3 = 1 + text.indexOf("Retention");
    const { editor, scrollEl } = createEditorInScroll(text, {
      withPlugin: true,
      coordsForPos: (pos) => {
        if (pos < s2) return { top: 100, bottom: 120 };
        if (pos < s3) return { top: 140, bottom: 160 };
        return { top: 180, bottom: 200 };
      },
    });

    setReadingLensMarks(editor, [
      {
        from: 1,
        to: s2 - 1,
        mark: { kind: "meaning", block: 0, start: 0, end: s2 - 2, label: "claim", certainty: "solid" },
      },
      {
        from: 1,
        to: s2 - 1,
        mark: { kind: "role", block: 0, start: 0, end: s2 - 2, role: "main", certainty: "solid" },
      },
      {
        from: s2,
        to: s3 - 1,
        mark: { kind: "meaning", block: 0, start: s2 - 1, end: s3 - 2, label: "support", certainty: "solid" },
      },
      {
        from: s2,
        to: s3 - 1,
        mark: { kind: "role", block: 0, start: s2 - 1, end: s3 - 2, role: "cornerstone", certainty: "dotted" },
      },
      {
        from: pctPos,
        to: pctPos + 4,
        mark: {
          kind: "backing",
          block: 0,
          start: pctPos - 1,
          end: pctPos + 3,
          specific: "4.4%",
          verdict: "missing",
          readId: null,
        },
      },
      {
        from: s3,
        to: 1 + text.length,
        mark: { kind: "role", block: 0, start: s3 - 1, end: text.length, role: "key_fact", certainty: "solid" },
      },
    ]);

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });

    const buttons = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    expect(buttons).toHaveLength(3);
    expect(buttons[0].textContent).toBe("main point · claim");
    expect(buttons[0].querySelector(".lens-gutter-word-role.lens-gutter-word-role-main")?.textContent).toBe(
      "main point",
    );
    expect(buttons[1].textContent).toBe("cornerstone? · fact · unbacked");
    expect(
      buttons[1].querySelector(".lens-gutter-word-role-cornerstone.lens-gutter-word-dotted")?.textContent,
    ).toBe("cornerstone?");
    expect(buttons[2].textContent).toBe("key fact");
    expect(buttons[2].querySelector(".lens-gutter-word-role-key_fact")?.textContent).toBe("key fact");
  });

  it("labels a line the writer marked as theirs", () => {
    const text = "Book the room for the offsite. Ana will draft the plan.";
    const s2 = 1 + text.indexOf("Ana");
    const { editor, scrollEl } = createEditorInScroll(text, {
      withPlugin: true,
      coordsForPos: (pos) => (pos < s2 ? { top: 100, bottom: 120 } : { top: 140, bottom: 160 }),
    });
    setReadingLensMarks(editor, [
      {
        from: 1,
        to: s2 - 1,
        mark: { kind: "role", block: 0, start: 0, end: s2 - 2, role: "picked", certainty: "solid" },
      },
    ]);

    act(() => {
      root.render(<LensGutter editor={editor} onMarkClick={vi.fn()} />);
    });

    const buttons = [...scrollEl.querySelectorAll<HTMLButtonElement>(".lens-gutter-label")];
    expect(buttons.map((button) => button.textContent)).toEqual(["yours"]);
    expect(buttons[0].querySelector(".lens-gutter-word-role-picked")).not.toBeNull();
  });
});
