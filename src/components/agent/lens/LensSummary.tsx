import { workThroughRisksLabel } from "../../../lib/agent/lens/actions";
import type { LineVerdict } from "../../../lib/agent/lens/feedback";
import { MAX_ROLE_SENTENCES, type RoleEligibility } from "../../../lib/agent/lens/roles";
import type { LensLabel, LensRole } from "../../../lib/agent/lens/types";
import { useCallback, useState } from "react";
import { LensGuide } from "./LensGuide";
import { LensThumbs } from "./LensThumbs";

export interface LensCounts {
  missing: number;
  unknown: number;
  found: number;
  /** Whole-note role marks (both solid and dotted counted), keyed by role, the writer's picks included. */
  roles?: Partial<Record<LensRole, number>>;
  risks?: number;
  /** Solid meaning marks only, keyed by label. */
  meaning: Partial<Record<LensLabel, number>>;
  /** Total labelled-size sentences in the note. */
  sentences: number;
}

export type MeaningStatus = "off" | "loading" | "ready" | { error: string };

/** The writer's thumb on the note's role marks. */
export interface MarksRatingControl {
  verdict: LineVerdict | null;
  onRate: (verdict: LineVerdict | null) => void;
}

const MEANING_ORDER: readonly LensLabel[] = [
  "concluded",
  "claim",
  "recommendation",
  "commitment",
  "assumption",
  "question",
  "hedge",
  "support",
  "reported",
  "padding",
];

const MEANING_NOUNS: Record<LensLabel, [singular: string, plural: string]> = {
  concluded: ["conclusion", "conclusions"],
  claim: ["claim", "claims"],
  recommendation: ["recommendation", "recommendations"],
  commitment: ["commitment", "commitments"],
  assumption: ["assumption", "assumptions"],
  question: ["open question", "open questions"],
  hedge: ["hedge", "hedges"],
  support: ["supporting fact", "supporting facts"],
  reported: ["reported fact", "reported facts"],
  padding: ["padding sentence", "padding sentences"],
};

const NONE_MARKED = "no lines marked";

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function summaryParts(counts: LensCounts): string[] {
  const parts: string[] = [];
  const main = counts.roles?.main ?? 0;
  if (main === 1) {
    parts.push("main point found");
  } else if (main > 1) {
    parts.push(`${main} main points`);
  }
  if (counts.risks) parts.push(plural(counts.risks, "risk", "risks"));
  const cornerstones = counts.roles?.cornerstone ?? 0;
  if (cornerstones > 0) {
    parts.push(plural(cornerstones, "cornerstone", "cornerstones"));
  }
  const keyFacts = counts.roles?.key_fact ?? 0;
  if (keyFacts > 0) {
    parts.push(plural(keyFacts, "key fact", "key facts"));
  }
  const picked = counts.roles?.picked ?? 0;
  if (picked > 0) {
    parts.push(plural(picked, "line you marked", "lines you marked"));
  }
  if (counts.missing > 0) {
    parts.push(
      plural(counts.missing, "figure not in what was read", "figures not in what was read"),
    );
  }
  if (counts.unknown > 0) {
    parts.push(plural(counts.unknown, "figure couldn't be checked", "figures couldn't be checked"));
  }
  if (counts.found > 0) {
    parts.push(plural(counts.found, "figure matched", "figures matched"));
  }
  for (const label of MEANING_ORDER) {
    const count = counts.meaning[label] ?? 0;
    if (count > 0) {
      const [singular, pluralForm] = MEANING_NOUNS[label];
      parts.push(plural(count, singular, pluralForm));
    }
  }
  return parts;
}

