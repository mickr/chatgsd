import type { ResponseMode } from "../inlineDecision";
import type { MapSection } from "./map";
import type { LensMark } from "./types";

export interface LensCardAction {
  id: string;
  label: string;
  variant: "primary" | "secondary";
  /** The sidebar response mode to guide the run, or undefined for an open multi-step workflow. */
  mode?: ResponseMode;
  /** Attach the card's span as `attachedSelection` (default true); false runs across the whole note. */
  attachSelection?: boolean;
  /** User-facing instruction shown in the sidebar and wrapped with `inlineAgentPrompt`. */
  instruction: string;
}

export interface CardActionInput {
  mark: LensMark | null;
  secondaryMark?: LensMark | null;
  /** The sentence or multi-line run text covered by the mark. */
  passageText: string;
  /** 0-based sentence index in the note. */
  place: number;
}

export interface RiskItem {
  section: string | null;
  text: string;
}

const READ_ONLY_MODES = new Set<ResponseMode>(["discuss", "suggest", "research", "review"]);

/** Whether a card action leaves an edit/clarification request open in the co-editing loop. */
export function leavesModeOpen(mode?: ResponseMode): boolean {
  return !mode || !READ_ONLY_MODES.has(mode);
}

function riskActions(quote: string): LensCardAction[] {
  return [
    {
      id: "address-risk",
      label: "Address risk",
      variant: "primary",
      mode: "interview",
      instruction:
        `Address this risk: "${quote}"\n\n` +
        "Check the note for existing context, ask me how to handle it (add a concrete mitigation and owner here, state plainly that it is accepted and why, or draft a follow-up ticket if a service is connected), and update the passage.",
    },
    {
      id: "check-risk-covered",
      label: "Check if covered",
      variant: "secondary",
      mode: "discuss",
      instruction: `Check whether this risk is already mitigated or resolved elsewhere in this note, other notes, or linked projects, and tell me what remains open: "${quote}"`,
    },
  ];
}

/**
 * Label-specific sidebar actions for a reading-lens card, turning each label's
 * static guidance into 1–2 concrete collaborations with the AI sidebar.
 * `missing` figures keep their dedicated `Check it` flow on the card.
 */
