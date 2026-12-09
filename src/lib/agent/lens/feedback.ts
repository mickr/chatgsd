import { invoke } from "@tauri-apps/api/core";
import { formatLensError } from "./queue";
import type { LensLabel, LensModelRole, LensRole, WriterLabel } from "./types";

/** The writer's verdict on a line, or on everything the lens drew on a note. */
export type LineVerdict = "wanted" | "unwanted";

/**
 * What a line draws, from the lens's role and the writer's verdict: a line
 * they turned down draws nothing, and one they want that the lens left
 * unmarked is their own pick.
 */
export function shownRole(lens: LensModelRole | null, verdict: LineVerdict | null): LensRole | null {
  if (verdict === "unwanted") return null;
  if (lens) return lens;
  return verdict === "wanted" ? "picked" : null;
}

/** What the lens made of a line when the writer rated it. */
export interface LineLens {
  /** What the lens drew after the filter, null when it drew nothing. */
  role: LensModelRole | null;
  /** What the three runs settled on. */
  voted: LensModelRole | null;
  agreeing: number;
  /** How many of the three runs flagged the line as a risk, omitted when none did. */
  riskAgreeing?: number;
}

/** A line as the roles call sees the note. */
export interface RatedLine {
  note: string;
  sentence: string;
  /** Its index among the note's sentences. */
  place: number;
  /** How many sentences the note has. */
  size: number;
  /** The note is mostly list lines. */
  listed: boolean;
  /** Null when the lens has no role results for the note. */
  lens: LineLens | null;
}

/** A line the writer labels, with what the sentence labeller made of it. */
export interface LabelledLine extends RatedLine {
  /** The labeller's label for the sentence, null when it gave none or hasn't run. */
  meaning: LensLabel | null;
}

export interface MarkedLine {
  sentence: string;
  place: number;
  role: LensRole;
}

/** Everything drawn as role marks on a note at one moment. */
export interface RatedMarks {
  note: string;
  size: number;
  listed: boolean;
  marked: MarkedLine[];
}

// Verdicts by exact sentence text, so a verdict follows its line into any
// note. A `null` is a withdrawal made this session, kept so that a load still
// in flight can't bring the old verdict back.
const verdicts = new Map<string, LineVerdict | null>();
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function feedbackChanged(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Calls `listener` whenever a verdict or label may have changed: once the
 * saved ones load, on each rating or label, and when a failed save puts the
 * earlier one back. A rating or label of many lines calls it once.
 * Returns the unsubscribe.
 */
export function onLineFeedbackChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Adds what a load read to `store`, under what this session already changed. */
function addLoaded<V>(store: Map<string, V | null>, loaded: Iterable<[string, V]>): void {
  for (const [key, value] of loaded) {
    if (!store.has(key)) store.set(key, value);
  }
}

function parseVerdicts(raw: unknown): [string, LineVerdict][] {
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw).flatMap(([sentence, wanted]): [string, LineVerdict][] =>
    typeof wanted === "boolean" ? [[sentence, wanted ? "wanted" : "unwanted"]] : [],
  );
}

/**
 * Loads the writer's verdicts once a session. A failed load leaves none, so
 * the lens draws what it would have without them.
 */
export function loadLineVerdicts(): Promise<void> {
  loading ??= invoke<unknown>("lens_feedback_verdicts").then(
    (raw) => {
      addLoaded(verdicts, parseVerdicts(raw));
      feedbackChanged();
    },
    (error: unknown) => {
      console.warn(`Couldn't read your reading lens ratings: ${formatLensError(error)}`);
    },
  );
  return loading;
}

export function verdictFor(sentence: string): LineVerdict | null {
  return verdicts.get(sentence) ?? null;
}

/** Forgets the loaded verdicts (intended for tests). */
export function resetLineVerdicts(): void {
  verdicts.clear();
  loading = null;
}

function wanted(verdict: LineVerdict | null): boolean | null {
  return verdict === null ? null : verdict === "wanted";
}

