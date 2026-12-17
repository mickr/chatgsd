export type IdeaIntent = "explore" | "connect" | "develop" | "challenge" | "verify" | "defend" | "revisit" | "research";
export type Artifact = "design" | "brief" | "decision" | "experiment" | "presentation" | "plan" | "review" | "research";
export interface ResearchWorker {
  model: string;
  task: string;
}
export interface WorkerFinding {
  text: string;
  citations: { sourceId: string; quote: string }[];
}
export interface WorkerReport extends ResearchWorker {
  web: boolean;
  findings: WorkerFinding[];
  gaps: string[];
  failed?: boolean;
  searches?: number;
}
export interface ResearchPassage { sourceId: string; quote: string }
export interface ResearchFocus extends ResearchPassage { check: string }
export interface ResearchChallenge {
  observation: string;
  check: string;
  passages: ResearchPassage[];
}
export interface ResearchGuide {
  focus: ResearchFocus[];
  challenges: ResearchChallenge[];
}
export interface ResearchLensReceipt {
  sentences: number;
  prompts: string[];
  workerChecks: number;
  additionalChecks: number;
  recovered: number;
  disputed: number;
  replaced: { claim: string; previous: ResearchPassage; reason: string }[];
  revisions: { before: string; after: string; reason: string }[];
  decision?: { before: string; after: string; reason: string };
}
export interface ResearchAssignment {
  researcher: string;
  reviewer: string;
  web: boolean;
  workers?: ResearchWorker[];
}
export interface ResearchRoute { model: string; web: boolean; swarmId?: string; piSources?: string[] }
export type InvestigationActivity = (name: string, source?: Source) => void;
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
  localConflict?: true;
}
export interface Claim {
  text: string;
  status: "supported" | "disputed" | "hypothesis" | "unsupported" | "decision";
  /** The quote establishes what was assumed or proposed, not what happened. */
  sourceRole?: "assumption" | "proposal";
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
  workers?: WorkerReport[];
  lens?: ResearchLensReceipt;
}
export interface IdeaInput {
  intent: IdeaIntent;
  /** Chat runs are restricted to the sources and tools in their assignment. */
  assigned?: boolean;
  artifact: Artifact;
  idea: string;
  sources: Source[];
  previous?: IdeaReport;
  previousQuestion?: string;
  direction?: string;
  question?: string;
  currentNote?: string;
  changes?: string[];
  web: boolean;
  workers?: WorkerReport[];
  guide?: ResearchGuide;
  /** A separate model only receives claims and cited passages. */
  reviewQuestion?: string;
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
