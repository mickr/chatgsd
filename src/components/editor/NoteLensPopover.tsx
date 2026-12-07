import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LineVerdict } from "../../lib/agent/lens/feedback";
import type { LensLabel, LensMark, LensModelRole, LensRole } from "../../lib/agent/lens/types";
import { LensThumbs } from "../agent/lens/LensThumbs";

const POPOVER_SPAN = 296;
const VIEWPORT_MARGIN = 8;
const BELOW_CLICK = 10;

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

const ROLE_DESCRIPTIONS: Record<LensModelRole, string> = {
  main: "The note's main point",
  cornerstone: "A cornerstone: the main point stands on this",
  key_fact: "A key fact for the argument",
};

export const LENS_GUTTER_WORDS: Record<LensLabel | LensRole, string> = {
  main: "main point",
  cornerstone: "cornerstone",
  key_fact: "key fact",
  picked: "yours",
  claim: "claim",
  support: "fact",
  reported: "reported",
  concluded: "concluded",
  assumption: "assumption",
  hedge: "hedge",
  commitment: "commitment",
  recommendation: "recommend",
  question: "question",
  padding: "padding",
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
  if (mark.kind === "role") {
    if (mark.role === "picked") return "You marked this line.";
    // Passes can single a sentence out under different names, so say only that they did.
    const picked = mark.certainty === "solid" ? "all three passes picked it" : "two of three passes picked it";
    return `${ROLE_DESCRIPTIONS[mark.role]} · ${picked}`;
  }
  if (mark.kind === "risk") {
    const agreement = mark.certainty === "solid" ? "all three passes agreed" : "two of three passes agreed";
    return `An unresolved risk or problem worth your attention · ${agreement}`;
  }
  if (mark.run) {
    return `${MEANING_DESCRIPTIONS[mark.label]} · ${mark.run} lines in a row`;
  }
  if (mark.settledBy === "model") {
    const qualifier =
      mark.certainty === "solid" ? "local model" : "settled by the local model";
    return `${MEANING_DESCRIPTIONS[mark.label]} · ${qualifier}`;
  }
  // A dotted label can rest on two passes or on one, so say only that they split.
  const agreement =
    mark.certainty === "solid" ? "all three passes agreed" : "the passes did not all agree";
  return `${MEANING_DESCRIPTIONS[mark.label]} · ${agreement}`;
}

/** What the popover says first when nothing is drawn where the writer clicked. */
function unmarkedLine(lensMarked: boolean, verdict: LineVerdict | null): string {
  return lensMarked && verdict === "unwanted"
    ? "You turned off the lens's mark here."
    : "The lens didn't mark this line.";
}

export function NoteLensPopover({
  mark,
  secondaryMark,
  sentenceText,
  lensMarked,
  verdict,
  error,
  x,
  y,
  canCheck,
  onCheck,
  onRate,
  onClose,
}: {
  /** The mark clicked, or null for a line with nothing drawn. */
  mark: LensMark | null;
  secondaryMark?: LensMark | null;
  sentenceText: string;
  /** The lens drew a role on this line before the writer's verdict. */
  lensMarked: boolean;
  /** The writer's verdict on the line. */
  verdict: LineVerdict | null;
  /** Why the last rating wasn't saved. */
  error: string | null;
  x: number;
  y: number;
  canCheck: boolean;
  onCheck: (sentenceText: string) => void;
  onRate: (verdict: LineVerdict | null) => void;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);

  // Keep the whole popover on screen however many lines it holds.
  useLayoutEffect(() => {
    const measured = popoverRef.current?.offsetHeight ?? 0;
    if (measured !== height) setHeight(measured);
  });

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
  const left = Math.max(VIEWPORT_MARGIN, Math.min(x, viewportWidth - POPOVER_SPAN));
  const top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(y + BELOW_CLICK, viewportHeight - height - VIEWPORT_MARGIN),
  );

  const isMissing = mark?.kind === "backing" && mark.verdict === "missing";

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Reading lens line"
      className="agent-lens-popover"
      style={{ left, top }}
    >
      <p>{mark ? describeMark(mark) : unmarkedLine(lensMarked, verdict)}</p>
      {secondaryMark && (
        <p className="agent-lens-popover-secondary">{describeMark(secondaryMark)}</p>
      )}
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
      {mark?.kind !== "risk" && <div className="agent-lens-popover-rating">
        <LensThumbs
          verdict={verdict}
          wantedLabel="This line matters"
          unwantedLabel="Don't mark this line"
          onRate={onRate}
        />
        {error && (
          <span className="agent-lens-popover-error" role="status">
            {error}
          </span>
        )}
      </div>}
      <p className="agent-lens-popover-hint">
        {mark?.kind === "risk" ? "Risk marks are separate from importance ratings." : "⌥-click any line to rate it."}
      </p>
    </div>
  );
}