async function record(entry: object): Promise<string | null> {
  try {
    await invoke("lens_feedback_record", { entry });
    return null;
  } catch (error) {
    return formatLensError(error);
  }
}

interface Change<V> {
  key: string;
  value: V | null;
  entry: object;
}

/**
 * Holds every change in `store` at once, with one notice, so marks drawn from
 * here on follow them, then saves each. A change whose save failed goes back
 * to what it replaced, unless a later change owns the key by then, with one
 * more notice. Resolves to the first error, or null once all are saved.
 */
async function holdAndSave<V>(store: Map<string, V | null>, changes: readonly Change<V>[]): Promise<string | null> {
  const earlier = changes.map(({ key }) => ({ had: store.has(key), value: store.get(key) ?? null }));
  for (const { key, value } of changes) store.set(key, value);
  feedbackChanged();
  const errors = await Promise.all(changes.map(({ entry }) => record(entry)));
  let restored = false;
  errors.forEach((error, index) => {
    const { key, value } = changes[index];
    if (error === null || store.get(key) !== value) return;
    if (earlier[index].had) store.set(key, earlier[index].value);
    else store.delete(key);
    restored = true;
  });
  if (restored) feedbackChanged();
  return errors.find((error) => error !== null) ?? null;
}

function lensView(line: RatedLine) {
  if (!line.lens) return null;
  const { role, voted, agreeing, riskAgreeing } = line.lens;
  return riskAgreeing ? { role, voted, agreeing, risk_agreeing: riskAgreeing } : { role, voted, agreeing };
}

/**
 * Records the writer's verdict on each of `lines`; `null` withdraws it. The
 * verdicts hold at once, and an earlier one comes back if its save fails.
 * Resolves to the first error, or null once saved.
 */
export function recordLines(lines: readonly RatedLine[], verdict: LineVerdict | null): Promise<string | null> {
  return holdAndSave(
    verdicts,
    lines.map((line) => ({
      key: line.sentence,
      value: verdict,
      entry: {
        kind: "line",
        note: line.note,
        sentence: line.sentence,
        place: line.place,
        size: line.size,
        listed: line.listed,
        lens: lensView(line),
        wanted: wanted(verdict),
      },
    })),
  );
}

/** Records the writer's verdict on everything drawn on a note; `null` withdraws it. Resolves to the error, or null once saved. */
export function recordGeneration(marks: RatedMarks, verdict: LineVerdict | null): Promise<string | null> {
  return record({
    kind: "generation",
    note: marks.note,
    size: marks.size,
    listed: marks.listed,
    marked: marks.marked.map(({ sentence, place, role }) => ({ sentence, place, role })),
    wanted: wanted(verdict),
  });
}

/**
 * The lens judges a line on three separate axes, and a writer's label belongs
 * to one: whether the note turns on the line (role), whether it raises a risk,
 * and what the line is doing (meaning). A line holds one label per family. A
 * change sets one family's label, or takes it back with `null`.
 */
export type RiskChoice = "risk" | "not_risk";

export type LabelChange =
  | { family: "role"; label: LensModelRole | null }
  | { family: "risk"; label: RiskChoice | null }
  | { family: "meaning"; label: LensLabel | null };

export type LabelFamily = LabelChange["family"];

export const LABEL_FAMILY: Record<WriterLabel, LabelFamily> = {
  main: "role",
  cornerstone: "role",
  key_fact: "role",
  risk: "risk",
  claim: "meaning",
  support: "meaning",
  reported: "meaning",
  concluded: "meaning",
  assumption: "meaning",
  hedge: "meaning",
  commitment: "meaning",
  recommendation: "meaning",
  question: "meaning",
  padding: "meaning",
};

/** The change that gives a line `label`, or with `on` false takes it back. */
export function labelChange(label: WriterLabel, on: boolean): LabelChange {
  // LABEL_FAMILY pairs every label with its family, which is what the union asks.
  return { family: LABEL_FAMILY[label], label: on ? label : null } as LabelChange;
}

