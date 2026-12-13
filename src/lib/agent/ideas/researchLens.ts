import { type EvidenceCheck, type EvidenceVerdict } from "../../../services/evidence";
import { sentencesIn } from "../lens/blocks";
import { localResearchLabels } from "../lens/meaning";
import type { LensLabel } from "../lens/types";
import { contentTerms } from "../provenance";
import { passageSearch, researchExcerpts } from "./passages";
import type { Artifact, Claim, IdeaReport, ResearchChallenge, ResearchFocus, ResearchGuide, ResearchLensReceipt, ResearchPassage, Source, WorkerReport } from "./types";
import { reviewDecision } from "./researchDecision";
import { narrowSentence } from "./researchRepair";

// A label suggests a question. It never supplies a fact or a citation verdict.
const questions: Partial<Record<LensLabel, string>> = {
  assumption: "What would have to be true here? Find an observation that could overturn that premise.",
  recommendation: "Which trade-off would reverse this recommendation? Name a measurable decision rule.",
  hedge: "What condition or uncertainty limits this statement? Preserve it when drawing a conclusion.",
  commitment: "Distinguish a promised outcome from a measured one. What evidence would show delivery?",
  claim: "Check the actor, scope and conditions against first-hand evidence. Look for an exception.",
  support: "Check what was measured, over what period and against which baseline. Can the figures be compared?",
  question: "Which part of this question can the available evidence actually answer?",
};

const priority: LensLabel[] = ["assumption", "commitment", "recommendation", "hedge", "support", "claim", "question"];
const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const premise = /\b(?:assum(?:e[sd]?|ption[s]?|ing)|presum(?:e[sd]?|ption[s]?|ing))\b/i;
const proposal = /\b(?:should|recommend(?:s|ed|ation[s]?)?|propos(?:e[sd]?|al[s]?))\b/i;

function excerpts(question: string, focus: string, sources: Source[]) {
  const search = passageSearch(question, focus);
  return sources.map(source => ({ source, ...search(source.text, source.kind === "url") }))
    .sort((a, b) => b.score - a.score)
    .map(({ source, passages }) => passages.flatMap(researchExcerpts)
      .filter(quote => quote.length >= 8 && quote.length <= 600 && source.text.includes(quote))
      .map(quote => ({ sourceId: source.id, quote })));
}

// Re-rank the full approved captures around a specific observation. In
// particular, the paragraph that qualifies it may be outside the first read.
export function alternatives(question: string, observation: string, sources: Source[], cited: ResearchPassage[]) {
  const target = contentTerms(observation);
  if (!target.size) return [];
  const seen = new Set(cited.map(q => key(q.quote)));
  const options = excerpts(question, observation, sources).flatMap(group => group.flatMap(candidate => {
    const text = key(candidate.quote);
    if (seen.has(text) || cited.some(q => key(q.quote).includes(text))) return [];
    seen.add(text);
    const shared = [...contentTerms(candidate.quote)].filter(term => target.has(term)).length;
    if (shared < Math.min(2, target.size)) return [];
    return [{ candidate, shared }];
  })).sort((a, b) => b.shared - a.shared);
  return options.slice(0, 3).map(o => o.candidate);
}

type Verify = (claims: Claim[]) => Promise<Claim[]>;

