import type { LensBlock, LensLabel, LensMark, PositionedMark } from "./types";

/**
 * How much a meaning label asks of the writer, highest first: check an
 * assumption, answer a question, firm up a hedge, keep a commitment, cut
 * padding, act on a recommendation. Labels that only say what a line is weigh
 * nothing: the summary counts them and the note never draws them.
 */
const LABEL_WEIGHT: Record<LensLabel, number> = {
  assumption: 5,
  question: 4,
  hedge: 4,
  commitment: 4,
  padding: 3,
  recommendation: 2,
  claim: 0,
  concluded: 0,
  support: 0,
  reported: 0,
};

/** A label held by at least this share of a note's labelled sentences is the note's register, not news. */
export const REGISTER_SHARE = 0.4;
/** ...and by at least this many, so two lines of a short note never make a register. */
const REGISTER_MIN_SENTENCES = 3;
/** The lens draws at most one meaning run per this many sentences of prose. */
export const SENTENCES_PER_RUN = 6;

interface Candidate {
  entry: PositionedMark & { mark: Extract<LensMark, { kind: "meaning" }> };
  order: number;
  section: number;
}

interface Run {
  members: Candidate[];
  label: LensLabel;
}

function overlapsAny(entry: PositionedMark, others: readonly PositionedMark[]): boolean {
  return others.some((other) => entry.from < other.to && entry.to > other.from);
}

/** Each sentence's place in reading order, keyed by block and start offset. */
function readingOrder(blocks: readonly LensBlock[]): Map<string, number> {
  const order = new Map<string, number>();
  let next = 0;
  blocks.forEach((block, index) => {
    for (const sentence of block.sentences) order.set(`${index}:${sentence.start}`, next++);
  });
  return order;
}

function registerLabels(candidates: readonly Candidate[]): Set<LensLabel> {
  const counts = new Map<LensLabel, number>();
  for (const { entry } of candidates) {
    counts.set(entry.mark.label, (counts.get(entry.mark.label) ?? 0) + 1);
  }
  const register = new Set<LensLabel>();
  for (const [label, count] of counts) {
    if (count >= REGISTER_MIN_SENTENCES && count / candidates.length >= REGISTER_SHARE) {
      register.add(label);
    }
  }
  return register;
}

/** Adjacent sentences in one section with the same label form one run. */
function runsOf(candidates: readonly Candidate[]): Run[] {
  const runs: Run[] = [];
  for (const candidate of candidates) {
    const last = runs[runs.length - 1];
    const previous = last?.members[last.members.length - 1];
    if (
      last &&
      previous &&
      last.label === candidate.entry.mark.label &&
      previous.section === candidate.section &&
      previous.order + 1 === candidate.order
    ) {
      last.members.push(candidate);
    } else {
      runs.push({ members: [candidate], label: candidate.entry.mark.label });
    }
  }
  return runs;
}

function drawnRun(run: Run): PositionedMark {
  const first = run.members[0].entry;
  if (run.members.length === 1) return first;
  const last = run.members[run.members.length - 1].entry;
  return { from: first.from, to: last.to, mark: { ...first.mark, run: run.members.length } };
}

/**
 * Chooses which backing and meaning marks are worth drawing on a note, so the
 * lens points at a few things instead of labelling every line. Role marks
 * pass through untouched and outrank everything on their sentence.
 *
 * - A figure with no source (`missing`) always draws. Checked or uncheckable
 *   figures draw only on lines the lens holds important.
 * - A meaning label draws only when it asks something of the writer, every
 *   pass agreed, it is not on a role's line, and it is not the note's
 *   register (most of what is labelled).
 * - Adjacent sentences in one section sharing a label merge into one run.
 * - Runs are ranked by what the label asks of the writer, then by length, and
 *   at most one per `SENTENCES_PER_RUN` sentences of the note draws.
 *
 * `blocks` are the ones the marks' `block`, `start` and `end` refer to.
 */
export function curatedMarks(
  blocks: readonly LensBlock[],
  marks: readonly PositionedMark[],
): PositionedMark[] {
  const roles = marks.filter((entry) => entry.mark.kind === "role" || entry.mark.kind === "risk");
  const order = readingOrder(blocks);
  const kept: PositionedMark[] = [...roles];
  const candidates: Candidate[] = [];

  for (const entry of marks) {
    const { mark } = entry;
    if (mark.kind === "backing") {
      if (mark.verdict === "missing" || overlapsAny(entry, roles)) kept.push(entry);
      continue;
    }
    if (mark.kind !== "meaning" || mark.certainty !== "solid" || overlapsAny(entry, roles)) continue;
    const place = order.get(`${mark.block}:${mark.start}`);
    if (place === undefined) continue;
    candidates.push({
      entry: entry as Candidate["entry"],
      order: place,
      section: blocks[mark.block]?.section ?? 0,
    });
  }

  const register = registerLabels(candidates);
  const telling = candidates
    .filter(
      ({ entry }) => LABEL_WEIGHT[entry.mark.label] > 0 && !register.has(entry.mark.label),
    )
    .sort((a, b) => a.order - b.order);
  const budget = Math.max(1, Math.floor(order.size / SENTENCES_PER_RUN));
  const chosen = runsOf(telling)
    .sort(
      (a, b) =>
        LABEL_WEIGHT[b.label] - LABEL_WEIGHT[a.label] ||
        b.members.length - a.members.length ||
        a.members[0].order - b.members[0].order,
    )
    .slice(0, budget);

  return [...kept, ...chosen.map(drawnRun)];
}
