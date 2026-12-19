import { Component, createRef, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { attachedRange } from "../editor/AgentChanges";
import { pageZoom } from "../editor/LensGutter";

interface Props {
  editor: Editor | null;
  width: number;
  children: ReactNode;
}

function capturePosition(editor: Editor) {
  const { view, state } = editor;
  const pane = view.dom.closest<HTMLElement>("[data-editor-scroll]");
  if (!pane) return null;
  const box = pane.getBoundingClientRect();
  if (!box.height || !box.width) return null;

  // Prefer the visible selection or caret. The writer may have scrolled away
  // from both, in which case keep the line near the top of the reading area.
  const pos = attachedRange(editor)?.from ?? state.selection.head;
  const line = view.coordsAtPos(pos);
  const anchor = line.top >= box.top && line.bottom <= box.bottom
    ? pos
    : view.posAtCoords({ left: box.left + box.width / 2, top: box.top + 16 })?.pos;
  if (anchor == null) return null;
  const zoom = pageZoom();
  const offset = (anchor === pos ? line : view.coordsAtPos(anchor)).top - box.top;
  let scrollTop = pane.scrollTop;
  const restore = () => {
    if (editor.isDestroyed || editor.state.doc !== state.doc || !pane.contains(view.dom))
      return false;
    // Yield to scrolling by the writer or a reveal command. Allow the browser
    // to clamp scrollTop when widening the editor shortens the document.
    const limit = pane.scrollHeight - pane.clientHeight;
    if (Math.abs(pane.scrollTop - Math.min(scrollTop, limit)) > 1) return false;
    const delta = (view.coordsAtPos(anchor).top - pane.getBoundingClientRect().top - offset) / zoom;
    if (Math.abs(delta) >= 0.5) pane.scrollTop += delta;
    scrollTop = pane.scrollTop;
    return true;
  };
  return { pane, restore };
}

type Snapshot = ReturnType<typeof capturePosition>;

/** React's pre-mutation snapshot still sees the old line breaks, even with
 * reduced motion or a divider drag where the width changes instantly. */
export class AgentPanelFrame extends Component<Props, unknown, Snapshot> {
  private panel = createRef<HTMLElement>();
  private stop?: () => void;

  getSnapshotBeforeUpdate(previous: Props): Snapshot {
    const { editor, width } = this.props;
    if (width === previous.width || !editor || editor !== previous.editor || editor.isDestroyed)
      return null;
    return capturePosition(editor);
  }

  componentDidUpdate(previous: Props, _state: unknown, snapshot: Snapshot) {
    const { width, editor } = this.props;
    if (previous.width === width && previous.editor === editor) return;
    this.stop?.();
    const panel = this.panel.current;
    if (!panel || !snapshot) return;
    // WebKit can otherwise anchor a different paragraph during the reflow.
    const { pane, restore } = snapshot;
    const previousAnchor = pane.style.overflowAnchor;
    pane.style.overflowAnchor = "none";
    const observer = new ResizeObserver(() => adjust());
    const stop = () => {
      observer.disconnect();
      pane.style.overflowAnchor = previousAnchor;
      this.stop = undefined;
    };
    const adjust = () => {
      if (!restore() || panel.offsetWidth === width) stop();
    };
    this.stop = stop;
    observer.observe(panel);
    adjust();
  }

  componentWillUnmount() {
    this.stop?.();
  }

  render() {
    const { width, children } = this.props;
    return (
      <aside
        ref={this.panel}
        className={`agent-panel ${width ? "agent-panel-open" : ""}`}
        style={{ width }}
        aria-label="Agent"
        aria-hidden={!width}
        inert={!width}
      >
        {children}
      </aside>
    );
  }
}
