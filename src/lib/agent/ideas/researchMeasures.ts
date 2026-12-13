import { sentenceSpans } from "../lens/blocks";
import type { Claim, IdeaReport } from "./types";

const qualified = /\b(?:if|unless|should|would|could|might|not|never|no|target|goal|propos\w*|expect\w*|assum\w*|forecast\w*|denied|rejected|falsely|disputed|hypothetical)\b|n['’]t\b/i;

// "90% of a task" and "90% of tasks" can get the same entailment verdict.
// Deliberately do not stem the first word or assume two synonyms count alike.
function measures(text: string) {
  const pattern = /(?:\b(?:roughly|about|around|approximately|nearly|over|under|up to|at least|at most|more than|less than)\s+|[~≈])?(?<![\d.,])(\d+(?:\.\d+)?)\s*(?:%|per\s*cent)\s+of\s+(?:(?:the|a|an)\s+)?([\p{L}][\p{L}-]*)/giu;
  return [...text.matchAll(pattern)].map(m => ({
    value: Number(m[1]), unit: m[2].toLowerCase(), text: m[0], start: m.index!,
  }));
}

type Measure = ReturnType<typeof measures>[number];

function disagreement(items: Measure[], evidence: Measure[]) {
  for (const item of items) {
    const sameValue = evidence.filter(e => e.value === item.value);
    if (sameValue.length && !sameValue.some(e => e.unit === item.unit)) {
      return 'Check what the percentage counts. The draft says “' + item.text + '”. The source says “' + sameValue[0].text + '”.';
    }
  }
}

function verifiedPhrase(claim: Claim) {
  if (claim.status !== "supported" || claim.sourceRole || claim.citations.length !== 1) return [];
  const [{ quote, review }] = claim.citations;
  if (review?.verdict !== "supports" || qualified.test(claim.text) || qualified.test(quote)) return [];
  const [item, second] = measures(claim.text);
  if (!item || second) return [];
  const phrase = claim.text.slice(item.start).replace(/\.$/, "");
  // Only use the actual contiguous measurement with its original qualifier.
  if (phrase.length > 140 || !quote.includes(phrase) || /[<>\[\]*#_\x60|\r\n]|https?:|[.!?]\s/i.test(phrase)) return [];
  if (!measures(quote).some(m => m.text === item.text && quote.startsWith(phrase, m.start))) return [];
  return [{ ...item, phrase, sourceId: claim.citations[0].sourceId }];
}

export function checkMeasures(report: IdeaReport) {
  const { claims, markdown } = report;
  for (const claim of claims) {
    if (claim.status !== "supported" || claim.sourceRole) continue;
    const reason = disagreement(measures(claim.text), claim.citations.flatMap(q => measures(q.quote)));
    if (!reason) continue;
    claim.status = "unsupported";
    claim.reason = reason;
    claim.citations = claim.citations.map(q => ({ ...q, review: { verdict: "inconclusive", reason } }));
  }
  const quoted = claims.flatMap(c => c.citations.flatMap(q => measures(q.quote)));
  if (!quoted.length) return;
  const verified = claims.flatMap(verifiedPhrase);
  for (const { start, end } of sentenceSpans(markdown)) {
    const before = markdown.slice(start, end);
    const items = measures(before);
    const reason = disagreement(items, quoted);
    if (!reason) continue;
    const options = items.map(m => verified.filter(v => v.value === m.value));
    const unambiguous = options.every(([one, other], i) => {
      if (!one || other || quoted.some(q => q.value === one.value && q.unit !== one.unit)) return false;
      // Shared digits alone are insufficient. We can restore a missing modifier
      // or a changed plural only when the subject occurs in the original phrase.
      const noun = items[i].unit.replace(/s$/, "");
      return one.phrase.toLowerCase().split(/\s+/).some(word => word.replace(/s$/, "") === noun);
    });
    // An exact quotation of an already reviewed measurement needs no new model
    // assertion. Leave ambiguous, conditional and mixed-content sentences alone.
    if (report.lens && !report.lens.revisions.length && before.length <= 320 && items.length <= 2 &&
      unambiguous && items.length === before.match(/\d+(?:\.\d+)?/g)?.length &&
      !qualified.test(before) && !/[\n\r<>\[\]*#_\x60|?]|\b(?:but|however|despite|although)\b/i.test(before)) {
      const section = options.map(([m]) => '“' + m.phrase + '”').join(" and ");
      const sources = new Set(options.map(([m]) => m.sourceId));
      const after = (sources.size === 1 ? "The source reports " : "The sources report ") + section + ".";
      report.markdown = markdown.slice(0, start) + after + markdown.slice(end);
      report.lens.revisions.push({ before, after, reason });
      continue;
    }
    if (!claims.some(c => c.status === "unsupported" && c.reason === reason)) {
      claims.push({ text: before, status: "unsupported", reason, citations: [] });
    }
  }
}
