import { useLayoutEffect, useRef, useState } from "react";
import type { LabelChange, LineVerdict } from "../../../lib/agent/lens/feedback";
import { LENS_GUIDE } from "../../../lib/agent/lens/guide";
import type { WriterLabel } from "../../../lib/agent/lens/types";
import { LensGlyph } from "./LensGlyph";
import { LensLabelPicker } from "./LensLabelPicker";
import { LensThumbs } from "./LensThumbs";

const VIEWPORT_MARGIN = 8;
const GAP = 10;

/**
 * A small bar over the writer's selection for rating or labelling every line
 * in it at once. Its buttons never take focus, so the selection stays put.
 */
export function LensSelectionBar({
  lines,
  verdict,
  labels,
  error,
  saved,
  anchor,
  onRate,
  onLabel,
}: {
  /** How many lines the selection covers. */
  lines: number;
  /** The verdict every line shares, or null. */
  verdict: LineVerdict | null;
  /** The labels every line shares. */
  labels: readonly WriterLabel[];
  error: string | null;
  /** The last rating or label was saved. */
  saved: boolean;
  /** The selection's box on screen: its top edge, bottom edge and horizontal middle. */
  anchor: { top: number; bottom: number; x: number };
  onRate: (verdict: LineVerdict | null) => void;
  onLabel: (change: LabelChange) => void;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [picking, setPicking] = useState(false);

  useLayoutEffect(() => {
    const element = barRef.current;
    if (!element) return;
    const { offsetWidth: width, offsetHeight: height } = element;
    if (width !== size.width || height !== size.height) setSize({ width, height });
  });

  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 800;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 600;
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchor.x - size.width / 2, viewportWidth - size.width - VIEWPORT_MARGIN),
  );
  // Above the selection when it fits, so the lines being labelled stay readable.
  const above = anchor.top - GAP - size.height;
  const top =
    above >= VIEWPORT_MARGIN
      ? above
      : Math.min(anchor.bottom + GAP, viewportHeight - size.height - VIEWPORT_MARGIN);

  const shown = labels[0];
  const status = error ?? (saved ? "Saved for training" : null);

  return (
    <div
      ref={barRef}
      className="lens-selection-bar"
      role="toolbar"
      aria-label={`Rate or label ${lines === 1 ? "this line" : `these ${lines} lines`}`}
      style={{ left, top }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="lens-selection-row">
        <span className="lens-selection-count">{lines === 1 ? "1 line" : `${lines} lines`}</span>
        <span className="lens-selection-divider" aria-hidden="true" />
        <LensThumbs
          verdict={verdict}
          wantedLabel={lines === 1 ? "This line matters" : "These lines matter"}
          unwantedLabel={lines === 1 ? "Don't mark this line" : "Don't mark these lines"}
          onRate={onRate}
        />
        <span className="lens-selection-divider" aria-hidden="true" />
        <button
          type="button"
          className={`lens-selection-label${shown ? ` lens-chip lens-tone-${LENS_GUIDE[shown].tone}` : ""}`}
          aria-expanded={picking}
          onClick={() => setPicking((open) => !open)}
        >
          {shown && <LensGlyph kind={shown} className="lens-chip-glyph" />}
          {shown ? labels.map((label) => LENS_GUIDE[label].title).join(" · ") : "Label as…"}
        </button>
        {status && (
          <span className={error ? "lens-selection-status lens-selection-error" : "lens-selection-status"} role="status">
            {status}
          </span>
        )}
      </div>
      {picking && (
        <LensLabelPicker
          current={labels}
          onPick={(change) => {
            onLabel(change);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}
