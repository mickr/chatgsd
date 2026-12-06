import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { digest } from "./grade.mjs";
import { promptFor, roles } from "../provider.mjs";
import { settleRole } from "../votes.mjs";
import { sentencesIn } from "../../../src/lib/agent/lens/blocks.ts";

const [directory, output] = process.argv.slice(2);
assert(directory && output, "Usage: probe-main.mjs <PERSUADE sample directory> <new output.json>");
const source = JSON.parse(readFileSync(resolve(directory, "source.json")));
const bytes = readFileSync(resolve(directory, "train-sample.json"));
assert.equal(digest(bytes), source.sha256);
const documents = JSON.parse(bytes).sort((a, b) => a.id.localeCompare(b.id));
const candidates = documents.map((doc) => ({ ...doc, sentences: sentencesIn(doc.text) }))
  .filter((doc) => doc.sentences.length >= 5 && doc.sentences.length <= 150 && doc.sentences.every((sentence) => sentence.text.length <= 600));
assert(candidates.length >= 4, "Need four complete documents within the app's limits");
const sample = candidates.slice(0, 4);
const system = promptFor("roles"), records = [], responses = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const response = await originalFetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Gateway HTTP ${response.status}; public probe stopped`);
  const body = await response.clone().json();
  assert(body.model && body.usage && body.finish_reason === "stop", "Missing complete inference telemetry");
  responses.push({ model: body.model, usage: body.usage });
  return response;
};
try {
  for (const doc of sample) {
    const runs = [];
    for (let repeat = 0; repeat < 3; repeat++) {
      runs.push(await roles(doc.sentences.map((sentence) => sentence.text), system));
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    const voted = doc.sentences.map((_, index) => settleRole(runs.map((run) => run[index])));
    const mains = voted.flatMap((role, index) => role === "main" ? [{ index, votes: runs.filter((run) => ["main", "cornerstone", "key_fact"].includes(run[index])).length }] : []);
    mains.sort((a, b) => b.votes - a.votes || a.index - b.index);
    const kept = mains.slice(0, 2).map(({ index }) => index);
    const offsets = [0];
    let units = 0, points = 0;
    for (const character of doc.text) { units += character.length; points++; offsets[units] = points; }
    const stance = doc.spans.filter((span) => ["Position", "Concluding Statement"].includes(span.label));
    const expected = doc.sentences.map((sentence) => {
      const start = offsets[sentence.start], end = offsets[sentence.end];
      assert(Number.isInteger(start) && Number.isInteger(end));
      const overlap = stance.reduce((sum, span) => sum + Math.max(0, Math.min(end, span.end) - Math.max(start, span.start)), 0);
      return overlap >= (end - start) / 2;
    });
    records.push({ id: doc.id, sentences: doc.sentences.map((sentence) => sentence.text), expected, selected: kept, runs });
  }
} finally { globalThis.fetch = originalFetch; }
assert.equal(responses.length, 12);
const selected = records.reduce((sum, row) => sum + row.selected.length, 0);
const correct = records.reduce((sum, row) => sum + row.selected.filter((index) => row.expected[index]).length, 0);
const result = { diagnostic_only: true, source_sha256: source.sha256, prompt_sha256: digest(system),
  criterion: "A main-tagged sentence overlaps human Position or Concluding Statement spans by at least half its characters; this is stance alignment, not a general main-idea correctness judgment.",
  documents: records.length, calls: responses.length, selected, correct, precision: selected ? correct / selected : 0,
  notes_with_supported_main: records.filter((row) => row.selected.some((index) => row.expected[index])).length,
  responses, records };
writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ documents: result.documents, calls: result.calls, selected, correct, stance_alignment_precision: result.precision, notes_with_supported_main: result.notes_with_supported_main, diagnostic_only: true }));
