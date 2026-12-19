// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChanges, attachedRange } from "../editor/AgentChanges";
import { AgentPanelFrame } from "./AgentPanelFrame";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLElement;
let pane: HTMLElement;
let editor: Editor;
let animatedWidth: number | undefined;
let resize: () => void;

function render(width: number) {
  act(() => root.render(<AgentPanelFrame editor={editor} width={width}>Chat</AgentPanelFrame>));
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  pane = document.body.appendChild(document.createElement("div"));
  pane.dataset.editorScroll = "";
  editor = new Editor({
    element: pane, extensions: [StarterKit, AgentChanges], content: "<p>Watch 102</p>",
  });
  editor.commands.setTextSelection({ from: 2, to: 6 });
  root = createRoot(host);
  render(0);
  const panel = host.querySelector("aside")!;
  animatedWidth = undefined;
  Object.defineProperty(panel, "offsetWidth", {
    get: () => animatedWidth ?? parseFloat(panel.style.width),
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() { resize = () => {}; }
  });
  pane.scrollTop = 20000;
  Object.defineProperties(pane, { scrollHeight: { value: 60000 }, clientHeight: { value: 600 } });
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 800, 600));
  // jsdom has no layout. Model different amounts of wrapping above each line
  // from the rendered width so a measurement after the commit is too late.
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation(pos => {
    const y = pos === 1 ? 0 : pos === 8 ? 20016 + panel.offsetWidth * 10 : 20400 + panel.offsetWidth * 12;
    const top = 80 + (y - pane.scrollTop) * (Number(document.documentElement.style.zoom) || 1);
    return { top, bottom: top + 18, left: 40, right: 40 };
  });
});

afterEach(() => {
  act(() => root.unmount());
  editor.destroy();
  host.remove();
  pane.remove();
  document.documentElement.style.zoom = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the selected line in place across instant open, divider drags and close at interface zoom", () => {
  document.documentElement.style.zoom = "1.25";
  const top = editor.view.coordsAtPos(2).top;
  for (const width of [360, 420, 460, 320, 0]) {
    render(width);
    expect(editor.view.coordsAtPos(2).top).toBe(top);
    expect(attachedRange(editor)).toEqual({ from: 2, to: 6 });
    expect(editor.view.hasFocus()).toBe(false);
  }
});

it("tracks intermediate animation frames and releases browser anchoring at completion", () => {
  pane.style.overflowAnchor = "auto";
  animatedWidth = 0;
  render(460);
  expect(pane.style.overflowAnchor).toBe("none");
  for (animatedWidth of [90, 230, 459, 460]) {
    resize();
    expect(editor.view.coordsAtPos(2).top).toBe(480);
  }
  expect(pane.style.overflowAnchor).toBe("auto");
});

it("keeps the reading line when the caret is offscreen", () => {
  editor.commands.setTextSelection(1);
  vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 8, inside: 0 });
  render(360);
  expect(editor.view.coordsAtPos(8).top).toBe(96);
  expect(editor.state.selection.head).toBe(1);
});

it.each(["scroll", "edit"])("yields to a writer's %s during a transition", action => {
  animatedWidth = 0;
  render(360);
  if (action === "scroll") pane.scrollTop += 100;
  else editor.commands.insertContent("new");
  const top = pane.scrollTop;
  animatedWidth = 250;
  resize();
  expect(pane.scrollTop).toBe(top);
  expect(pane.style.overflowAnchor).not.toBe("none");
});