/** The change that records a risk verdict (`"wanted"` -> `"risk"`, `"unwanted"` -> `"not_risk"`, `null` -> withdrawn). */
export function riskLabelChange(verdict: LineVerdict | null): LabelChange {
  return {
    family: "risk",
    label: verdict === "wanted" ? "risk" : verdict === "unwanted" ? "not_risk" : null,
  };
}

function inFamily(value: unknown, family: LabelFamily): value is WriterLabel {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(LABEL_FAMILY, value)
    && LABEL_FAMILY[value as WriterLabel] === family;
}

type StoredLabel = WriterLabel | "not_risk";

// The writer's labels by family and exact sentence text, kept like `verdicts`.
const labels = new Map<string, StoredLabel | null>();
let loadingLabels: Promise<void> | null = null;

const labelKey = (family: LabelFamily, sentence: string) => `${family}\u0000${sentence}`;

/** The labels standing on each line, as `lens_feedback_labels` sends them: `{ role, risk, meaning }` per sentence. */
function parseLabels(raw: unknown): [string, StoredLabel][] {
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw).flatMap(([sentence, line]): [string, StoredLabel][] => {
    if (!line || typeof line !== "object") return [];
    const { role, risk, meaning } = line as Record<string, unknown>;
    const held: [string, StoredLabel][] = [];
    if (inFamily(role, "role")) held.push([labelKey("role", sentence), role]);
    if (risk === true || risk === "risk") held.push([labelKey("risk", sentence), "risk"]);
    else if (risk === "not_risk") held.push([labelKey("risk", sentence), "not_risk"]);
    if (inFamily(meaning, "meaning")) held.push([labelKey("meaning", sentence), meaning]);
    return held;
  });
}

/** Loads the writer's labels once a session. A failed load leaves none. */
export function loadLineLabels(): Promise<void> {
  loadingLabels ??= invoke<unknown>("lens_feedback_labels").then(
    (raw) => {
      addLoaded(labels, parseLabels(raw));
      feedbackChanged();
    },
    (error: unknown) => {
      console.warn(`Couldn't read your reading lens labels: ${formatLensError(error)}`);
    },
  );
  return loadingLabels;
}

const FAMILIES: readonly LabelFamily[] = ["role", "risk", "meaning"];

/** The writer's positive labels on a line, at most one per family: role, then risk, then meaning. */
export function labelsFor(sentence: string): WriterLabel[] {
  return FAMILIES.flatMap((family) => {
    const held = labels.get(labelKey(family, sentence));
    return held && held !== "not_risk" ? [held] : [];
  });
}

/** The writer's risk verdict on a line (`"wanted"` for `"risk"`, `"unwanted"` for `"not_risk"`, or `null`). */
export function riskVerdictFor(sentence: string): LineVerdict | null {
  const held = labels.get(labelKey("risk", sentence));
  if (held === "risk") return "wanted";
  if (held === "not_risk") return "unwanted";
  return null;
}

/** Forgets the loaded labels (intended for tests). */
export function resetLineLabels(): void {
  labels.clear();
  loadingLabels = null;
}

/** Records the writer's risk verdict on each of `lines`, separate from structural role importance ratings. */
export function recordRisk(lines: readonly LabelledLine[], verdict: LineVerdict | null): Promise<string | null> {
  return recordLabels(lines, riskLabelChange(verdict));
}

/**
 * Applies `change` to each of `lines`, replacing its label in that family.
 * Labels draw at once, and an earlier one comes back if its save fails. The
 * training scripts read them as hand corrections. Resolves to the first
 * error, or null once saved.
 */
export function recordLabels(lines: readonly LabelledLine[], change: LabelChange): Promise<string | null> {
  return holdAndSave(
    labels,
    lines.map((line) => ({
      key: labelKey(change.family, line.sentence),
      value: change.label,
      entry: {
        kind: "label",
        note: line.note,
        sentence: line.sentence,
        place: line.place,
        size: line.size,
        listed: line.listed,
        lens: lensView(line),
        meaning: line.meaning,
        ...change,
      },
    })),
  );
}
