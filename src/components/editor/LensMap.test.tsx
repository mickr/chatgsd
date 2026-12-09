// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { LensMap } from "./LensMap";
import { createReadingLensPlugin, setReadingLensMarks, type PositionedMark } from "./ReadingLens";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => undefined }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLDivElement;
let editor: Editor;
let scroller: HTMLDivElement;
const sentence = "Rollback is untested under load.";

beforeEach(() => {
  localStorage.clear();
  onOpen.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  const area = document.body.appendChild(document.createElement("div"));
  scroller = area.appendChild(document.createElement("div"));
  scroller.setAttribute("data-editor-scroll", "");
  editor = new Editor({
    element: scroller,
    extensions: [StarterKit],
    content: `<p>We ship in March.</p><h2>Risks</h2><p>${sentence}</p>`,
  });
  editor.registerPlugin(createReadingLensPlugin());
  editor.view.coordsAtPos = (pos: number) => ({ left: 0, right: 0, top: pos * 20, bottom: pos * 20 + 18 });
  Object.defineProperties(scroller, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 2000, configurable: true },
  });
  scroller.scrollTo = vi.fn() as typeof scroller.scrollTo;
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  editor.destroy();
  document.body.innerHTML = "";
});

function drawRisk() {
  let from = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === sentence) from = pos + 1;
  });
  const risk: PositionedMark = {
    from,
    to: from + sentence.length,
    mark: { kind: "risk", block: 1, start: 0, end: sentence.length, certainty: "solid" },
  };
  act(() => setReadingLensMarks(editor, [risk]));
  return risk;
}

const onOpen = vi.fn();
const render = () => act(() => root.render(<LensMap editor={editor} onOpen={onOpen} />));
const finding = () => document.querySelector<HTMLButtonElement>(".lens-map-finding");
const toggle = () => document.querySelector<HTMLButtonElement>(".lens-map-toggle")!;
const tick = () => document.querySelector<HTMLButtonElement>(".lens-map-tick")!;

describe("LensMap", () => {
  it("shows nothing until the lens draws a finding", () => {
    render();
    expect(document.querySelector(".lens-map")).toBeNull();
    drawRisk();
    expect(document.querySelector(".lens-map-heading")?.textContent).toBe("Risks");
    expect(finding()?.textContent).toBe(`${sentence}Risk`);
  });

  it("offers a batch Work through risks button in the outline when risks are present", () => {
    const onWorkThroughRisks = vi.fn();
    act(() => root.render(<LensMap editor={editor} onOpen={onOpen} onWorkThroughRisks={onWorkThroughRisks} />));
    drawRisk();
    const batch = document.querySelector<HTMLButtonElement>(".lens-map-action")!;
    expect(batch.textContent).toBe("Work through 1 risk");
    act(() => batch.click());
    expect(onWorkThroughRisks).toHaveBeenCalledOnce();
  });

  it("scrolls the note to a finding without moving the writer's cursor, and flashes the line", () => {
    render();
    const risk = drawRisk();
    const cursor = editor.state.selection.from;

    act(() => finding()!.click());

    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: risk.from * 20 - 60, behavior: "smooth" });
    expect(editor.state.selection.from).toBe(cursor);
    expect(scroller.querySelector(".lens-map-flash")).not.toBeNull();
  });

  describe("opening the card", () => {
    function scrollPane(to: number) {
      act(() => {
        scroller.scrollTop = to;
        scroller.dispatchEvent(new Event("scroll"));
      });
    }

    beforeEach(() => {
      Object.defineProperty(scroller, "scrollTop", { value: 0, writable: true, configurable: true });
    });

    it("opens the card only when the scroll reaches the line, and only the latest choice's", () => {
      render();
      const risk = drawRisk();
      const target = risk.from * 20 - 60;

      act(() => finding()!.click());
      act(() => finding()!.click());
      scrollPane(target / 2);
      expect(onOpen).not.toHaveBeenCalled();
      scrollPane(target);
      expect(onOpen).toHaveBeenCalledOnce();
      expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ from: risk.from, kinds: ["risk"] }));
    });

    it("opens nothing for a jump that never moves, however long it waits", async () => {
      vi.useFakeTimers();
      render();
      drawRisk();

      act(() => finding()!.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      scrollPane(10);
      expect(onOpen).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("opens nothing when the writer takes the scroll over, or it stops short, even if it later passes the line", () => {
      render();
      const risk = drawRisk();
      const target = risk.from * 20 - 60;

      act(() => finding()!.click());
      scrollPane(target / 2);
      act(() => scroller.dispatchEvent(new Event("wheel")));
      scrollPane(target);
      expect(onOpen).not.toHaveBeenCalled();

      act(() => finding()!.click());
      scrollPane(target / 3);
      act(() => scroller.dispatchEvent(new Event("scrollend")));
      scrollPane(target);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it("opens at once when the line is already where the jump puts it, clamped to the end of the note", () => {
      Object.defineProperty(scroller, "scrollHeight", { value: 500, configurable: true });
      scroller.scrollTop = 300;
      render();
      drawRisk();
      editor.view.coordsAtPos = () => ({ left: 0, right: 0, top: 760, bottom: 778 });

      act(() => finding()!.click());
      expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 300, behavior: "smooth" });
      expect(onOpen).toHaveBeenCalledOnce();
    });
  });

  it("lights a row's tick on hover and a tick's row, and names the line beside a tick when the outline is hidden", () => {
    render();
    drawRisk();

    act(() => finding()!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(tick().hasAttribute("data-linked")).toBe(true);
    expect(document.querySelector(".lens-map-tip")).toBeNull();

    act(() => finding()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
    act(() => tick().dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(finding()!.hasAttribute("data-linked")).toBe(true);
    expect(document.querySelector(".lens-map-tip")).toBeNull();

    act(() => toggle().click());
    act(() => tick().dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(document.querySelector(".lens-map-tip")?.textContent).toBe(`Risk${sentence}`);
  });

  it("lands on the finding at interface zoom in a pane already scrolled", () => {
    render();
    drawRisk();
    document.documentElement.style.setProperty("zoom", "1.5");
    Object.defineProperty(scroller, "scrollTop", { value: 400, configurable: true });
    const cssTop = 900;
    editor.view.coordsAtPos = () => ({ left: 0, right: 0, top: (cssTop - 400) * 1.5, bottom: (cssTop - 400) * 1.5 + 27 });

    act(() => finding()!.click());

    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: cssTop - 60, behavior: "smooth" });
    const flash = scroller.querySelector<HTMLElement>(".lens-map-flash")!;
    expect(flash.style.top).toBe(`${cssTop}px`);
    expect(flash.style.height).toBe("18px");
    document.documentElement.style.removeProperty("zoom");
  });

  it("collapses to the rail, keeps the rail's ticks clickable, and remembers the choice", () => {
    render();
    const risk = drawRisk();
    act(() => toggle().click());

    expect(finding()).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("chatgsd.lensMap.collapsed")).toBe("true");
    act(() => tick().click());
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: risk.from * 20 - 60, behavior: "smooth" });

    act(() => root.unmount());
    root = createRoot(host);
    render();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });
});
