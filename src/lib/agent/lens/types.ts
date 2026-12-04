export type LensVocabulary = "general" | "research";

export type LensLabel =
  | "claim"
  | "support"
  | "reported"
  | "concluded"
  | "assumption"
  | "hedge"
  | "commitment"
  | "recommendation"
  | "question"
  | "padding";

export type LensRole = "main" | "cornerstone" | "key_fact";

export type LensSettledBy = "vote" | "model";

/** One stretch of prose as rendered: a paragraph, list item, table cell or blockquote line. */
export interface LensBlock {
  text: string;
  sentences: LensSentence[];
}

/** Offsets are UTF-16 offsets into the block's text. */
export interface LensSentence {
  text: string;
  start: number;
  end: number;
}

export type BackingVerdict = "found" | "missing" | "unknown";

export type LensMark =
  | {
      kind: "backing";
      block: number;
      start: number;
      end: number;
      specific: string;
      verdict: BackingVerdict;
      readId: string | null;
    }
  | {
      kind: "meaning";
      block: number;
      start: number;
      end: number;
      label: LensLabel;
      certainty: "solid" | "dotted";
      settledBy?: LensSettledBy;
    }
  | {
      kind: "role";
      block: number;
      start: number;
      end: number;
      role: LensRole;
      certainty: "solid" | "dotted";
    };
