import { expect, it } from "vitest";
import { gradeRisks, parseRisks, riskMetrics, voteRisks, freezeRiskRun } from "./risk.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sentences = ["The replica can lose writes during failover.", "The replacement passed every restore check."];
it("anchors each selected risk to its own sentence", () => {
  expect(parseRisks(JSON.stringify({ risks: [{ n: 1, evidence: "lose writes" }] }), sentences)).toEqual([true, false]);
  expect(parseRisks('{"risks":[]}', sentences)).toEqual([false, false]);
});
it("refuses schema echoes, out-of-range indexes, duplicates and invented evidence", () => {
  for (const risks of [[{ n: "number", evidence: "text" }], [{ n: 0, evidence: "lose writes" }], [{ n: 3, evidence: "writes" }],
    [{ n: 2, evidence: "lose writes" }], [{ n: 1, evidence: "" }], [{ n: 1, evidence: "lose writes" }, { n: 1, evidence: "failover" }]]) {
    expect(() => parseRisks(JSON.stringify({ risks }), sentences)).toThrow();
  }
  expect(() => parseRisks('{"risks":"none"}', sentences)).toThrow();
});
it("requires two independent risk votes, not one mention", () => {
  expect(voteRisks([[true, false], [false, true], [true, false]])).toEqual([true, false]);
  expect(() => voteRisks([[true], [true]])).toThrow();
  expect(() => voteRisks([[true], [true, false], [true]])).toThrow();
});
it("separates false risk tags and unknown judgments without partial credit", () => {
  const counts = gradeRisks([{ accept: [true] }, { accept: [false] }, { accept: [] }, { accept: [true] }], [true, true, true, false]);
  expect(counts).toEqual({ tp: 1, fp: 1, unknown: 1, positives: 2, selected: 3 });
  expect(riskMetrics(counts)).toMatchObject({ precision: 0.5, conservativePrecision: 1 / 3, recall: 0.5, judgedCoverage: 2 / 3 });
});
it("does not award perfect precision to silence", () => {
  expect(riskMetrics(gradeRisks([{ accept: [true] }], [false]))).toMatchObject({ precision: null, conservativePrecision: null, recall: 0, judgedCoverage: null });
});
it("rejects contradictory or incomplete judgments and malformed selections", () => {
  expect(() => gradeRisks([{ accept: [true, false] }], [true])).toThrow();
  expect(() => gradeRisks([{ accept: [true] }], [])).toThrow();
  expect(() => gradeRisks([{ accept: [true] }], [1])).toThrow();
});
it("resumes only the original frozen inputs and prompt without overwriting evidence", () => {
  const directory = mkdtempSync(join(tmpdir(), "lens-risk-"));
  const out = join(directory, "run");
  try {
    const inputs = { cases: [{ id: "document-a" }] };
    freezeRiskRun(out, inputs, Buffer.from("Read this document."), false);
    freezeRiskRun(out, inputs, Buffer.from("Read this document."), true);
    expect(() => freezeRiskRun(out, { cases: [] }, Buffer.from("Read this document."), true)).toThrow("changed risk inputs");
    expect(() => freezeRiskRun(out, inputs, Buffer.from("Different instructions."), true)).toThrow("changed risk prompt");
    expect(() => freezeRiskRun(out, inputs, Buffer.from("Read this document."), false)).toThrow();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
it("tolerates one rejected response only when both remaining passes support the risk", () => {
  expect(voteRisks([null, [true, false], [true, true]])).toEqual([true, false]);
  expect(voteRisks([[true], null, [false]])).toEqual([false]);
  expect(() => voteRisks([null, null, [true]])).toThrow("at least two valid passes");
});
