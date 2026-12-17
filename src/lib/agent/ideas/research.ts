import type { useAgent } from "../../../context/AgentContext";
import { isLocalResearchModel, isPiResearchModel } from "../../../services/agent";
import { checkEvidence, evidenceModelStatus, type EvidenceCheck, type EvidenceVerdict } from "../../../services/evidence";
import { reviewCitations } from "./citationReview";
import { researchLens } from "./researchLens";
import { checkMeasures } from "./researchMeasures";
import type { WorkspaceProfile } from "../workspaceProfile";
import { changedPassages, completeReads, type IdeaEntry } from "./sources";
import type { Artifact, Claim, IdeaProgress, InvestigationActivity, ResearchAssignment, ResearchRoute, Source } from "./types";
import { runSwarm, swarmProblem, type WorkerState } from "./swarm";
import { ask, runIdea } from "./workflow";

export interface Assignment {
  question: string;
  intent?: IdeaEntry["intent"];
  draftSource?: IdeaEntry["draftSource"];
  reviewOf?: IdeaEntry;
  artifact: Artifact;
  route: ResearchAssignment;
  sources: Source[];
  parent?: IdeaEntry;
  direction?: string;
  localLens?: boolean;
}

export interface ResearchProgress extends IdeaProgress {
  activity?: string;
  local?: boolean;
  workers?: WorkerState[];
  lens?: "read" | "challenge" | "revisit" | "narrow" | "decision";
}

// A summary can contain information from any earlier source, including one it never cited.
export function canContinue(prior: IdeaEntry, sources: Source[]) {
  return prior.sources.every(old =>
    sources.some(item => item.id === old.id && item.kind === old.kind && item.origin === old.origin && item.text === old.text));
}

