// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { undo } from "@tiptap/pm/history";
import { AgentChanges, ScratchDocument } from "./AgentChanges";
import { Checklist, FADE_DELAY_MS, FADE_DURATION_MS } from "./Checklist";
import { mergeExternalContent } from "../../lib/agent/merge";

let editor: Editor;

beforeEach(() => {
  vi.useFakeTimers();
  const host = document.createElement("main");
  document.body.replaceChildren(host);
  editor = new Editor({
    element: host,
    extensions: [
      ScratchDocument,
      AgentChanges,
      StarterKit,
      TaskList,
      TaskItem.configure({ nested: true }),
      Markdown,
      Checklist,
    ],
  });
});

afterEach(() => {
  editor.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Loads a note the way Editor.tsx does when switching notes. */
function open(markdown: string) {
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
}

function item(index: number) {
  return editor.view.dom.querySelectorAll<HTMLLIElement>('ul[data-type="taskList"] li')[index];
}

function check(index: number) {
  item(index).querySelector("label")!.click();
}

function bar(index = 0) {
  return editor.view.dom.querySelectorAll<HTMLElement>(".checklist-footer")[index];
}

function button(name: string, list = 0) {
  return [...bar(list).querySelectorAll("button")].find((button) => button.textContent === name)!;
}

function hidden(index: number) {
  return item(index).classList.contains("task-item-hidden");
}

const twoTasks = "- [ ] Pack\n- [ ] Call";

describe("checklists", () => {
  it("checks through the label without focusing, then fades and hides the row at its deadlines", () => {
    open(twoTasks);
    expect(bar().textContent).toBe("0 of 2 completed");
    expect(bar().querySelector("button")).toBeNull();
    const label = item(0).querySelector("label")!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    expect(label.dispatchEvent(down)).toBe(false);
    label.click();
    expect(item(0).querySelector("input")!.checked).toBe(true);
    expect(item(0).classList.contains("task-item-grace")).toBe(true);
    expect(bar().firstChild!.textContent).toBe("1 of 2 completed");
    vi.advanceTimersByTime(FADE_DELAY_MS - 1);
    expect(item(0).classList.contains("task-item-grace")).toBe(true);
    expect(editor.view.hasFocus()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(item(0).classList.contains("task-item-fading")).toBe(true);
    vi.advanceTimersByTime(FADE_DURATION_MS - 1);
    expect(hidden(0)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(hidden(0)).toBe(true);
    expect(hidden(1)).toBe(false);
  });

  it("cancels a pending fade on uncheck and gives a rechecked item a full grace period", () => {
    open(twoTasks);
    check(1);
    vi.advanceTimersByTime(4000);
    check(1);
    expect(item(1).className).toBe("");
    expect(bar().textContent).toBe("0 of 2 completed");
    check(1);
    vi.advanceTimersByTime(1001);
    expect(item(1).classList.contains("task-item-grace")).toBe(true);
    vi.advanceTimersByTime(FADE_DELAY_MS + FADE_DURATION_MS);
    expect(hidden(1)).toBe(true);
  });

  it("holds a checked item while the caret is in it and releases it when the caret leaves", () => {
    open(`Intro\n\n${twoTasks}`);
    const pos = editor.view.posAtDOM(item(0).querySelector("p")!, 1);
    editor.view.dom.focus();
    editor.commands.setTextSelection(pos);
    check(0);
    vi.advanceTimersByTime(FADE_DELAY_MS * 2);
    expect(item(0).classList.contains("task-item-grace")).toBe(true);
    editor.commands.setTextSelection(1);
    vi.advanceTimersByTime(0);
    expect(item(0).classList.contains("task-item-fading")).toBe(true);
    editor.commands.setTextSelection(pos);
    vi.advanceTimersByTime(1000);
    expect(item(0).classList.contains("task-item-grace")).toBe(true);
    editor.commands.setTextSelection(1);
    vi.advanceTimersByTime(FADE_DURATION_MS);
    expect(hidden(0)).toBe(true);
  });

  it("releases a held item when the editor blurs", () => {
    open(twoTasks);
    const pos = editor.view.posAtDOM(item(0).querySelector("p")!, 1);
    editor.view.dom.focus();
    editor.commands.setTextSelection(pos);
    editor.view.dom.blur();
    check(0);
    vi.advanceTimersByTime(FADE_DELAY_MS + FADE_DURATION_MS);
    expect(hidden(0)).toBe(true);
  });

  it("opens completed items hidden behind an All completed block that Show all reveals without editing", () => {
    open("- [x] Ship\n- [x] Close");
    expect([hidden(0), hidden(1)]).toEqual([true, true]);
    expect(bar().previousElementSibling?.tagName).toBe("UL");
    expect(bar().classList.contains("checklist-complete")).toBe(true);
    expect(bar().querySelector(".checklist-complete-title")?.textContent).toBe("All completed");
    expect(bar().querySelector(".checklist-complete-count")?.textContent).toBe("2 of 2");
    const loaded = editor.state.doc;
    const markdown = editor.getMarkdown();
    button("Show all").click();
    expect(editor.state.doc).toBe(loaded);
    expect(editor.getMarkdown()).toBe(markdown);
    expect(bar().classList.contains("checklist-complete")).toBe(false);
    expect([hidden(0), hidden(1)]).toEqual([false, false]);
    button("Show all").click();
    expect([hidden(0), hidden(1)]).toEqual([true, true]);
  });

  it("filters each list independently and returns to active when the last check is cleared", () => {
    open("- [x] Pack\n- [ ] Call\n\nTomorrow\n\n- [ ] Wash\n- [x] Dry");
    expect([hidden(0), hidden(1), hidden(2), hidden(3)]).toEqual([true, false, false, true]);
    button("Show all").click();
    expect(button("Show all").getAttribute("aria-pressed")).toBe("true");
    expect([hidden(0), hidden(1), hidden(2), hidden(3)]).toEqual([false, false, false, true]);
    button("Completed").click();
    expect(button("Show all").getAttribute("aria-pressed")).toBe("false");
    expect([hidden(0), hidden(1)]).toEqual([false, true]);
    button("Completed", 1).click();
    check(3);
    expect(bar(1).textContent).toBe("0 of 2 completed");
    expect([hidden(2), hidden(3)]).toEqual([false, false]);
    expect(bar().firstChild!.textContent).toBe("1 of 2 completed");
  });

  it("counts nested tasks once under their outer list", () => {
    open("- [ ] Parent\n  - [x] Child\n  - [ ] Sibling\n- [x] Other");
    expect(editor.view.dom.querySelectorAll(".checklist-footer")).toHaveLength(1);
    expect(bar().firstChild!.textContent).toBe("2 of 4 completed");
    button("Completed").click();
    expect([hidden(0), hidden(1), hidden(2), hidden(3)]).toEqual([true, false, true, false]);
  });

  it("records consecutive checkbox toggles as separate undo steps", () => {
    open(twoTasks);
    check(0);
    check(1);
    expect(undo(editor.state, editor.view.dispatch)).toBe(true);
    expect(item(0).querySelector("input")!.checked).toBe(true);
    expect(item(1).querySelector("input")!.checked).toBe(false);
    expect(undo(editor.state, editor.view.dispatch)).toBe(true);
    expect(item(0).querySelector("input")!.checked).toBe(false);
  });

  it("gives items checked by an external Markdown merge a grace period", () => {
    open(twoTasks);
    mergeExternalContent(editor, twoTasks, "- [ ] Pack\n- [x] Call");
    expect(item(1).querySelector("input")!.checked).toBe(true);
    expect(item(1).classList.contains("task-item-grace")).toBe(true);
  });

  it("keeps a list's filter and each item's deadline across edits above and inside the list", () => {
    open("Intro\n\n- [x] Archived\n\nToday\n\n- [ ] Pack\n- [ ] Call");
    button("Show all").click();
    check(1);
    vi.advanceTimersByTime(2000);
    check(2);
    editor.view.dispatch(editor.state.tr.insertText("New ", 1));
    const pos = editor.view.posAtDOM(item(1).querySelector("p")!, 0);
    editor.view.dispatch(editor.state.tr.insertText("Also ", pos));
    vi.advanceTimersByTime(3000);
    expect(button("Show all").getAttribute("aria-pressed")).toBe("true");
    expect(item(1).classList.contains("task-item-fading")).toBe(true);
    expect(item(2).classList.contains("task-item-grace")).toBe(true);
    vi.advanceTimersByTime(2000 + FADE_DURATION_MS);
    expect([hidden(1), hidden(2)]).toEqual([true, true]);
    expect(bar(1).classList.contains("checklist-complete")).toBe(true);
  });

  it("cancels pending fade work when the editor is destroyed", () => {
    open(twoTasks);
    check(1);
    const dispatch = vi.spyOn(editor.view, "dispatch");
    editor.destroy();
    vi.advanceTimersByTime(FADE_DELAY_MS + FADE_DURATION_MS);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
