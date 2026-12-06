import { invoke } from "@tauri-apps/api/core";
import { formatLensError } from "./queue";
import type { LensModelRole, LensRole } from "./types";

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
let verdicts = new Map<string, LineVerdict | null>();
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function verdictsChanged(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Calls `listener` whenever a verdict may have changed: once the saved ones
 * load, on each rating, and when a failed save puts the earlier verdict back.
 * Returns the unsubscribe.
 */
export function onLineVerdictsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function parseVerdicts(raw: unknown): Map<string, LineVerdict> {
  const parsed = new Map<string, LineVerdict>();
  if (!raw || typeof raw !== "object") return parsed;
  for (const [sentence, wanted] of Object.entries(raw)) {
    if (typeof wanted === "boolean") parsed.set(sentence, wanted ? "wanted" : "unwanted");
  }
  return parsed;
}

/**
 * Loads the writer's verdicts once a session. A failed load leaves none, so
 * the lens draws what it would have without them.
 */
export function loadLineVerdicts(): Promise<void> {
  loading ??= invoke<unknown>("lens_feedback_verdicts").then(
    (raw) => {
      verdicts = new Map([...parseVerdicts(raw), ...verdicts]);
      verdictsChanged();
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
  verdicts = new Map();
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

/**
 * Records the writer's verdict on one line; `null` withdraws it. The verdict
 * holds at once, so marks drawn from here on follow it, and the earlier one
 * comes back if the save fails. Resolves to the error, or null once saved.
 */
export async function recordLine(line: RatedLine, verdict: LineVerdict | null): Promise<string | null> {
  const { sentence } = line;
  const hadVerdict = verdicts.has(sentence);
  const previous = verdicts.get(sentence) ?? null;
  verdicts.set(sentence, verdict);
  verdictsChanged();
  const error = await record({
    kind: "line",
    note: line.note,
    sentence,
    place: line.place,
    size: line.size,
    listed: line.listed,
    lens: line.lens && { role: line.lens.role, voted: line.lens.voted, agreeing: line.lens.agreeing },
    wanted: wanted(verdict),
  });
  // A later rating of the same line owns the verdict now.
  if (error !== null && verdicts.get(sentence) === verdict) {
    if (hadVerdict) verdicts.set(sentence, previous);
    else verdicts.delete(sentence);
    verdictsChanged();
  }
  return error;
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
