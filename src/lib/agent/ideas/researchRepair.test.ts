import { expect, it, vi } from "vitest";
import type { EvidenceCheck } from "../../../services/evidence";
import { narrowSentence } from "./researchRepair";
import type { Claim, IdeaReport } from "./types";

const draft = "The pilot only tested two teams using a single format, leaving other formats unverified.";
const quote = "A pilot with two teams processed 50 records from a single format.";
const issue = "The quote doesn't say the teams were tested.";
const check = "Test another format before expansion.";

function example(markdown = "Wait for more data. " + draft + " " + check) {
  const target: Claim = {
    text: "The pilot tested two teams with a single format.",
    status: "unsupported", reason: issue, test: check,
    citations: [{ sourceId: "pilot", quote, review: { verdict: "inconclusive", reason: issue } }],
  };
  const report: IdeaReport = { title: "Rollout", markdown, map: "", gaps: [], claims: [target] };
  const original = structuredClone(report);
  const controller = new AbortController();
  const request = vi.fn<() => Promise<unknown>>().mockResolvedValue({ sentence: quote });
  const evidence = vi.fn<EvidenceCheck>().mockResolvedValue(["supports"]);
  const verify = vi.fn(async (claims: Claim[]): Promise<Claim[]> => claims.map(claim => ({
    ...claim, citations: claim.citations.map(q => ({ ...q, review: { verdict: "supports", reason: "Confirmed." } })),
  })));
  const run = () => narrowSentence(report, [target], controller.signal, request, evidence, verify);
  return { report, original, controller, request, evidence, verify, run };
}

it("narrows the draft and its claim together, preserving the writer's proposed test", async () => {
  const { report, request, evidence, verify, run } = example();
  expect(await run()).toEqual({ before: draft, after: quote, reason: issue });
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(quote));
  expect(evidence).toHaveBeenCalledExactlyOnceWith([{ claim: quote, passage: quote }]);
  expect(verify).toHaveBeenCalledExactlyOnceWith([{ text: quote, reason: "", status: "supported", citations: [{ sourceId: "pilot", quote }] }]);
  expect(report.markdown).toBe("Wait for more data. " + quote + " " + check);
  expect(report.claims[0]).toMatchObject({ text: quote, test: check, reason: "Confirmed.", status: "supported" });
});

it.each([
  "Deploy. " + quote,
  "All teams processed 50 records from a single format.",
  "A pilot with two teams processed 500 records from a single format.",
  "A pilot with two teams processed [50](https://example.org) records.",
  "The pilot should have assessed two teams using a single format.",
])("rejects unsafe changes before asking for a verdict (%s)", async sentence => {
  const { request, report, original, evidence, verify, run } = example();
  request.mockResolvedValue({ sentence });
  await run();
  expect(evidence).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(report).toEqual(original);
});

it.each(["evidence", "reviewer", "quote", "source"] as const)("keeps the objection on a mismatched %s", async mismatch => {
  const { report, original, evidence, verify, run } = example();
  if (mismatch === "evidence") evidence.mockResolvedValue(["unknown"]);
  else verify.mockImplementation(async ([claim]) => [{ ...claim, citations: [{
    sourceId: mismatch === "source" ? "second" : "pilot", quote: mismatch === "quote" ? "Different." : quote,
    review: { verdict: mismatch === "reviewer" ? "partial" : "supports", reason: "Second opinion." },
  }] }]);
  await run();
  expect(verify).toHaveBeenCalledTimes(mismatch === "evidence" ? 0 : 1);
  expect(report).toEqual(original);
});

it("never rewrites a conditional decision that shares words with a weak claim", async () => {
  const { request, report, original, run } = example("If the pilot tested two teams with a single format, test the other teams.");
  await run();
  expect(request).not.toHaveBeenCalled();
  expect(report).toEqual(original);
});

it("keeps an objection when two draft sentences match equally well", async () => {
  const { request, report, original, run } = example(draft + " " + draft);
  await run();
  expect(request).not.toHaveBeenCalled();
  expect(report).toEqual(original);
});

it("drops an otherwise valid response if stopped during verification", async () => {
  const { controller, report, original, verify, run } = example();
  verify.mockImplementation(async claims => { controller.abort(); return claims; });
  await expect(run()).rejects.toMatchObject({ name: "AbortError" });
  expect(report).toEqual(original);
});
