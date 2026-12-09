import type { LensMark, WriterLabel } from "./types";

/** Everything a lens card can be about: a label, the writer's own pick, or a checked figure. */
export type GuideKey = WriterLabel | "picked" | "missing" | "unknown" | "found";

/** The colour family a card is tinted with, one per `--lens-color-*` variable. */
export type GuideTone =
  | "main"
  | "cornerstone"
  | "key_fact"
  | "picked"
  | "caution"
  | "action"
  | "claim"
  | "fact"
  | "padding"
  | "missing";

export interface GuideEntry {
  title: string;
  tone: GuideTone;
  /** What the label says about a line. */
  means: string;
  /** What the writer can do about a line with it. */
  ask: string;
  /** A short line that would get it. */
  example: string;
}

export const LENS_GUIDE: Record<GuideKey, GuideEntry> = {
  main: {
    title: "Main point",
    tone: "main",
    means: "The one line the rest of the note exists to say. If a reader kept a single sentence, it should be this one.",
    ask: "Put it near the top, or make sure the opening gets to it fast.",
    example: "We should move checkout to the new ledger service this quarter.",
  },
  cornerstone: {
    title: "Cornerstone",
    tone: "cornerstone",
    means: "A line the main point stands on. Take it away and the argument falls over.",
    ask: "Back it with a source or a number. A careful reader tests this line first.",
    example: "The legacy ledger can't handle the holiday peak.",
  },
  key_fact: {
    title: "Key fact",
    tone: "key_fact",
    means: "A fact the argument needs. Not the point itself, but the point is weaker without it.",
    ask: "Keep it specific: a figure, a date or a name.",
    example: "Latency spiked three times last month, peaking at 4.2 s.",
  },
  risk: {
    title: "Risk",
    tone: "caution",
    means: "A problem or exposure the note raises and doesn't resolve.",
    ask: "Give it an owner or a mitigation, or say plainly that it's accepted.",
    example: "Nobody has tested the rollback path under load.",
  },
  recommendation: {
    title: "Recommendation",
    tone: "action",
    means: "Advice about what someone should do.",
    ask: "Make it actionable: who does it, and by when. If it's the point of the note, move it up.",
    example: "We should pause the migration until the audit lands.",
  },
  commitment: {
    title: "Commitment",
    tone: "action",
    means: "Someone has agreed to do something.",
    ask: "Check it has an owner and a date, so it can be followed up.",
    example: "Ana will send the migration plan by Friday.",
  },
  question: {
    title: "Open question",
    tone: "caution",
    means: "Something the note asks or leaves unanswered.",
    ask: "Answer it, give it to someone, or say it's deliberately open. An open question beside a decision weakens the decision.",
    example: "Do we need sign-off from finance before cutover?",
  },
  assumption: {
    title: "Assumption",
    tone: "claim",
    means: "Something taken as true without being argued or sourced.",
    ask: "Check it holds. If the argument rests on it, say why it's safe.",
    example: "Customers won't notice a second of extra latency.",
  },
  hedge: {
    title: "Hedge",
    tone: "caution",
    means: "A statement softened with maybe, probably, might or seems.",
    ask: "Keep the hedge if the doubt is real. If it isn't, commit to the claim.",
    example: "This could possibly reduce churn somewhat.",
  },
  padding: {
    title: "Padding",
    tone: "padding",
    means: "Words that take up room without adding meaning: restating, warming up, or announcing what comes next.",
    ask: "Cut it. Padding is most of what makes writing read as AI-generated, and the next sentence usually stands on its own.",
    example: "It's worth noting that there are several factors to consider here.",
  },
  claim: {
    title: "Claim",
    tone: "claim",
    means: "A judgement or position the writer is asserting.",
    ask: "Make sure something nearby supports it.",
    example: "Pricing drove the retention lift.",
  },
  support: {
    title: "Supporting fact",
    tone: "fact",
    means: "A fact offered as evidence for something else in the note.",
    ask: "Nothing to fix. Check it sits next to the claim it backs.",
    example: "Retention rose from 71% to 78% after the change.",
  },
  reported: {
    title: "Reported",
    tone: "fact",
    means: "A finding attributed to a source rather than to the writer.",
    ask: "Keep the attribution clear, so readers know whose finding it is.",
    example: "Gartner puts the market at $4B by 2027.",
  },
  concluded: {
    title: "Conclusion",
    tone: "claim",
    means: "What the document itself concludes from its evidence.",
    ask: "Check the evidence before it actually gets there.",
    example: "The trial shows the new flow halves support tickets.",
  },
  picked: {
    title: "Your pick",
    tone: "picked",
    means: "A line you said matters that the lens left unmarked.",
    ask: "Nothing to do. The lens learns from it on the next training run.",
    example: "",
  },
  missing: {
    title: "Unbacked figure",
    tone: "missing",
    means: "A figure or specific that isn't in anything the agent read from your connected services.",
    ask: "Check it against its source before you share the note.",
    example: "",
  },
  unknown: {
    title: "Unchecked figure",
    tone: "caution",
    means: "A figure the lens couldn't check, because a read was cut off at the recording limit.",
    ask: "Check it by hand, or ask the agent to read the source again.",
    example: "",
  },
  found: {
    title: "Matched figure",
    tone: "fact",
    means: "Found in what the agent read from your connected services.",
    ask: "Nothing to do.",
    example: "",
  },
};

export interface LabelGroup {
  title: string;
  blurb: string;
  labels: readonly WriterLabel[];
}

/** The labels a writer can give a line, grouped as the guide and the label picker show them. */
export const LABEL_GROUPS: readonly LabelGroup[] = [
  {
    title: "What carries the note",
    blurb: "Read across the whole note. These are the lines a reader can't skip.",
    labels: ["main", "cornerstone", "key_fact", "risk"],
  },
  {
    title: "What asks something of you",
    blurb: "Drawn when every pass agrees. Each one is a small job.",
    labels: ["recommendation", "commitment", "question", "assumption", "hedge", "padding"],
  },
  {
    title: "What a line is",
    blurb: "Counted in the summary but not drawn. They show the shape of the note.",
    labels: ["claim", "support", "reported", "concluded"],
  },
];

/** The guide entry a mark's card is about. */
export function guideKey(mark: LensMark): GuideKey {
  switch (mark.kind) {
    case "backing":
      return mark.verdict;
    case "role":
      return mark.role;
    case "risk":
      return "risk";
    case "meaning":
      return mark.label;
  }
}
