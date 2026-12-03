import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

/** How long a checked item stays in place before it fades out of the list. */
export const FADE_DELAY_MS = 5000;
export const FADE_DURATION_MS = 280;

type Mode = "active" | "all" | "completed";
type Fade = { phase: "grace"; until: number } | { phase: "fading"; until: number; height: number };
type Action = { toggle: Exclude<Mode, "active">; list: number } | { tick: Map<number, number> };

interface ChecklistState {
  /** Filter per task list, keyed by the list's position; absent means "active". */
  modes: Map<number, Mode>;
  /** Pending fades per checked item, keyed by the item's position. */
  fades: Map<number, Fade>;
  decorations: DecorationSet;
  nextDeadline: number;
  focused: boolean;
}

export const checklistKey = new PluginKey<ChecklistState>("checklist");
const taskLabel = 'ul[data-type="taskList"] > li > label';
const SVG_NS = "http://www.w3.org/2000/svg";

/** Presentation-only transactions never touch the document or undo history. */
function present(view: EditorView, action: Action) {
  view.dispatch(view.state.tr.setMeta(checklistKey, action).setMeta("addToHistory", false));
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function checkGlyph(): HTMLElement {
  const badge = document.createElement("span");
  badge.className = "checklist-complete-badge";
  badge.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("fill", "none");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M2.5 6.3 4.8 8.6 9.5 3.6");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  badge.append(svg);
  return badge;
}

function filterButton(
  filter: Exclude<Mode, "active">,
  mode: Mode,
  view: EditorView,
  getPos: () => number | undefined,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = filter === "all" ? "Show all" : "Completed";
  button.setAttribute("aria-pressed", String(mode === filter));
  button.addEventListener("click", () => {
    const end = getPos();
    if (end === undefined) return;
    const list = view.state.doc.resolve(end).nodeBefore;
    if (list?.type.name !== "taskList") return;
    present(view, { list: end - list.nodeSize, toggle: filter });
  });
  return button;
}

function footer(
  completed: number,
  total: number,
  allSettled: boolean,
  mode: Mode,
  view: EditorView,
  getPos: () => number | undefined,
) {
  const bar = document.createElement("div");
  bar.className = allSettled ? "checklist-footer checklist-complete" : "checklist-footer";
  bar.contentEditable = "false";
  bar.addEventListener("mousedown", (event) => event.preventDefault());

  if (allSettled) {
    const summary = document.createElement("div");
    summary.className = "checklist-complete-summary";
    const title = document.createElement("span");
    title.className = "checklist-complete-title";
    title.textContent = "All completed";
    const tally = document.createElement("span");
    tally.className = "checklist-complete-count";
    tally.textContent = `${completed} of ${total}`;
    summary.append(checkGlyph(), title, tally);
    bar.append(summary, filterButton("all", mode, view, getPos));
    return bar;
  }

  if (!completed) bar.dataset.empty = "true";
  const label = document.createElement("span");
  label.textContent = `${completed} of ${total} completed`;
  bar.append(label);
  if (!completed) return bar;

  for (const filter of ["all", "completed"] as const) {
    bar.append(filterButton(filter, mode, view, getPos));
  }
  return bar;
}

function advanceFade(fade: Fade, now: number, held: boolean, mode: Mode, height?: number): Fade | undefined {
  // A selection inside the item pauses it; one that arrives mid-fade restores it.
  if (held) return fade.phase === "fading" ? { phase: "grace", until: now } : fade;
  if (height === undefined) return fade;
  if (fade.phase === "grace" && mode === "active" && !prefersReducedMotion()) {
    return { phase: "fading", until: now + FADE_DURATION_MS, height };
  }
  return undefined;
}

function checklistState(state: EditorState, previous?: ChecklistState, tr?: Transaction): ChecklistState {
  const action: Action | undefined = tr?.getMeta(checklistKey);
  const focused = tr?.getMeta("focus") ? true : tr?.getMeta("blur") ? false : (previous?.focused ?? false);
  const focusChanged = focused !== (previous?.focused ?? false);
  const selectionChanged = Boolean(tr?.selectionSet || focusChanged);

  if (previous && !tr?.docChanged && !action && !(selectionChanged && previous.fades.size)) {
    return focusChanged ? { ...previous, focused } : previous;
  }

  const modes = new Map<number, Mode>();
  const fades = new Map<number, Fade>();
  const decorations: Decoration[] = [];
  let nextDeadline = Infinity;
  const backward = tr?.docChanged ? tr.mapping.invert() : null;
  function oldPosition(pos: number, node: ProseMirrorNode) {
    if (!backward) return pos;
    const start = backward.mapResult(pos, 1);
    if (!start.deleted) return start.pos;
    // setNodeMarkup replaces the opening token but preserves the item's content.
    const inside = backward.mapResult(pos + 1, 1);
    if (!inside.deleted && inside.pos === start.pos + 1) return start.pos;
    // An external Markdown merge can replace the whole item just to change its checkmark.
    const old = tr!.before.nodeAt(start.pos);
    if (node.type.name === "taskItem" && old?.type === node.type && old.attrs.checked !== node.attrs.checked
      && backward.map(pos + node.nodeSize, -1) === start.pos + old.nodeSize && old.content.eq(node.content))
      return start.pos;
    return undefined;
  }

  state.doc.descendants((list, listPos) => {
    if (list.type.name !== "taskList") return !list.isTextblock;
    const oldList = oldPosition(listPos, list);
    let mode = oldList === undefined ? "active" : previous?.modes.get(oldList) ?? "active";
    if (action && "toggle" in action && action.list === listPos) mode = mode === action.toggle ? "active" : action.toggle;

    let completed = 0;
    let total = 0;
    list.descendants((item) => {
      if (item.type.name === "taskItem") {
        total++;
        if (item.attrs.checked) completed++;
      }
      return !item.isTextblock;
    });
    if (!completed) mode = "active";
    if (mode !== "active") modes.set(listPos, mode);

    let visibleCount = 0;
    list.descendants((item, offset) => {
      if (item.type.name !== "taskItem") return !item.isTextblock;
      const pos = listPos + 1 + offset;
      const end = pos + item.nodeSize;
      let className = "";
      let style: string | undefined;
      if (item.attrs.checked) {
        const old = oldPosition(pos, item);
        let fade = old === undefined ? undefined : previous?.fades.get(old);
        if (!fade && tr?.docChanged && old !== undefined) {
          const before = tr.before.nodeAt(old);
          if (before?.type === item.type && !before.attrs.checked) fade = { phase: "grace", until: tr.time + FADE_DELAY_MS };
        }
        if (fade && tr) {
          const held = focused && state.selection.from < end && state.selection.to > pos;
          fade = advanceFade(fade, tr.time, held, mode, action && "tick" in action ? action.tick.get(pos) : undefined);
          if (fade) {
            fades.set(pos, fade);
            if (!held) nextDeadline = Math.min(nextDeadline, fade.until);
          }
        }
        if (mode === "active") {
          className = fade ? `task-item-${fade.phase}` : "task-item-hidden";
          if (fade?.phase === "fading") style = `--task-height: ${fade.height}px; --task-fade: ${FADE_DURATION_MS}ms`;
        }
      } else if (mode === "completed") {
        className = "task-item-hidden";
      }
      if (className !== "task-item-hidden") visibleCount++;
      if (className) decorations.push(Decoration.node(pos, end, style ? { class: className, style } : { class: className }));
    });

    const allSettled = mode === "active" && total > 0 && completed === total && visibleCount === 0;
    decorations.push(Decoration.widget(
      listPos + list.nodeSize,
      (view, getPos) => footer(completed, total, allSettled, mode, view, getPos),
      {
        key: `checklist-${completed}-${total}-${mode}-${allSettled}`,
        side: -1,
        ignoreSelection: true,
        stopEvent: () => true,
      },
    ));
    return false; // Nested tasks belong to this footer.
  });
  return { modes, fades, decorations: DecorationSet.create(state.doc, decorations), nextDeadline, focused };
}

function checklistView(view: EditorView) {
  // Tiptap's checkbox handler also focuses the editor and lets the check merge with
  // surrounding typing in undo. Commit the check here as its own undo step instead.
  function change(event: Event) {
    const input = event.target;
    if (!view.editable || !(input instanceof HTMLInputElement) || !input.matches(`${taskLabel} > input[type=checkbox]`)) return;
    const li = input.closest("li");
    if (!li) return;
    const pos = view.posAtDOM(li, 0) - 1;
    const node = view.state.doc.nodeAt(pos);
    if (node?.type.name !== "taskItem") return;
    event.stopPropagation();
    view.dispatch(closeHistory(view.state.tr).setNodeAttribute(pos, "checked", input.checked));
    view.dispatch(closeHistory(view.state.tr).setMeta("addToHistory", false));
  }
  view.dom.addEventListener("change", change, true);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = Infinity;
  function schedule() {
    const next = checklistKey.getState(view.state)!.nextDeadline;
    if (next === deadline) return;
    clearTimeout(timer);
    deadline = next;
    if (next === Infinity) return;
    timer = setTimeout(() => {
      deadline = Infinity;
      const tick = new Map<number, number>();
      const now = Date.now();
      for (const [pos, fade] of checklistKey.getState(view.state)!.fades) {
        if (fade.until > now) continue;
        // The collapse animation starts from the row's measured height.
        const row = fade.phase === "grace" ? view.nodeDOM(pos) : null;
        tick.set(pos, row instanceof HTMLElement ? row.offsetHeight : 0);
      }
      present(view, { tick });
    }, Math.max(0, next - Date.now()));
  }
  schedule();
  return {
    update: schedule,
    destroy() {
      clearTimeout(timer);
      view.dom.removeEventListener("change", change, true);
    },
  };
}

/**
 * Presents task lists as todos: a per-list "N of M completed" footer with
 * Show all / Completed filters, checked items fading out after a short grace
 * period, and an "All completed" block once every item has settled. All of it
 * is decorations; the document and its Markdown never change.
 */
export const Checklist = Extension.create({
  name: "checklist",
  addProseMirrorPlugins() {
    return [new Plugin<ChecklistState>({
      key: checklistKey,
      state: {
        init: (_config, state) => checklistState(state),
        apply: (tr, previous, _old, state) => checklistState(state, previous, tr),
      },
      props: {
        decorations: (state) => checklistKey.getState(state)!.decorations,
        handleDOMEvents: {
          // Clicking a checkbox shouldn't move the caret or focus the editor.
          mousedown(_view, event) {
            if (!(event.target instanceof Element) || !event.target.closest(taskLabel)) return false;
            event.preventDefault();
            return true;
          },
          click(_view, event) {
            const target = event.target;
            if (!(target instanceof Element) || target instanceof HTMLInputElement) return false;
            const input = target.closest(taskLabel)?.querySelector("input");
            if (!input) return false;
            // Label activation can focus its control even with mousedown cancelled.
            event.preventDefault();
            input.click();
            return true;
          },
        },
      },
      view: checklistView,
    })];
  },
});
