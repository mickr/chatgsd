import assert from "node:assert/strict";
import { test } from "vitest";
import { readFileSync } from "node:fs";
import { filterFor } from "../filter.mjs";
import { digest, displayedRoles, freezeCase, gradeMain, roleCases, summarize, validateRoleReceipt } from "./main.mjs";

const sentences = ["Keep the current system.", "Latency fell last week.", "An unjudged observation remains here.", "Costs stayed constant this month.", "The next review is Friday."];
const input = { id: "example", split: "tuning", sentences, notes: false, reader: "Ana", expect: [
  { has: "Keep the current", is: ["main", "cornerstone"] },
  { has: "Latency fell", is: ["key_fact", "cornerstone"] },
] };
const repeat = (marks) => Array.from({ length: 3 }, () => [...marks]);
const grade = (marks, data = input) => gradeMain(data, repeat(marks));

test("a supporting fact tagged main is wrong, not partial role credit", () => {
  const result = grade([null, "main", null, null, null]);
  assert.equal(result.selected[0].judgment, "incorrect");
  const summary = summarize([result]);
  assert.equal(summary.precision, 0);
  assert.equal(summary.conservativePrecision, 0);
  assert.equal(summary.judgedCoverage, 1);
  assert.equal(summary.mainBearingNoteRecall, 0);
});

test("abstention has undefined precision and misses a main-bearing note", () => {
  const summary = summarize([grade(Array(5).fill(null))]);
  assert.equal(summary.displayed, 0);
  assert.equal(summary.precision, null);
  assert.equal(summary.conservativePrecision, null);
  assert.equal(summary.judgedCoverage, null);
  assert.equal(summary.mainBearingNotes, 1);
  assert.equal(summary.mainBearingNoteRecall, 0);
});

test("sparse gold leaves unmatched main unknown and reports conservative precision", () => {
  const result = grade(["main", null, "main", null, null]);
  assert.deepEqual(result.selected.map((row) => row.judgment), ["correct", "unjudged"]);
  const summary = summarize([result]);
  assert.equal(summary.precision, 1);
  assert.equal(summary.conservativePrecision, 0.5);
  assert.equal(summary.judgedCoverage, 0.5);
  assert.equal(summary.mainBearingNoteRecall, 1);
});

test("an explicitly accepted alternative main recovers the note", () => {
  const data = { ...input, expect: [...input.expect, { has: "Costs stayed", is: ["main", "key_fact"] }] };
  const result = grade([null, null, null, "main", null], data);
  assert.equal(result.selected[0].judgment, "correct");
  assert.equal(result.recovered, true);
});

test("main cap ranks all drawn-role votes, then sentence order", () => {
  const rows = displayedRoles(input, [
    ["main", "main", "main", "main", null],
    ["main", "main", "main", "main", null],
    [null, "key_fact", "main", null, null],
  ]);
  assert.deepEqual(rows.map((row) => row.role), [null, "main", "main", null, null]);
  assert.deepEqual(rows.map((row) => row.agreeing), [0, 3, 3, 0, 0]);
});

test("split role votes fall back to cornerstone, not main", () => {
  const result = gradeMain(input, [
    ["main", null, null, null, null],
    ["key_fact", null, null, null, null],
    ["cornerstone", null, null, null, null],
  ]);
  assert.deepEqual(result.selected, []);
});

test("list filter uses the frozen reader after the cap, without refilling", () => {
  const data = { ...input, notes: true };
  const keep = (text, place, size, reader) => reader === "Ana" && place !== 0;
  const result = gradeMain(data, repeat(["main", "main", "main", null, null]), keep);
  assert.deepEqual(result.selected.map((row) => row.index), [1]);
  assert.deepEqual(gradeMain({ ...data, reader: "Bea" }, repeat(["main", "main", "main", null, null]), keep).selected, []);
  assert.throws(() => gradeMain(data, repeat(Array(5).fill(null))), /frozen display filter/);
});

test("the shipped filter reproduces its stored parity expectations", () => {
  const weights = JSON.parse(readFileSync(new URL("../../../src-tauri/src/agent/lens_filter.json", import.meta.url), "utf8"));
  const keep = filterFor(weights);
  for (const row of weights.parity) {
    assert.equal(keep(row.sentence, row.place, row.size, row.reader), row.probability >= weights.keep_at);
  }
});

