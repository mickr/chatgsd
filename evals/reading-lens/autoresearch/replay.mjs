import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { digest, grade, validateCase } from "../ratchet/grade.mjs";
import { settleRole } from "../votes.mjs";
import { keeps } from "../filter.mjs";

const ROOT = new URL("../../../", import.meta.url);
const DATA = resolve(homedir(), ".local/share/chatgsd-evals");
const DRAWN = new Set(["main", "cornerstone", "key_fact"]);
const ALLOWED = new Set([...DRAWN, "supporting", null, "-"]);

export function scoreCounts({ tp, fp, positives, unknown, important, important_drawn, drawn_sentences, trials }) {
  const ratio = (a, b) => b ? 100 * a / b : 0;
  return {
    wanted_f1: ratio(2 * tp, tp + fp + positives),
    wanted_precision: ratio(tp, tp + fp),
    wanted_recall: ratio(tp, positives),
    important_recall: ratio(important_drawn, important),
    judged_coverage: ratio(tp + fp, tp + fp + unknown),
    marks_per_note: trials ? drawn_sentences / trials : 0,
    trials,
  };
}

export function replay(value, runs) {
  validateCase(value);
  assert.equal(runs.length, 5, "Expected five frozen runs per note");
  for (const run of runs) {
    assert.equal(run.length, value.sentences.length, "Run sentence count changed");
    assert(run.every((role) => ALLOWED.has(role)), "Unknown role in saved run");
  }
  const results = [];
  for (let a = 0; a < 3; a++) for (let b = a + 1; b < 4; b++) for (let c = b + 1; c < 5; c++) {
    const selected = [runs[a], runs[b], runs[c]];
    const roles = value.sentences.map((_, i) => settleRole(selected.map((run) => run[i])));
    const mains = roles.flatMap((role, i) => role === "main" ? [{ i, votes: selected.filter((run) => DRAWN.has(run[i])).length }] : []);
    mains.sort((a, b) => b.votes - a.votes || a.i - b.i);
    for (const { i } of mains.slice(2)) roles[i] = null;
    const drawn = roles.map((role, i) => Boolean(role) && (!value.notes || keeps(value.sentences[i], i, value.sentences.length, value.reader)));
    results.push(grade(value, drawn));
  }
  return results;
}

function frozen(path, sha256) {
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), sha256, `Frozen input changed: ${path}`);
  return JSON.parse(bytes);
}

function main() {
  const manifest = JSON.parse(readFileSync(new URL("inputs.json", import.meta.url)));
  const readerPrompt = readFileSync(resolve(DATA, manifest.reader_source.path), "utf8");
  assert.equal(digest(readerPrompt), manifest.reader_source.sha256, "Historical reader source changed");
  const reader = readerPrompt.match(/^The reader is (.+), who wrote the document\./m)?.[1];
  assert(reader, "Historical experiment reader is missing");
  for (const [path, hash] of Object.entries(manifest.prompts)) {
    assert.equal(digest(readFileSync(new URL(path, ROOT))), hash, "Prompt changed: offline replay cannot evaluate new prompts");
  }
  assert.equal(manifest.cases.length, 18);
  assert.equal(new Set(manifest.cases.map((row) => row.id)).size, 18);
  assert.equal(new Set(manifest.cases.map((row) => row.group)).size, 18);
  const totals = { train: {}, historical_test: {} };
  const counts = { train: 0, historical_test: 0 };
  for (const entry of manifest.cases) {
    assert(Object.hasOwn(totals, entry.split), "Unknown split");
    const value = frozen(resolve(DATA, entry.case), entry.case_sha256);
    assert.equal(value.id, entry.id);
    assert.equal(value.kind, "wanted");
    assert.equal(value.reader, reader, "Case reader differs from the historical experiment");
    const saved = frozen(resolve(DATA, entry.runs), entry.runs_sha256);
    assert.deepEqual(saved.sentences, value.sentences, "Saved runs do not match the rated sentences");
    const results = replay(value, saved.roleRuns);
    counts[entry.split]++;
    for (const result of results) {
      const total = totals[entry.split];
      for (const key of ["tp", "fp", "positives", "unknown", "important", "important_drawn", "drawn_sentences"]) total[key] = (total[key] ?? 0) + result[key];
      total.trials = (total.trials ?? 0) + 1;
    }
  }
  assert.deepEqual(counts, { train: 11, historical_test: 7 });
  console.log("Offline role replay; historical writer judgments, not unseen-note or main-role accuracy. No live inference.");
  for (const [split, total] of Object.entries(totals)) {
    assert.equal(total.trials, counts[split] * 10);
    for (const [metric, value] of Object.entries(scoreCounts(total))) {
      assert(Number.isFinite(value));
      console.log(`METRIC ${split}_${metric}=${value.toFixed(6)}`);
    }
  }
  console.log("METRIC errors=0");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
