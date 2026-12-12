export type IdeaIntent = "explore" | "connect" | "develop" | "challenge" | "verify" | "defend" | "revisit";
export type Artifact = "design" | "brief" | "decision" | "experiment" | "presentation" | "plan" | "review";
export interface Source {
  id: string;
  kind: "paste" | "url" | "pdf" | "note" | "project" | "service";
  title: string;
  text: string;
  origin?: string;
  capturedAt: string;
  truncated?: boolean;
  startLine?: number;
  endLine?: number;
}
export interface CitationReview {
  verdict: "supports" | "partial" | "contradicts" | "unrelated" | "inconclusive" | "unchecked";
  reason: string;
}
export interface Claim {
  text: string;
  status: "supported" | "disputed" | "hypothesis" | "unsupported" | "decision";
  reason: string;
  citations: { sourceId: string; quote: string; review?: CitationReview }[];
  test?: string;
}
export interface IdeaReport {
  title: string;
  map: string;
  markdown: string;
  claims: Claim[];
  gaps: string[];
}
export interface IdeaInput {
  intent: IdeaIntent;
  artifact: Artifact;
  idea: string;
  sources: Source[];
  previous?: IdeaReport;
  direction?: string;
  question?: string;
  currentNote?: string;
  changes?: string[];
  web: boolean;
}
export interface InvestigationReply {
  text: string;
  sources: Source[];
  failures: string[];
}
export type Investigate = (prompt: string, signal: AbortSignal, citationReview?: boolean) => Promise<InvestigationReply>;
export type IdeaStage = "draft" | "check" | "revise" | "verify";
export interface IdeaProgress {
  stage: IdeaStage;
  preview?: IdeaReport;
  sources?: Source[];
}