export function LensSummary({
  counts,
  meaning,
  roleEligibility,
  rolesError,
  labelsAllowed,
  engineRoomReady,
  rolesReady,
  rolesLoading = false,
  localReady = false,
  localOnly = false,
  rating,
  canWorkThroughRisks = true,
  onWorkThroughRisks,
  onEnableLabels,
}: {
  counts: LensCounts;
  meaning: MeaningStatus;
  roleEligibility?: RoleEligibility;
  rolesError?: string | null;
  labelsAllowed: boolean;
  engineRoomReady: boolean;
  rolesReady: boolean;
  rolesLoading?: boolean;
  localReady?: boolean;
  localOnly?: boolean;
  /** Present when the note has role results to rate. */
  rating?: MarksRatingControl;
  canWorkThroughRisks?: boolean;
  onWorkThroughRisks?: () => void;
  onEnableLabels: () => void;
}) {
  const [guideOpen, setGuideOpen] = useState(false);
  const closeGuide = useCallback(() => setGuideOpen(false), []);
  const roleMarks = Object.values(counts.roles ?? {}).reduce((total, count) => total + count, 0);
  // Thumbs with nothing beside them rate nothing the writer can see, so say what the lens found.
  const parts = rating && roleMarks === 0 && !counts.risks ? [NONE_MARKED, ...summaryParts(counts)] : summaryParts(counts);
  const canLabel = counts.sentences >= 3;
  const labellerReady = engineRoomReady || localReady || rolesReady;
  const showSignedOut = canLabel && !labellerReady;
  const showOptIn = canLabel && labellerReady && !labelsAllowed;
  const showLoading = canLabel && meaning === "loading";
  const showTooLong = labelsAllowed && rolesReady && roleEligibility === "too_long";
  const meaningError = typeof meaning === "object" ? meaning.error : null;
  const error = meaningError ?? rolesError ?? null;

  if (!parts.length && !showSignedOut && !showOptIn && !showLoading && !rolesLoading && !showTooLong && !error && !rating) {
    return null;
  }

  return (
    <div className="agent-lens-summary" aria-label="Reading lens summary">
      {parts.length > 0 && <span>{parts.join(" · ")}</span>}
      {(counts.risks ?? 0) > 0 && onWorkThroughRisks && (
        <button
          type="button"
          className="agent-panel-link"
          disabled={!canWorkThroughRisks}
          onClick={onWorkThroughRisks}
        >
          {workThroughRisksLabel(counts.risks!)}
        </button>
      )}
      {showSignedOut && <span>{localOnly
        ? "Install the reading lens model in Settings → Integrations to label sentences on this device."
        : "Sign in with ChatGPT and confirm plan use to find main ideas and risks."}</span>}
      {showOptIn && (
        <>
          <span>
            {rolesReady && "Find main ideas and risks using ChatGPT. "}
            {localReady
              ? "Label what each sentence is doing using the local model."
              : engineRoomReady
                ? "Label what each sentence is doing through Engine Room."
                : "This sends the note's text to ChatGPT."}
          </span>
          <button
            type="button"
            className="agent-panel-link"
            onClick={onEnableLabels}
          >
            Turn on
          </button>
        </>
      )}
      {showLoading && <span>Labelling sentences…</span>}
      {rolesLoading && <span>Finding main ideas and risks…</span>}
      {showTooLong && (
        <span>Too long to find main ideas and risks (over {MAX_ROLE_SENTENCES.toLocaleString("en-US")} sentences).</span>
      )}
      {error && (
        <span className="agent-lens-summary-error" role="status">
          {error}
        </span>
      )}
      {rating && (
        <span className="agent-lens-summary-rating">
          {/* A thumbs-down on the whole note doesn't say which line was wrong, so ask for the line. */}
          {rating.verdict === "unwanted" && (
            <span>⌥-click a line to say which.</span>
          )}
          <LensThumbs
            verdict={rating.verdict}
            wantedLabel="These are the right lines"
            unwantedLabel="These are not the right lines"
            onRate={rating.onRate}
          />
        </span>
      )}
      <button
        type="button"
        className="agent-lens-guide-toggle"
        aria-label="What the labels mean"
        title="What the labels mean"
        aria-expanded={guideOpen}
        onClick={() => setGuideOpen((open) => !open)}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7.25v3.5M8 5.25v.01" />
        </svg>
      </button>
      {guideOpen && <LensGuide onClose={closeGuide} />}
    </div>
  );
}
