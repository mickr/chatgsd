import type { Transcript, Turn } from "./transcript";

/** What the decision model made of a meeting, as `agent_read_meeting` returns it: probabilities, null where unusable. */
export type MeetingKind = "decision" | "status" | "discovery" | "design" | "social";
export interface StretchRead {
  decision: number | null;
  commitment: number | null;
  risk: number | null;
  ticket: number | null;
  openQuestion: number | null;
  bearsOnNote: number | null;
  /** 0 (skip) to 3 (critical) for someone who missed the meeting. */
  importance: number | null;
}
export interface MeetingRead {
  kind: MeetingKind | null;
  worthReading: number | null;
  leftOpen: number | null;
  bearsOnNote: number | null;
  stretches: StretchRead[];
}

/** Consecutive turns read as one: turns `from` up to `to`, each sent as "Speaker: words". */
export interface Stretch {
  from: number;
  to: number;
  at: string | null;
  turns: string[];
}

/** What a meeting is asked about, as `agent_read_meeting` takes it. */
export interface MeetingContext {
  title: string;
  summary: string | null;
  stretches: Array<{ at: string | null; turns: string[] }>;
  note: { title: string; text: string } | null;
}

export type MomentTag = "decision" | "commitment" | "risk" | "ticket" | "open_question" | "note";
export const MOMENT_LABELS: Record<MomentTag, string> = {
  decision: "Decision",
  commitment: "Commitment",
  risk: "Risk",
  ticket: "Ticket",
  open_question: "Open question",
  note: "Your note",
};
export const KIND_LABELS: Record<MeetingKind, string> = {
  decision: "Planning meeting",
  status: "Status update",
  discovery: "Discovery call",
  design: "Design discussion",
  social: "Catch-up",
};

/** A stretch of the meeting worth going back to, and why. */
export interface Moment {
  from: number;
  to: number;
  at: string | null;
  tags: MomentTag[];
  importance: number;
}
export interface MeetingTake {
  kind: MeetingKind | null;
  worthReading: boolean;
  leftOpen: boolean;
  bearsOnNote: boolean;
  /** In meeting order. */
  moments: Moment[];
}

// The backend asks about a dozen stretches a call, in parallel; 48 keeps a long meeting to four calls.
const MAX_STRETCHES = 48;
const STRETCH_CHARS = 900;
// The backend refuses a stretch longer than this, or a note longer than NOTE_CHARS.
const MAX_STRETCH_CHARS = 5_000;
const NOTE_CHARS = 8_000;
const SUMMARY_CHARS = 4_000;
const TITLE_CHARS = 500;
/** How sure the model must be before the app calls something out. */
const FLAG = 0.7;
const MAX_MOMENTS = 8;

const spoken = (turn: Turn) => `${turn.speaker}: ${turn.text}`;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function pack(turns: Turn[], target: number): Stretch[] {
  const stretches: Stretch[] = [];
  let open: Stretch | null = null;
  let size = 0;
  turns.forEach((turn, index) => {
    const text = spoken(turn);
    if (!open || size + text.length > target) {
      open = { from: index, to: index, at: turn.at, turns: [] };
      stretches.push(open);
      size = 0;
    }
    // A stretch over the backend's limit keeps what fits of its last turn.
    const room = MAX_STRETCH_CHARS - size;
    if (room > 1) open.turns.push(clip(text, room));
    open.to = index + 1;
    size += Math.min(text.length, Math.max(room, 0));
  });
  return stretches;
}

/**
 * The meeting cut into at most 48 stretches of about 900 characters, longer
 * for a long meeting, so one call can ask about every part of it.
 */
export function stretchesOf(turns: Turn[]): Stretch[] {
  const total = turns.reduce((sum, turn) => sum + spoken(turn).length, 0);
  let target = Math.max(STRETCH_CHARS, Math.ceil(total / MAX_STRETCHES));
  let stretches = pack(turns, target);
  while (stretches.length > MAX_STRETCHES) {
    target = Math.ceil(target * 1.25);
    stretches = pack(turns, target);
  }
  return stretches;
}

export function meetingContext(title: string, transcript: Transcript, stretches: Stretch[], note: { title: string; content: string } | null): MeetingContext {
  return {
    title: clip(title, TITLE_CHARS),
    summary: transcript.summary ? clip(transcript.summary, SUMMARY_CHARS) : null,
    stretches: stretches.map(({ at, turns }) => ({ at, turns })),
    note: note?.content.trim() ? { title: clip(note.title, TITLE_CHARS), text: clip(note.content, NOTE_CHARS) } : null,
  };
}

// Most actionable first: the order tags show in, and what keeps a moment when there are too many.
const TAG_ANSWERS: Array<[MomentTag, keyof StretchRead]> = [
  ["decision", "decision"],
  ["commitment", "commitment"],
  ["ticket", "ticket"],
  ["risk", "risk"],
  ["open_question", "openQuestion"],
  ["note", "bearsOnNote"],
];
const flagged = (probability: number | null) => probability !== null && probability >= FLAG;
const rank = (moment: Moment) => TAG_ANSWERS.findIndex(([tag]) => tag === moment.tags[0]);

/**
 * The moments worth listing when more are flagged than fit: the most important
 * of each kind first, so a meeting full of decisions still shows its one risk,
 * then the rest, most actionable kind first.
 */
function keep(moments: Moment[]): Moment[] {
  const byImportance = [...moments].sort((a, b) => b.importance - a.importance);
  const kept = new Set<Moment>();
  for (const [tag] of TAG_ANSWERS) {
    const best = byImportance.find((moment) => !kept.has(moment) && moment.tags.includes(tag));
    if (best && kept.size < MAX_MOMENTS) kept.add(best);
  }
  for (const moment of [...byImportance].sort((a, b) => rank(a) - rank(b) || b.importance - a.importance))
    if (kept.size < MAX_MOMENTS) kept.add(moment);
  return [...kept].sort((a, b) => a.from - b.from);
}

/**
 * What the app calls out about a meeting: the meeting-wide judgments the model
 * was sure of, and the stretches it flagged.
 */
export function takeOf(read: MeetingRead, stretches: Stretch[]): MeetingTake {
  const moments = stretches.flatMap((stretch, index): Moment[] => {
    const answers = read.stretches[index];
    if (!answers) return [];
    const tags = TAG_ANSWERS.filter(([, answer]) => flagged(answers[answer])).map(([tag]) => tag);
    return tags.length ? [{ from: stretch.from, to: stretch.to, at: stretch.at, tags, importance: answers.importance ?? 0 }] : [];
  });
  return {
    kind: read.kind,
    worthReading: flagged(read.worthReading),
    leftOpen: flagged(read.leftOpen),
    bearsOnNote: flagged(read.bearsOnNote),
    moments: keep(moments),
  };
}

/** What the agent is asked to do with a moment, sent as the writer's message with its turns quoted. */
export const MOMENT_PROMPTS = {
  ticket: "Draft a ticket from this moment in the meeting: what needs doing, who owns it if anyone said, and the words it comes from. Show me the draft before creating anything.",
  note: "Bring this moment from the meeting into the note, with the words it comes from and a link back to the meeting.",
} as const;
export type MomentAction = keyof typeof MOMENT_PROMPTS;