export async function runResearch(
  { question, artifact, route, sources, parent, direction, localLens, intent = "research", reviewOf }: Assignment,
  profile: WorkspaceProfile,
  investigate: ReturnType<typeof useAgent>["investigate"],
  signal: AbortSignal,
  progress: (event: ResearchProgress) => void,
) {
  signal.throwIfAborted();
  const web = profile.research && route.web;
  if (route.web && !web) throw new Error("Web access changed. Review this assignment.");
  if (!question.trim() || !route.researcher || !route.reviewer) throw new Error("Choose a question and both models.");
  if ([route.researcher, route.reviewer].some(isPiResearchModel)) throw new Error("Pi is available for swarm workers only.");
  const workers = route.workers ?? [];
  const problem = swarmProblem(workers, web, !!sources.length);
  if (problem) throw new Error(problem);
  if (web && (workers.length ? workers.every(w => isLocalResearchModel(w.model)) : isLocalResearchModel(route.researcher))) {
    throw new Error("Local models only read attached sources.");
  }
  if (!web && !sources.length && intent === "research") throw new Error("Attach a source or enable web research.");
  if (sources.some(s => s.kind === "service" || (s.kind === "project" && !profile.projects))) {
    throw new Error("A source is outside this assignment.");
  }
  if ([parent, reviewOf].some(entry => entry && !canContinue(entry, sources))) throw new Error("A source changed. Start a new question with the current selection.");
  if ((await changedPassages(sources, profile)).length) throw new Error("A local source changed. Remove it and attach the latest copy.");
  signal.throwIfAborted();
  const reads = new Map(sources.map(s => [s.origin ?? s.id, s]));
  let team: WorkerState[] | undefined;
  const show = (event: ResearchProgress) => progress(team ? { ...event, workers: team } : event);
  async function dispatch(prompt: string, target: ResearchRoute, activity?: InvestigationActivity, review = false) {
    signal.throwIfAborted();
    const reply = await investigate(prompt, signal, (name, source) => {
      if (review || signal.aborted) return;
      if (target.web && source?.kind === "url") reads.set(source.origin ?? source.id, source);
      if (activity) activity(name, source);
      else show({ stage: "draft", activity: name, sources: [...reads.values()] });
    }, review, target);
    signal.throwIfAborted();
    // Keep the raw reviewer reply so the citation check can reject unexpected tool output.
    if (review || !reply.sources.length) return reply;
    if (!target.web || reply.sources.some(s => s.kind !== "url")) throw new Error("Unexpected access outside the research assignment.");
    return { ...reply, sources: await completeReads(reply.sources, sources, profile, target.web, signal) };
  }
  let installed: Promise<boolean> | undefined;
  const hasEvidence = () => installed ??= evidenceModelStatus().then(status => status.installed);
  // Keep exact checks only for this assignment. Several workers can independently
  // submit the same observation, and the lead may reuse it verbatim.
  const verdicts = new Map<string, EvidenceVerdict>();
  const check: EvidenceCheck = async pairs => {
    signal.throwIfAborted();
    if (!(await hasEvidence())) return null;
    const keys = pairs.map(pair => JSON.stringify([pair.claim, pair.passage]));
    const pending = new Map(pairs.flatMap((pair, i) => verdicts.has(keys[i]) ? [] : [[keys[i], pair] as const]));
    if (pending.size) {
      const results = await checkEvidence(profile.token, [...pending.values()], signal);
      signal.throwIfAborted();
      if (results.length !== pending.size) throw new Error("Incomplete local evidence check.");
      [...pending.keys()].forEach((key, i) => verdicts.set(key, results[i]));
    }
    return keys.map(key => verdicts.get(key)!);
  };
  const lens = localLens ? researchLens(question, signal, check) : undefined;
  if (lens && sources.length) {
    show({ stage: "draft", lens: "read", sources });
    await lens.read(sources);
  }
  const swarm = workers.length ? await runSwarm({
    workers, lead: route.researcher, question: [question.trim(), direction].filter(Boolean).join("\n"), artifact,
    sources, web, signal, dispatch, focus: lens?.guide.focus,
    progress: states => {
      team = states;
      show({ stage: "draft", sources: [...reads.values()] });
    },
  }) : undefined;
  signal.throwIfAborted();
  if (lens && swarm) {
    show({ stage: "draft", lens: "challenge", sources: swarm.sources });
    if (swarm.sources.length > sources.length) await lens.read(swarm.sources);
    await lens.challenge(swarm.reports, swarm.sources);
    signal.throwIfAborted();
  }
  const leadWeb = !swarm && web;
  const result = await runIdea({
    reviewQuestion: route.researcher === route.reviewer ? question : undefined,
    idea: question.trim(), artifact, direction, intent, web: leadWeb, assigned: true,
    previousQuestion: intent === "research" && parent?.idea !== question ? parent?.idea : undefined,
    sources: swarm?.sources ?? sources, previous: (reviewOf ?? parent)?.report,
    question: reviewOf ? parent?.report.markdown : undefined, workers: swarm?.reports, guide: lens?.guide,
  }, (prompt, _abort, review) => dispatch(prompt,
    { model: review ? route.reviewer : route.researcher, web: !review && leadWeb }, undefined, review),
  signal, event => show({ ...event, sources: event.sources ?? swarm?.sources }), async pairs => {
    signal.throwIfAborted();
    if (!(await hasEvidence())) return null;
    show({ stage: "verify", sources: [...reads.values()], local: true });
    return check(pairs);
  });
  signal.throwIfAborted();
  if (lens) {
    // Only local roles can be called back for new evidence or a narrower draft.
    // A hosted role receives its checks inside its original prompt.
    if (isLocalResearchModel(route.reviewer)) {
      const localRequest = async (prompt: string, role: "writer" | "judge" | "citation") => {
        const model = role === "writer" ? route.researcher : route.reviewer;
        const review = role === "citation";
        const reply = await ask(text => dispatch(text, { model, web: false }, undefined, review),
          prompt, signal, review).catch(() => undefined);
        signal.throwIfAborted();
        if (!reply || reply.sources.length || reply.failures.length) return;
        return reply.value;
      };
      const verify = (candidates: Claim[]) => {
        show({ stage: "verify", sources: result.sources, lens: "revisit" });
        return reviewCitations(candidates, result.sources, prompt => localRequest(prompt, "citation"), undefined, route.researcher === route.reviewer ? question : undefined);
      };
      await lens.revisit(result.report.claims, result.sources, verify);
      signal.throwIfAborted();
      if (isLocalResearchModel(route.researcher) && await hasEvidence().catch(() => false)) {
        signal.throwIfAborted();
        await lens.narrow(result.report, prompt => {
          show({ stage: "revise", sources: result.sources, lens: "narrow" });
          return localRequest(prompt, "writer");
        }, verify).catch(() => { signal.throwIfAborted(); });
        await lens.decide(artifact, result.report, prompt => {
          show({ stage: "revise", sources: result.sources, lens: "decision" });
          return localRequest(prompt, "writer");
        }, prompt => localRequest(prompt, "judge")).catch(() => { signal.throwIfAborted(); });
      }
      signal.throwIfAborted();
    }
    await lens.separateProposals(result.report.claims);
    signal.throwIfAborted();
    const summary = lens.summary();
    if (summary) result.report.lens = summary;
  }
  checkMeasures(result.report);
  if (swarm) {
    result.report.workers = swarm.reports;
    for (const [index, worker] of swarm.reports.entries()) {
      if (worker.failed) result.report.gaps.push("Worker " + (index + 1) + " did not finish. " + worker.task);
    }
  }
  if (intent === "research" && !result.report.claims.some(c => c.citations.length)) {
    result.report.gaps.unshift("No citation matched the supplied or opened passages. Treat this draft as unverified.");
  }
  return result;
}
