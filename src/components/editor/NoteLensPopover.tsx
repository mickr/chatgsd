import { useEffect, useRef } from "react";
import type { LensLabel, LensMark } from "../../lib/agent/lens/types";

const MEANING_DESCRIPTIONS: Record<LensLabel, string> = {
  claim: "Claim or judgement",
  support: "Supporting fact",
  reported: "Reported from a source",
  concluded: "The report's own conclusion",
  assumption: "Unstated or unargued assumption",
  hedge: "Hedged or qualified statement",
  commitment: "Commitment to act",
  recommendation: "Recommendation",
  question: "Open question",
  padding: "Padding or filler",
};

export function describeMark(mark: LensMark): string {
  if (mark.kind === "backing") {
    if (mark.verdict === "missing") {
      return "Not in anything the agent read from your connected services";
    }
    if (mark.verdict === "unknown") {
      return "Couldn't be checked. A read was cut off at the recording limit.";
    }
    return "Found in what the agent read from your connected services";
  }
  const agreement =
    mark.certainty === "solid" ? "all three passes agreed" : "two of three passes agreed";
  return `${MEANING_DESCRIPTIONS[mark.label]} · ${agreement}`;
}

export function NoteLensPopover({
  mark,
  sentenceText,
  x,
  y,
  canCheck,
  onCheck,
  onClose,
}: {
  mark: LensMark;
  sentenceText: string;
  x: number;
  y: number;
  canCheck: boolean;
  onCheck: (sentenceText: string) => void;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 800;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 600;
  const left = Math.max(8, Math.min(x, viewportWidth - 296));
  const top = Math.max(8, Math.min(y + 10, viewportHeight - 110));

  const isMissing = mark.kind === "backing" && mark.verdict === "missing";

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Reading lens mark"
      className="agent-lens-popover"
      style={{ left, top }}
    >
      <p>{describeMark(mark)}</p>
      {isMissing && (
        <div className="agent-lens-popover-actions">
          <button
            type="button"
            className="agent-panel-link"
            disabled={!canCheck}
            onClick={() => {
              onCheck(sentenceText);
              onClose();
            }}
          >
            Check it
          </button>
        </div>
      )}
    </div>
  );
}
