import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LensCardAction } from "../../lib/agent/lens/actions";
import type { LabelChange, LineVerdict } from "../../lib/agent/lens/feedback";
import { guideKey, LENS_GUIDE } from "../../lib/agent/lens/guide";
import type { LensLabel, LensMark, LensRole, WriterLabel } from "../../lib/agent/lens/types";
import { LensGlyph } from "../agent/lens/LensGlyph";
import { LensLabelPicker } from "../agent/lens/LensLabelPicker";
import { LensThumbs } from "../agent/lens/LensThumbs";

const CARD_SPAN = 340;
const VIEWPORT_MARGIN = 8;
const BELOW_CLICK = 10;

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

/** Why the lens, or the writer, put this mark on the line. */
function markEvidence(mark: LensMark): string {
  if (mark.kind === "backing") {
    if (mark.verdict === "missing") return "Not in anything the agent read";
    if (mark.verdict === "unknown") return "A read was cut off at the recording limit";
    return "Found in what the agent read";
  }
  if (mark.writer) return "You labelled this line";
  if (mark.kind === "role") {
    if (mark.role === "picked") return "You marked this line";
    // Passes can single a sentence out under different names, so say only that they did.
    return mark.certainty === "solid" ? "All three passes picked it" : "Two of three passes picked it";
  }
  if (mark.kind === "risk") {
    return mark.certainty === "solid" ? "All three passes agreed" : "Two of three passes agreed";
  }
  if (mark.run) return `${mark.run} lines in a row`;
  if (mark.settledBy === "model") {
    return mark.certainty === "solid" ? "Local model" : "Settled by the local model";
  }
  // A dotted label can rest on two passes or on one, so say only that they split.
  return mark.certainty === "solid" ? "All three passes agreed" : "The passes did not all agree";
}

/** The mark in one line: what it is and why it's there. */
export function describeMark(mark: LensMark): string {
  const evidence = markEvidence(mark);
  return `${LENS_GUIDE[guideKey(mark)].title} · ${evidence[0].toLowerCase()}${evidence.slice(1)}`;
}

/** How many of the three passes stand behind a role or risk mark, or null when that isn't known. */
function passesAgreeing(mark: LensMark | null): number | null {
  if (!mark || mark.kind === "backing" || mark.writer) return null;
  if (mark.kind === "role" && mark.role === "picked") return null;
  if (mark.kind === "meaning" && (mark.settledBy === "model" || mark.certainty === "dotted")) return null;
  return mark.certainty === "solid" ? 3 : 2;
}

/** What the card says when nothing is drawn where the writer clicked. */
function unmarkedLine(lensMarked: boolean, verdict: LineVerdict | null, turnedOffRisk: boolean): string {
  if (turnedOffRisk) return "You turned off the risk mark here.";
  return lensMarked && verdict === "unwanted"
    ? "You turned off the lens's mark here."
    : "The lens didn't mark this line.";
}

function Agreement({ passes }: { passes: number }) {
  return (
    <span className="lens-card-pips" title={`${passes} of 3 passes`} aria-hidden="true">
      {[0, 1, 2].map((pip) => (
        <span key={pip} className="lens-card-pip" data-on={pip < passes || undefined} />
      ))}
    </span>
  );
}

