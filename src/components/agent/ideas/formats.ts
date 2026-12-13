import type { Artifact } from "../../../lib/agent/ideas/types";

export const formats: Record<Artifact, string> = {
  research: "Research brief",
  design: "Technical design", brief: "Executive brief", decision: "Decision record", experiment: "Experiment",
  presentation: "Slide outline", plan: "Implementation plan", review: "Review brief",
};
