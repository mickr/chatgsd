// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { protectSelectionDrag } from "./selectionDrag";

let dom: HTMLElement;
let selection: Selection;
let dispose: () => void;

beforeEach(() => {
  dom = document.body.appendChild(document.createElement("div"));
  dom.contentEditable = "true";
  dom.textContent = "A green flag went up.";
  selection = document.getSelection()!;
  dispose = protectSelectionDrag(dom);
});

afterEach(() => {
  dispose();
  selection.removeAllRanges();
  dom.remove();
});

function drag(anchor = 12, focus = 5) {
  dom.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
  dom.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
  selection.setBaseAndExtent(dom.firstChild!, anchor, dom.firstChild!, focus);
}

function allowsInput(options: InputEventInit = {}) {
  return dom.dispatchEvent(new InputEvent("beforeinput", {
    bubbles: true, cancelable: true, inputType: "insertText", data: "d", ...options,
  }));
}

it("protects the partial backward selection that would turn green flag into gred", () => {
  drag();
  expect(selection.toString()).toBe("en flag");
  expect(allowsInput()).toBe(false);
  selection.extend(dom.firstChild!, 2);
  expect(selection.toString()).toBe("green flag");
  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  expect(allowsInput()).toBe(true);
});

it.each(["pointercancel", "blur", "dragstart", "release outside", "unmount"])(
  "stops protecting a forward drag on %s", end => {
    drag(2, 12);
    expect(allowsInput()).toBe(false);
    if (end === "release outside") document.dispatchEvent(new MouseEvent("mousemove", { buttons: 0 }));
    else if (end === "unmount") dispose();
    else dom.dispatchEvent(new Event(end, { bubbles: true }));
    expect(allowsInput()).toBe(true);
  },
);

it("leaves caret typing, composition, paste and selections outside the note alone", () => {
  drag(5, 5);
  expect(allowsInput()).toBe(true);
  selection.extend(dom.firstChild!, 12);
  expect(allowsInput({ isComposing: true })).toBe(true);
  expect(allowsInput({ inputType: "insertFromPaste" })).toBe(true);
  selection.selectAllChildren(document.body);
  expect(allowsInput()).toBe(true);
});

it("allows typing over a selection without a drag", () => {
  selection.selectAllChildren(dom);
  dom.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
  expect(allowsInput()).toBe(true);
});