test("malformed or incomplete model runs cannot produce scores", () => {
  for (const runs of [[], repeat(["main"]), repeat(["bogus", null, null, null, null]), repeat(Array(5)), [Array(5).fill(null), Array(5).fill(null)]]) {
    assert.throws(() => gradeMain(input, runs), /complete, valid/);
  }
});

test("gold that matches zero or multiple sentences fails instead of grading", () => {
  assert.throws(() => grade(Array(5).fill(null), { ...input, expect: [{ has: "absent", is: "main" }] }), /exactly one/);
  assert.throws(() => grade(Array(5).fill(null), { ...input, expect: [{ has: ".", is: "main" }] }), /exactly one/);
});

test("frozen inputs retain full text and prompt digests across serialization", () => {
  const args = { id: "example", split: "tuning", markdown: sentences.join("\n\n"), reader: "Ana", system: "Find the main idea.", expect: input.expect };
  const frozen = freezeCase(args);
  assert.equal(frozen.textDigest, digest(args.markdown));
  assert.equal(frozen.promptDigest, digest(args.system));
  assert.deepEqual(JSON.parse(JSON.stringify(frozen)), frozen);
  assert.notEqual(freezeCase({ ...args, reader: "Bea" }).caseDigest, frozen.caseDigest);
  assert.notEqual(freezeCase({ ...args, system: "Different prompt." }).caseDigest, frozen.caseDigest);
});

test("case selection parses tuning gold and does not return Holdout content", () => {
  const config = 'tests:\n  - description: "Roles · example"\n    vars:\n      task: roles\n      doc: example.md\n      expect:\n        - { has: "Keep the current", is: ["main", "cornerstone"], need: true }\n  - description: "Holdout · Roles · sealed"\n    vars:\n      task: roles\n      doc: sealed.md\n      expect:\n        - unsupported sealed gold\n';
  assert.deepEqual(roleCases(config, "tuning"), [{ id: "Roles · example", doc: "example.md", split: "tuning", expect: [{ has: "Keep the current", is: ["main", "cornerstone"] }] }]);
  assert.throws(() => roleCases(config, "all"), /explicitly/);
});

test("raw receipt validation rejects rows the app parser would silently drop", () => {
  const receipt = (body) => ({ model: "fixture", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop", ...body });
  for (const rows of [[{ n: 0, role: "main" }], [{ n: 6, role: "main" }], [{ n: 1, role: "bogus" }]]) {
    assert.throws(() => validateRoleReceipt(receipt({ content: JSON.stringify({ roles: rows }) }), 5), /role receipt/);
  }
  assert.throws(() => validateRoleReceipt(receipt({ content: "{}" }), 5), /roles array/);
  assert.throws(() => validateRoleReceipt(receipt({ choices: [{ finish_reason: "length", message: { content: '{"roles":[]}' } }] }), 5, true), /finish normally/);
  assert.throws(() => validateRoleReceipt(receipt({ finish_reason: "length", content: '{"roles":[]}' }), 5), /finish normally/);
  assert.throws(() => validateRoleReceipt({ content: '{"roles":[]}' }, 5), /model or usage/);
  assert.deepEqual(validateRoleReceipt(receipt({ content: '{"roles":[]}' }), 5), { content: '{"roles":[]}', duplicateRows: 0 });
  const duplicateContent = '{"roles":[{"n":1,"role":"main"},{"n":1,"role":"cornerstone"}]}';
  assert.deepEqual(validateRoleReceipt(receipt({ content: duplicateContent }), 5), { content: duplicateContent, duplicateRows: 1 });
});

test("the existing tuning config freezes without reading Holdout note files", async () => {
  const { noteFor, rolesPromptFor } = await import("../provider.mjs");
  const config = readFileSync(new URL("../promptfooconfig.yaml", import.meta.url), "utf8");
  const cases = roleCases(config, "tuning");
  assert.ok(cases.length > 0);
  for (const row of cases) {
    const markdown = noteFor(row.doc);
    const frozen = freezeCase({ ...row, markdown, system: rolesPromptFor(markdown), reader: process.env.LENS_READER ?? "" });
    assert.equal(summarize([gradeMain(frozen, repeat(Array(frozen.sentences.length).fill(null)), () => true)]).mainBearingNoteRecall, 0);
  }
});
