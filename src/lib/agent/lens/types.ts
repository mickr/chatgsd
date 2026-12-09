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

/** A role the lens itself gives a line. */
export type LensModelRole = "main" | "cornerstone" | "key_fact";

/** A role mark's role: the lens's, or `picked`, a line the writer marked that the lens did not. */
export type LensRole = LensModelRole | "picked";

/** A label the writer gives a line from a selection or a card: a role, a risk, or what the line is doing. */
export type WriterLabel = LensModelRole | LensLabel | "risk";

export type LensSettledBy = "vote" | "model";

/** One stretch of prose as rendered: a paragraph, list item, table cell or blockquote line. */
export interface LensBlock {
  text: string;
  sentences: LensSentence[];
  /** The block sits in a list item. */
  listed?: boolean;
  /** Which stretch of the note between headings or rules the block sits in, counted from 0. */
  section?: number;
}

export interface LensHeading {
  before: number;
  level: number;
  text: string;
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
      /**
       * Set when the mark stands for a run of adjacent sentences sharing the
       * label: how many, the mark then spanning from the first to the last.
       */
      run?: number;
      /** The writer gave the line this label; it draws over anything the lens made of the line. */
      writer?: true;
    }
  | {
      kind: "risk";
      block: number;
      start: number;
      end: number;
      certainty: "solid" | "dotted";
      writer?: true;
    }
  | {
      kind: "role";
      block: number;
      start: number;
      end: number;
      role: LensRole;
      certainty: "solid" | "dotted";
      writer?: true;
    };

/** A mark placed in the document as it is drawn. */
export interface PositionedMark {
  from: number;
  to: number;
  mark: LensMark;
}