export function NoteLensPopover({
  mark,
  secondaryMark,
  sentenceText,
  lensMarked,
  lensRiskMarked = false,
  verdict,
  riskVerdict = null,
  labels = [],
  error,
  x,
  y,
  canCheck,
  onCheck,
  actions = [],
  onAction,
  onRate,
  onRateRisk,
  onLabel,
  onClose,
}: {
  /** The mark clicked, or null for a line with nothing drawn. */
  mark: LensMark | null;
  secondaryMark?: LensMark | null;
  sentenceText: string;
  /** The lens drew a role on this line before the writer's verdict. */
  lensMarked: boolean;
  /** The lens drew a risk on this line before the writer's risk verdict. */
  lensRiskMarked?: boolean;
  /** The writer's verdict on the line. */
  verdict: LineVerdict | null;
  /** The writer's risk verdict on the line, independent of structural importance. */
  riskVerdict?: LineVerdict | null;
  /** The writer's labels on the line, at most one per family. */
  labels?: readonly WriterLabel[];
  /** Why the last rating or label wasn't saved. */
  error: string | null;
  x: number;
  y: number;
  canCheck: boolean;
  onCheck: (sentenceText: string) => void;
  actions?: readonly LensCardAction[];
  onAction?: (action: LensCardAction) => void;
  onRate: (verdict: LineVerdict | null) => void;
  onRateRisk?: (verdict: LineVerdict | null) => void;
  onLabel?: (change: LabelChange) => void;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [picking, setPicking] = useState(false);

  // Keep the whole card on screen however much it holds.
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
  const left = Math.max(VIEWPORT_MARGIN, Math.min(x, viewportWidth - CARD_SPAN - VIEWPORT_MARGIN));
  const top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(y + BELOW_CLICK, viewportHeight - height - VIEWPORT_MARGIN),
  );

  const key = mark ? guideKey(mark) : null;
  const entry = key ? LENS_GUIDE[key] : null;
  const passes = passesAgreeing(mark);
  const isMissing = mark?.kind === "backing" && mark.verdict === "missing";
  const turnedOffRisk = mark === null && !lensMarked && lensRiskMarked && riskVerdict === "unwanted";
  const isRiskCard = mark?.kind === "risk" || turnedOffRisk;
  const showTurnedOffSecondaryRisk = !secondaryMark && !isRiskCard && lensRiskMarked && riskVerdict === "unwanted";
  const secondaryKey = secondaryMark ? guideKey(secondaryMark) : showTurnedOffSecondaryRisk ? "risk" : null;
  const showSecondaryRiskThumbs =
    Boolean(onRateRisk) && (secondaryMark?.kind === "risk" || showTurnedOffSecondaryRisk);
  const unmarked = unmarkedLine(lensMarked, verdict, turnedOffRisk);
  const heading = mark ? describeMark(mark) : unmarked;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={heading}
      className={`lens-card lens-tone-${entry?.tone ?? "none"}`}
      style={{ left, top }}
    >
      <header className="lens-card-header">
        <span className="lens-card-glyph">
          {key ? <LensGlyph kind={key} /> : <span className="lens-card-glyph-dot" />}
        </span>
        <div className="lens-card-heading">
          <h3 className="lens-card-title">{entry?.title ?? "This line"}</h3>
          <p className="lens-card-status">{mark ? markEvidence(mark) : unmarked}</p>
        </div>
        {passes !== null && <Agreement passes={passes} />}
      </header>

      <blockquote className="lens-card-quote">
        <span className="lens-card-quote-text">{sentenceText}</span>
      </blockquote>

      {entry && (
        <div className="lens-card-body">
          <p className="lens-card-means">{entry.means}</p>
          <div className="lens-card-ask">
            <span className="lens-card-ask-label">Next</span>
            <span>{entry.ask}</span>
          </div>
        </div>
      )}

      {secondaryKey && (
        <div className="lens-card-also">
          <span className={`lens-chip lens-chip-static lens-tone-${LENS_GUIDE[secondaryKey].tone}`}>
            <LensGlyph kind={secondaryKey} className="lens-chip-glyph" />
            {LENS_GUIDE[secondaryKey].title}
          </span>
          <span className="lens-card-also-text">
            {secondaryMark ? markEvidence(secondaryMark) : "You turned off the risk mark"}
          </span>
          {showSecondaryRiskThumbs && onRateRisk && (
            <LensThumbs
              verdict={riskVerdict}
              wantedLabel="This is a risk"
              unwantedLabel="Not a risk"
              onRate={onRateRisk}
            />
          )}
        </div>
      )}

      {isMissing ? (
        <button
          type="button"
          className="lens-card-action"
          disabled={!canCheck}
          onClick={() => {
            onCheck(sentenceText);
            onClose();
          }}
        >
          Check it
        </button>
      ) : (
        actions.length > 0 &&
        onAction && (
          <div className="lens-card-actions">
            {actions.map((action) => (
              <button
                key={action.id}
                type="button"
                className={
                  action.variant === "secondary"
                    ? "lens-card-action lens-card-action-secondary"
                    : "lens-card-action"
                }
                disabled={!canCheck}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onAction(action);
                  onClose();
                }}
              >
                {action.label}
              </button>
            ))}
          </div>
        )
      )}

      <footer className="lens-card-footer">
        {isRiskCard ? (
          <LensThumbs
            verdict={riskVerdict}
            wantedLabel="This is a risk"
            unwantedLabel="Not a risk"
            onRate={onRateRisk ?? onRate}
          />
        ) : (
          <LensThumbs
            verdict={verdict}
            wantedLabel="This line matters"
            unwantedLabel="Don't mark this line"
            onRate={onRate}
          />
        )}
        {onLabel && (
          <button
            type="button"
            className="lens-card-relabel"
            aria-expanded={picking}
            onClick={() => setPicking((open) => !open)}
          >
            {labels.length
              ? `Labelled ${labels.map((label) => LENS_GUIDE[label].title.toLowerCase()).join(" · ")}`
              : "Label this line"}
          </button>
        )}
      </footer>
      {picking && onLabel && (
        <LensLabelPicker
          current={labels}
          onPick={(change) => {
            onLabel(change);
            setPicking(false);
          }}
        />
      )}
      {error && (
        <div className="lens-card-error" role="status">
          {error}
        </div>
      )}
      <div className="lens-card-hint">
        Labels train the lens. Select lines to label several.
      </div>
    </div>
  );
}