export function cardActions({ mark, secondaryMark, passageText, place }: CardActionInput): LensCardAction[] {
  if (!mark) return [];
  const quote = passageText.trim();
  if (!quote) return [];

  if (mark.kind === "backing") {
    if (mark.verdict === "unknown") {
      return [
        {
          id: "recheck-figure",
          label: "Re-check source",
          variant: "primary",
          mode: "discuss",
          instruction: `Read the full source passage around "${mark.specific}" and check whether it matches: "${quote}"`,
        },
      ];
    }
    return [];
  }

  if (mark.kind === "risk") {
    return riskActions(quote);
  }

  if (mark.kind === "role") {
    const actions: LensCardAction[] = [];
    if (mark.role === "main") {
      if (place >= 2) {
        actions.push({
          id: "lead-with-main",
          label: "Lead with this",
          variant: "primary",
          mode: "lead",
          attachSelection: false,
          instruction: `Restructure the note so the opening leads directly with this main point: "${quote}"`,
        });
      } else {
        actions.push({
          id: "stress-test-main",
          label: "Stress-test point",
          variant: "secondary",
          mode: "discuss",
          instruction: `Check whether the rest of the note backs up this main point and flag the biggest gap or counterargument: "${quote}"`,
        });
      }
    } else if (mark.role === "cornerstone") {
      actions.push(
        {
          id: "find-backing",
          label: "Find backing",
          variant: "primary",
          mode: "research",
          instruction: `Find evidence, figures, or sources across connected services, notes, linked projects, or the web to back or test this cornerstone: "${quote}"`,
        },
        {
          id: "strengthen-cornerstone",
          label: "Strengthen",
          variant: "secondary",
          mode: "suggest",
          instruction: `Suggest a sharper, better-supported version of this cornerstone using facts already in the note or workspace: "${quote}"`,
        },
      );
    } else if (mark.role === "key_fact") {
      actions.push({
        id: "verify-fact",
        label: "Verify fact",
        variant: "primary",
        mode: "research",
        instruction: `Verify the specifics in this key fact against connected services, notes, linked projects, or web sources: "${quote}"`,
      });
    }

    if (secondaryMark?.kind === "risk") {
      actions.push({
        id: "address-risk",
        label: "Address risk",
        variant: actions.length ? "secondary" : "primary",
        mode: "interview",
        instruction: riskActions(quote)[0].instruction,
      });
    }
    return actions;
  }

  switch (mark.label) {
    case "assumption":
      return [
        {
          id: "check-assumption",
          label: "Check assumption",
          variant: "primary",
          mode: "research",
          instruction: `Check whether this assumption holds against our notes, linked projects, connected services, or web sources: "${quote}"`,
        },
        {
          id: "state-why-safe",
          label: "State why it holds",
          variant: "secondary",
          mode: "interview",
          instruction: `Ask me why this assumption is safe (or what condition it rests on), then fold that explanation into the passage.`,
        },
      ];
    case "question":
      return [
        {
          id: "answer-question",
          label: "Answer from context",
          variant: "primary",
          mode: "discuss",
          instruction: `Search this note, other notes, linked projects, and connected services for an answer to this open question before asking me: "${quote}"`,
        },
        {
          id: "resolve-question",
          label: "Resolve in note",
          variant: "secondary",
          mode: "interview",
          instruction: `Help me settle this open question (answer it, assign an owner, or mark it deliberately open) and update the passage.`,
        },
      ];
    case "hedge":
      return [
        {
          id: "commit-claim",
          label: "Commit to claim",
          variant: "primary",
          mode: "edit",
          instruction: "Remove the vague hedge and state this claim directly in my voice, keeping any real scope, condition, date, or number intact.",
        },
        {
          id: "name-doubt",
          label: "Name the doubt",
          variant: "secondary",
          mode: "interview",
          instruction: "Ask me what is genuinely uncertain here, then replace the hedge with the specific condition or uncertainty.",
        },
      ];
    case "padding":
      return [
        {
          id: "tighten-padding",
          label: "Tighten",
          variant: "primary",
          mode: "tighten",
          instruction: "Cut the padding in this passage so it gets straight to the point without losing any fact or required term.",
        },
      ];
    case "commitment":
      return [
        {
          id: "pin-commitment",
          label: "Add owner & date",
          variant: "primary",
          mode: "interview",
          instruction: "Check whether this commitment names a clear owner, deliverable, and date; ask me for anything missing and tighten the line in place.",
        },
      ];
    case "recommendation":
      return [
        {
          id: "make-actionable",
          label: "Make actionable",
          variant: "primary",
          mode: "interview",
          instruction: "Turn this recommendation into a concrete action by asking who owns it, what the deliverable is, and by when, then rewrite it in place.",
        },
      ];
    case "claim":
    case "concluded":
      return [
        {
          id: "find-support",
          label: "Check support",
          variant: "secondary",
          mode: "discuss",
          instruction: `Check whether the note backs up this conclusion and point out what evidence would strengthen it: "${quote}"`,
        },
      ];
    default:
      return [];
  }
}

export function workThroughRisksLabel(count: number): string {
  return count === 1 ? "Work through 1 risk" : `Work through ${count} risks`;
}

/** Extracts every standing risk finding from `sections`, carrying its section heading. */
export function risksInMap(sections: readonly MapSection[]): RiskItem[] {
  const items: RiskItem[] = [];
  for (const section of sections) {
    const heading = section.heading?.text ?? null;
    for (const finding of section.findings) {
      if (!finding.kinds.includes("risk")) continue;
      const text = finding.text.trim();
      if (text) items.push({ section: heading, text });
    }
  }
  return items;
}

/** Builds the user-facing sidebar instruction to triage and resolve every open risk in one pass. */
export function workThroughRisksInstruction(risks: readonly RiskItem[]): string {
  const header =
    risks.length === 1
      ? "Work through the open risk in this note:"
      : `Work through the ${risks.length} open risks in this note:`;
  const list = risks
    .map((item, i) => `${i + 1}. ${item.section ? `[${item.section}] ` : ""}${item.text}`)
    .join("\n");
  return [
    header,
    list,
    "",
    "Read the full note with read_document first (and check other notes or linked projects if relevant) to see whether any of these are already mitigated elsewhere. Briefly note any that are already covered, then call ask_user once with one question per genuinely open risk (for example: add a concrete mitigation/owner, state that it is accepted, or leave as-is), proposing specific mitigations where the note implies them. Once I answer, apply all chosen updates cleanly in one edit_document call.",
  ].join("\n");
}