export function researchLens(question: string, signal: AbortSignal, evidence: EvidenceCheck) {
  const cache = new Map<string, LensLabel | null>();
  const conflicts = new Set<Claim>();
  const guide: ResearchGuide = { focus: [], challenges: [] };
  const receipt: ResearchLensReceipt = {
    sentences: 0, prompts: [], workerChecks: 0, additionalChecks: 0, recovered: 0, disputed: 0, replaced: [], revisions: [],
  };
  let available = true;

  async function classify(sentences: string[]) {
    const pending = [...new Set(sentences)].filter(text => !cache.has(text));
    if (!available || !pending.length) return;
    try {
      const labels = await localResearchLabels(pending, signal);
      pending.forEach((text, i) => cache.set(text, labels[i]));
      receipt.sentences += labels.length;
    } catch {
      signal.throwIfAborted();
      // The optional lens may have been removed since the panel opened.
      available = false;
    }
  }

  async function read(sources: Source[]) {
    if (!sources.length || !available) return;
    const groups = excerpts(question, "", sources).slice(0, 8).map(group =>
      group.flatMap(passage => sentencesIn(passage.quote).map(s => ({ passage, text: s.text }))));
    // Take turns between sources so one long article cannot crowd out the others.
    const rows = Array.from({ length: 24 }, (_, i) => groups.map(group => group[i]).filter(Boolean)).flat().slice(0, 24);
    await classify(rows.map(row => row.text));
    const candidates = rows.flatMap(({ passage, text }) => {
      const label = cache.get(text);
      const check = label && questions[label];
      return label && check ? [{ ...passage, check, priority: priority.indexOf(label) }] : [];
    }).sort((a, b) => a.priority - b.priority);
    const used = new Set<string>();
    const focus: ResearchFocus[] = [];
    for (const { sourceId, quote, check } of candidates) {
      if (used.has(check) || focus.some(item => item.quote === quote)) continue;
      used.add(check);
      focus.push({ sourceId, quote, check });
      if (focus.length === 4) break;
    }
    guide.focus = focus;
  }

  async function challenge(workers: WorkerReport[], sources: Source[]) {
    if (!available || !sources.length) return;
    const seen = new Set<string>();
    const leads = workers.flatMap(worker => worker.findings).filter(finding => {
      const id = key(finding.text);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0, 12);
    await classify(leads.map(f => f.text));
    if (!available) return;
    const eligible = leads.filter(f => f.citations.length === 1).slice(0, 6);
    const verdicts = new Map<string, EvidenceVerdict>();
    if (eligible.length) {
      const answers = await evidence(eligible.map(f => ({ claim: f.text, passage: f.citations[0].quote }))).catch(() => null);
      signal.throwIfAborted();
      if (answers?.length === eligible.length) {
        eligible.forEach((f, i) => verdicts.set(f.text, answers[i]));
        receipt.workerChecks = answers.length;
      }
    }
    const probes = leads.flatMap(f => {
      const label = cache.get(f.text);
      const result = verdicts.get(f.text);
      if (result === "contradicts" || result === "unknown") {
        return [{ finding: f, rank: result === "contradicts" ? 0 : 1, check: result === "contradicts"
          ? "Look for a conflict between this observation and its quote. Keep both accounts separate until reconciled."
          : "The quote may cover only part of this observation. Narrow it to what the original text establishes." }];
      }
      if (!label || !questions[label] || label === "support" || (label === "claim" && f.citations.length)) return [];
      return [{ finding: f, rank: 2 + priority.indexOf(label), check: questions[label] }];
    }).sort((a, b) => a.rank - b.rank);
    for (const { finding, check } of probes) {
      if (guide.challenges.some(item => item.check === check)) continue;
      const passages = alternatives(question, finding.text, sources, finding.citations);
      const item: ResearchChallenge = { observation: finding.text, check, passages: passages.slice(0, 2) };
      guide.challenges.push(item);
      if (guide.challenges.length === 2) break;
    }
  }

  function weakClaims(claims: Claim[]) {
    return claims.filter(c => c.status === "unsupported" && !conflicts.has(c) && c.citations.length === 1 && !c.citations[0].review?.localConflict &&
      ["partial", "unrelated", "inconclusive"].includes(c.citations[0].review?.verdict ?? "")).slice(0, 2);
  }

  async function revisit(claims: Claim[], sources: Source[], verify: Verify) {
    if (!available || !sources.length) return;
    const weak = weakClaims(claims);
    if (!weak.length) return;
    await classify(weak.map(c => c.text));
    if (!available) return;
    // Never retry disputes, failed reviewers, decisions or hypotheses as facts.
    const candidates = weak.flatMap(claim => {
      const label = cache.get(claim.text);
      if (label && label !== "claim" && label !== "support") return [];
      return alternatives(question, claim.text, sources, claim.citations).map(citation => ({ claim, citation }));
    });
    if (!candidates.length) return;
    const verdicts = await evidence(candidates.map(({ claim, citation }) => ({
      claim: claim.text, passage: citation.quote,
    }))).catch(() => null);
    signal.throwIfAborted();
    if (!verdicts || verdicts.length !== candidates.length) return;
    receipt.additionalChecks = verdicts.length;
    const targets = weak.flatMap(claim => {
      const options = candidates.flatMap((entry, i) => entry.claim === claim ? [{ ...entry, verdict: verdicts[i] }] : []);
      const option = options.find(item => item.verdict === "contradicts") ?? options.find(item => item.verdict === "supports");
      return option ? [option] : [];
    });
    if (!targets.length) return;
    const checked = await verify(targets.map(({ claim, citation }) => ({
      ...claim, status: "supported", citations: [citation],
    })));
    signal.throwIfAborted();
    targets.forEach(({ claim, verdict, citation }, i) => {
      const checkedClaim = checked[i];
      const review = checkedClaim?.citations[0]?.review;
      // Even a tentative contradiction rules out rewriting the observation
      // against its original quote. Keep the objection if the checks disagree.
      if (verdict === "contradicts" || review?.verdict === "contradicts") conflicts.add(claim);
      if (!review || review.verdict !== verdict || checkedClaim.text !== claim.text ||
        checkedClaim.citations.length !== 1 || checkedClaim.citations[0].sourceId !== citation.sourceId ||
        checkedClaim.citations[0].quote !== citation.quote) return;
      if (verdict === "supports" && checkedClaim.status === "supported") receipt.recovered++;
      else if (verdict === "contradicts" && checkedClaim.status === "disputed") receipt.disputed++;
      else return;
      const { sourceId, quote } = claim.citations[0];
      receipt.replaced.push({ claim: claim.text, previous: { sourceId, quote }, reason: claim.reason });
      claims[claims.indexOf(claim)] = { ...checkedClaim, reason: review.reason };
    });
  }

  async function narrow(report: IdeaReport, request: (prompt: string) => Promise<unknown>, verify: Verify) {
    if (!available) return;
    const targets = weakClaims(report.claims).filter(claim => {
      const label = cache.get(claim.text);
      return !label || label === "claim" || label === "support";
    });
    if (!targets.length) return;
    const revision = await narrowSentence(report, targets, signal, request, evidence, verify);
    if (revision) receipt.revisions.push(revision);
  }

  async function decide(
    artifact: Artifact, report: IdeaReport, write: (prompt: string) => Promise<unknown>, judge: (prompt: string) => Promise<unknown>,
  ) {
    if (!available) return;
    const revision = await reviewDecision(question, artifact, report, signal, async lines => {
      await classify(lines);
      return available ? cache : undefined;
    }, prompt => {
      receipt.prompts.push("Could the test pass while the decision is still wrong?");
      return write(prompt);
    }, judge);
    if (revision) receipt.decision = revision;
  }

  // A supported attribution is useful context, but must not appear alongside
  // observations when the writer appends just the supported findings.
  async function separateProposals(claims: Claim[]) {
    const candidates = claims.filter(c => c.status === "supported" && c.citations.length === 1 &&
      c.citations[0].review?.verdict === "supports" &&
      [premise, proposal].some(marker => marker.test(c.text) && marker.test(c.citations[0].quote)));
    await classify(candidates.map(c => c.citations[0].quote));
    for (const claim of candidates) {
      const quote = claim.citations[0].quote;
      const label = cache.get(quote);
      if (label === "assumption" && premise.test(quote) && premise.test(claim.text)) claim.sourceRole = "assumption";
      if (label === "recommendation" && proposal.test(quote) && proposal.test(claim.text)) claim.sourceRole = "proposal";
    }
  }

  function summary() {
    if (!receipt.sentences) return;
    const questions = [...guide.focus, ...guide.challenges].map(item => item.check);
    receipt.prompts = [...new Set([...questions, ...receipt.prompts])];
    return receipt;
  }
  return { guide, read, challenge, revisit, narrow, decide, separateProposals, summary };
}
