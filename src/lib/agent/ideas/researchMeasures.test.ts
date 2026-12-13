import { expect, it } from "vitest";
import { checkMeasures } from "./researchMeasures";
import type { Claim, IdeaReport } from "./types";

const first = "The vendor prepares roughly 80% of the investigation work in advance.";
const second = "The vendor finishes roughly 90% of the investigation before a review.";
const wrong = "The vendor prepares 80% of work and finishes 90% of investigations.";

function observation(text: string): Claim {
  return { text, status: "supported", reason: "Matched", citations: [{
    sourceId: text === first ? "one" : "two", quote: text, review: { verdict: "supports", reason: "Matched" },
  }] };
}

function report(text: string, claims = [observation(first), observation(second)]): IdeaReport {
  return {
    title: "Study", markdown: text, claims, map: "", gaps: [],
    lens: { sentences: 2, prompts: [], workerChecks: 0, additionalChecks: 0, recovered: 0, disputed: 0, replaced: [], revisions: [] },
  };
}

it("checks prose separately and recovers the original qualified measurements without rewriting the decision", () => {
  const draft = report("Wait. " + wrong + " Compare matched cases.");
  const claims = structuredClone(draft.claims);
  checkMeasures(draft);
  expect(draft.markdown).toBe("Wait. The sources report “roughly 80% of the investigation work in advance” and “roughly 90% of the investigation before a review”. Compare matched cases.");
  expect(draft.claims).toEqual(claims);
  expect(draft.lens?.revisions).toMatchObject([{ before: wrong, reason: expect.stringContaining("percentage counts") }]);
});

it("withholds support when the reviewer accepts a change from the share of each case to a share of cases", () => {
  const claim = observation(second);
  claim.text = "The vendor finishes 90% of investigations.";
  claim.citations.push({ ...claim.citations[0], sourceId: "mirror" });
  const draft = report(claim.text, [claim]);
  checkMeasures(draft);
  expect(draft.claims).toHaveLength(1);
  expect(claim.status).toBe("unsupported");
  expect(claim.citations.every(q => q.review?.verdict === "inconclusive")).toBe(true);
  expect(draft.lens?.revisions).toEqual([]);
});

it("leaves matching quantities intact including decimals and changes to the percent symbol", () => {
  const draft = report("It saves 8.2 percent of tickets.", [observation("It saves 8.2% of the tickets.")]);
  const original = structuredClone(draft);
  checkMeasures(draft);
  expect(draft).toEqual(original);
});

it.each([
  ["We finish 90% of tickets.", second],
  ["We do not finish 90% of investigations.", second],
  ["We finish 90% of investigations.", "It is disputed that the vendor finishes roughly 90% of the investigation before a review."],
])("never rewrites unrelated, negative or disputed wording (%s)", (text, source) => {
  const draft = report(text, [observation(source)]);
  checkMeasures(draft);
  expect(draft.markdown).toBe(text);
  expect(draft.lens?.revisions).toEqual([]);
});

it.each(["conflict", "ambiguous", "condition", "qualifier", "unreviewed"] as const)("never substitutes the wrong quote (%s)", mode => {
  const text = (mode === "condition" ? "If successful, " : "") + "We finish 90% of investigations.";
  const draft = report(text);
  if (mode === "ambiguous") draft.claims.push(observation("We finish 90% of cases after a review."));
  if (mode === "conflict") draft.claims[1].status = "disputed";
  if (mode === "qualifier") draft.claims[1].text = second.replace("roughly ", "");
  if (mode === "unreviewed") delete draft.claims[1].citations[0].review;
  checkMeasures(draft);
  expect(draft.markdown).toBe(text);
  expect(draft.lens?.revisions).toEqual([]);
  expect(draft.claims[draft.claims.length - 1].status).toBe("unsupported");
});
