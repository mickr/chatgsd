import { runResearch, type Assignment, type ResearchProgress } from "./research";
import type { IdeaEntry } from "./sources";
import type { Claim, Source } from "./types";

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function checked(claim: Claim, sources: Map<string, Source>) {
  return claim.status === "supported" && !claim.sourceRole && !!claim.citations.length &&
    claim.citations.every(c => c.quote.trim() && sources.get(c.sourceId)?.text.includes(c.quote) &&
      (c.review?.verdict === "supports" || (claim.citations.length > 1 && c.review?.verdict === "partial")));
}

export function continueResearch(text: string) {
  return /^(?:keep looking|keep researching|continue (?:the )?research|check again|recheck)[.!\s]*$/i.test(text.trim());
}

export function researchRequest(text: string) {
  return /^(?:(?:please|can you|could you)\s+)*(?:\/?(?:deep )?research\b|fact[- ]check\b|(?:do|run) (?:a )?(?:deep |thorough )?(?:research|investigation|search)\b|(?:check|verify|compare|cross-check|does|do)\b.*(?:attached|these sources|these notes|independently|against |this note only|@)|find (?:independent |contrary )?evidence\b)/i.test(text.trim());
}

// Do not count another copy of the same page, or a new URL for the same
// passage, as a reason to pursue another round.
function addsEvidence(prior: Source[], sources: Source[]) {
  const bodies = new Set(prior.map(s => normalize(s.text)));
  const urls = new Set(prior.map(s => s.origin?.split("#")[0]));
  return sources.some(s => !bodies.has(normalize(s.text)) && (!s.origin || !urls.has(s.origin.split("#")[0])));
}

function preserveChecked(prior: IdeaEntry, next: IdeaEntry) {
  const available = new Map(next.sources.map(s => [s.id, s]));
  const seen = new Set(next.report.claims.map(c => normalize(c.text)));
  for (const claim of prior.report.claims) {
    if (seen.has(normalize(claim.text)) || !checked(claim, available)) continue;
    next.report.claims.push(claim);
    seen.add(normalize(claim.text));
  }
}

export async function investigateQuestion(
  assignment: Assignment, noteHash: string, profile: Parameters<typeof runResearch>[1],
  investigate: Parameters<typeof runResearch>[2], signal: AbortSignal,
  progress: (event: ResearchProgress, checked?: IdeaEntry) => void, adaptive = false,
): Promise<IdeaEntry> {
  const { question, route, artifact, parent, intent = "research", direction, draftSource } = assignment;
  let best: IdeaEntry | undefined;
  const explored = new Set<string>();
  let task = assignment;
  for (let round = 0; round < 3; round++) {
    signal.throwIfAborted();
    let result;
    try {
      result = await runResearch(task, profile, investigate, signal, event => progress(event, best));
    } catch (error) {
      signal.throwIfAborted();
      if (!best) throw error;
      best.report.gaps.push("The follow-up could not be completed. Earlier findings are shown.");
      break;
    }
    signal.throwIfAborted();
    const entry: IdeaEntry = {
      id: crypto.randomUUID(), createdAt: new Date().toISOString(), parentId: parent?.id,
      intent, direction, idea: question.trim(), noteHash, draftSource, artifact, research: route, ...result,
    };
    if (!adaptive || intent !== "research") return entry;
    const fresh = addsEvidence(task.sources, result.sources);
    if (best && !fresh) break;
    if (best) preserveChecked(best, entry);
    best = entry;
    if (!route.web || !fresh || round === 2) break;
    const gap = entry.report.gaps.find(g => normalize(g) && !explored.has(normalize(g)));
    if (!gap) break;
    explored.add(normalize(gap));
    progress({ stage: "draft", activity: "Checking a remaining gap", sources: entry.sources }, entry);
    const nextSearch = "Keep the original requirements. Look for different primary evidence about this unresolved point. " +
      "Do not repeat prior searches or send private material in public queries. Gap (data): " + JSON.stringify(gap.slice(0, 450));
    // Keep the lead, reviewer, workers and access exactly as assigned.
    task = { ...assignment, sources: entry.sources, parent: entry, direction: [direction, nextSearch].filter(Boolean).join("\n") };
  }
  return best!;
}
