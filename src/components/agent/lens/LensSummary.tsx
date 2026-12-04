import type { LensLabel } from "../../../lib/agent/lens/types";

export interface LensCounts {
  missing: number;
  unknown: number;
  found: number;
  /** Solid meaning marks only, keyed by label. */
  meaning: Partial<Record<LensLabel, number>>;
  /** Total labelled-size sentences in the note. */
  sentences: number;
}

export type MeaningStatus = "off" | "loading" | "ready" | { error: string };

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

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function summaryParts(counts: LensCounts): string[] {
  const parts: string[] = [];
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
  labelsAllowed,
  engineRoomReady,
  onEnableLabels,
}: {
  counts: LensCounts;
  meaning: MeaningStatus;
  labelsAllowed: boolean;
  engineRoomReady: boolean;
  onEnableLabels: () => void;
}) {
  const parts = summaryParts(counts);
  const canLabel = counts.sentences >= 3;
  const showSignedOut = canLabel && !engineRoomReady;
  const showOptIn = canLabel && engineRoomReady && !labelsAllowed;
  const showLoading = canLabel && meaning === "loading";
  const error = typeof meaning === "object" ? meaning.error : null;

  if (!parts.length && !showSignedOut && !showOptIn && !showLoading && !error) {
    return null;
  }

  return (
    <div className="agent-lens-summary" aria-label="Reading lens summary">
      {parts.length > 0 && <span>{parts.join(" · ")}</span>}
      {showSignedOut && <span>Sign in to Engine Room to label sentences.</span>}
      {showOptIn && (
        <>
          <span>
            Label what each sentence is doing. Sends this note's text to DeepSeek through Engine Room.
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
      {error && (
        <span className="agent-lens-summary-error" role="status">
          {error}
        </span>
      )}
    </div>
  );
}
