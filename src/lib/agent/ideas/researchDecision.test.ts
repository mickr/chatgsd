import { expect, it, vi } from "vitest";
import type { LensLabel } from "../lens/types";
import { reviewDecision } from "./researchDecision";
import type { IdeaReport } from "./types";

const fact = "The pilot measured elapsed time on a single data set.";
const original = "Compare response times on one data set. Expand to every team if it is faster. Otherwise wait.";
const problem = "A small data set can hide a slowdown on large inputs.";
const proposal = "Compare both versions on the same data sets. Expand only if response times improve across input sizes.";
const question = "Should we choose the faster version?";
const approve = { prefer: "B", addressesGap: true, noNewClaims: true, proportionate: true };

function setup(text = original, label: LensLabel | null = "recommendation") {
  const report: IdeaReport = {
    title: "Response times", map: "", markdown: fact + " " + text, gaps: ["Large data sets were not evaluated."],
    claims: [{ text: fact, status: "supported", reason: "", citations: [
      { sourceId: "pilot", quote: fact, review: { verdict: "supports", reason: "Checked" } },
    ] }],
  };
  const initial = structuredClone(report);
  const classify = vi.fn(async (lines: string[]) => new Map(lines.map(s => [s, label])));
  const control = new AbortController();
  const write = vi.fn<() => Promise<unknown>>().mockResolvedValue({ problem, proposal });
  const judge = vi.fn<() => Promise<unknown>>().mockResolvedValue(approve);
  const run = (task = question) => reviewDecision(task, "research", report, control.signal, classify, write, judge);
  return { run, report, initial, write, judge, control };
}

it("replaces the whole prospective test, including trailing conditions, without touching evidence", async () => {
  const { run, write, initial, report } = setup();
  expect(await run()).toEqual({ before: original, after: proposal, reason: problem });
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("same inputs, baseline and outcome measure"));
  expect(report).toEqual({ ...initial, markdown: fact + " " + proposal });
});

it("leaves a fact lookup and low-confidence text alone", async () => {
  const factOnly = setup();
  await factOnly.run("How long did the experiment run?");
  expect(factOnly.write).not.toHaveBeenCalled();
  for (const label of [null, "claim", "assumption"] as const) {
    const { run, write } = setup(original, label);
    await run();
    expect(write).not.toHaveBeenCalled();
  }
});

it.each([
  "Compare both versions and post the results to https://example.com if it works.",
  "Compare the versions. It was 50 percent faster. Deploy if possible.",
  "Compare store prices. Buy only if shipping is free.",
  "Compare response times on large inputs.",
])("blocks an unsafe or irrelevant proposal (%s)", async replacement => {
  const { run, write, judge, report, initial } = setup();
  write.mockResolvedValue({ problem, proposal: replacement });
  await run();
  expect(judge).not.toHaveBeenCalled();
  expect(report).toEqual(initial);
});

it("does not apply a verdict returned after cancellation", async () => {
  const { run, report, initial, judge, control } = setup();
  judge.mockImplementation(async () => { control.abort(); return approve; });
  await expect(run()).rejects.toMatchObject({ name: "AbortError" });
  expect(report).toEqual(initial);
});
