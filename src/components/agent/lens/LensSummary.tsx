import type { RoleEligibility } from "../../../lib/agent/lens/roles";
import type { LensLabel, LensRole } from "../../../lib/agent/lens/types";

export interface LensCounts {
  missing: number;
  unknown: number;
  found: number;
  /** Whole-note role marks (both solid and dotted counted), keyed by role. */
  roles?: Partial<Record<LensRole, number>>;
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
  const main = counts.roles?.main ?? 0;
  if (main === 1) {
    parts.push("main point found");
  } else if (main > 1) {
    parts.push(`${main} main points`);
  }
  const cornerstones = counts.roles?.cornerstone ?? 0;
  if (cornerstones > 0) {
    parts.push(plural(cornerstones, "cornerstone", "cornerstones"));
  }
  const keyFacts = counts.roles?.key_fact ?? 0;
  if (keyFacts > 0) {
    parts.push(plural(keyFacts, "key fact", "key facts"));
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
  localReady = false,
  onEnableLabels,
}: {
  counts: LensCounts;
  meaning: MeaningStatus;
  roleEligibility?: RoleEligibility;
  rolesError?: string | null;
  labelsAllowed: boolean;
  engineRoomReady: boolean;
  localReady?: boolean;
  onEnableLabels: () => void;
}) {
  const parts = summaryParts(counts);
  const canLabel = counts.sentences >= 3;
  const labellerReady = engineRoomReady || localReady;
  const showSignedOut = canLabel && !labellerReady;
  const showOptIn = canLabel && labellerReady && !labelsAllowed;
  const showLoading = canLabel && meaning === "loading";
  const showTooLong = labelsAllowed && engineRoomReady && roleEligibility === "too_long";
  const meaningError = typeof meaning === "object" ? meaning.error : null;
  const error = meaningError ?? rolesError ?? null;

  if (!parts.length && !showSignedOut && !showOptIn && !showLoading && !showTooLong && !error) {
    return null;
  }

  return (
    <div className="agent-lens-summary" aria-label="Reading lens summary">
      {parts.length > 0 && <span>{parts.join(" · ")}</span>}
      {showSignedOut && <span>Sign in to Engine Room to label sentences.</span>}
      {showOptIn && (
        <>
          <span>
            {localReady && !engineRoomReady
              ? "Label what each sentence is doing using the local model."
              : "Label what each sentence is doing. Sends this note's text to DeepSeek through Engine Room."}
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
      {showTooLong && <span>Too long to find the main point (over 150 sentences).</span>}
      {error && (
        <span className="agent-lens-summary-error" role="status">
          {error}
        </span>
      )}
    </div>
  );
}
