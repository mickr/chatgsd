import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { digest, grade } from "../ratchet/grade.mjs";
import { scoreCounts } from "./replay.mjs";
import { select } from "./select.mjs";

const root = resolve(homedir(), ".local/share/chatgsd-evals");
const manifest = JSON.parse(readFileSync(new URL("inputs.json", import.meta.url)));
const input = JSON.parse(readFileSync(new URL("student-inputs.json", import.meta.url)));
const bytes = readFileSync(resolve(root, input.path));
assert.equal(digest(bytes), input.sha256, "Cached student scores changed");
const predictions = JSON.parse(bytes);
assert.deepEqual(Object.keys(predictions).sort(), manifest.cases.map((entry) => entry.id).sort());
const limit = Number(process.argv[2] ?? 3);
const totals = { train: {}, historical_test: {} };
for (const entry of manifest.cases) {
  const data = readFileSync(resolve(root, entry.case));
  assert.equal(digest(data), entry.case_sha256);
  const value = JSON.parse(data), prediction = predictions[entry.id];
  assert.equal(digest(JSON.stringify(value.sentences)), prediction.sentences_sha256, "Student sentence ordering changed");
  assert.equal(prediction.scores.length, value.sentences.length);
  const result = grade(value, select(prediction.scores, limit));
  const total = totals[entry.split];
  assert(total, "Unknown split");
  for (const key of ["tp", "fp", "positives", "unknown", "important", "important_drawn", "drawn_sentences"]) total[key] = (total[key] ?? 0) + result[key];
  total.trials = (total.trials ?? 0) + 1;
}
assert.equal(totals.train.trials, 11);
assert.equal(totals.historical_test.trials, 7);
console.log("Cached routed student importance scores, not a deployed role classifier or new-document evaluation.");
for (const [split, counts] of Object.entries(totals)) {
  for (const [key, value] of Object.entries(scoreCounts(counts))) console.log(`METRIC ${split}_${key}=${value.toFixed(6)}`);
  console.log(`METRIC ${split}_precision_unknown_as_wrong=${(100 * counts.tp / counts.drawn_sentences).toFixed(6)}`);
}
console.log("METRIC errors=0");
