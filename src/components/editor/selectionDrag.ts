/** Don't let a character replace a partial selection while the mouse is still
 * extending it. After mouseup, typing replaces the finished selection normally. */
export function protectSelectionDrag(dom: HTMLElement) {
  const owner = dom.ownerDocument;
  let gesture: AbortController | undefined;
  const finish = () => {
    gesture?.abort();
    gesture = undefined;
  };

  const start = (event: MouseEvent) => {
    finish();
    if (event.button !== 0) return;
    gesture = new AbortController();
    const { signal } = gesture;
    let dragging = false;
    owner.addEventListener("mousemove", move => {
      if (move.buttons & 1) dragging = true;
      else finish(); // The button was released outside the window.
    }, { signal, capture: true });
    owner.addEventListener("mouseup", finish, { signal, capture: true });
    owner.addEventListener("pointercancel", finish, { signal, capture: true });
    owner.defaultView?.addEventListener("blur", finish, { signal });
    dom.addEventListener("blur", finish, { signal });
    dom.addEventListener("dragstart", finish, { signal });
    dom.addEventListener("beforeinput", input => {
      if (!dragging || input.isComposing || input.inputType !== "insertText") return;
      // WebKit can deliver beforeinput before ProseMirror sees selectionchange.
      const selection = owner.getSelection();
      if (selection && !selection.isCollapsed &&
          dom.contains(selection.anchorNode) && dom.contains(selection.focusNode))
        input.preventDefault();
    }, { signal });
  };

  dom.addEventListener("mousedown", start);
  return () => {
    finish();
    dom.removeEventListener("mousedown", start);
  };
}
