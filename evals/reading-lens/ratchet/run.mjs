import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { labels, roles, promptFor } from "../provider.mjs";
import { settleLabel, settleRole } from "../votes.mjs";
import { keeps } from "../filter.mjs";
import { curatedMarks } from "../../../src/lib/agent/lens/curate.ts";
import { evaluateSlot, loadCase, TelemetryError } from "./grade.mjs";

let nextRequestAt = 0;

async function threePasses(run) {
  const results = await Promise.allSettled(Array.from({ length: 3 }, run));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return results.map((result) => result.value);
}

export async function infer(sentences, kind, { notes = false, reader = "" } = {}) {
  const responses = [], trace = [];
  const originalFetch = globalThis.fetch;
  const deadline = Date.now() + 90000;
  // One trial owns this hook. The runner is deliberately serial.
  globalThis.fetch = async (url, options) => {
    const startsAt = Math.max(Date.now(), nextRequestAt);
    nextRequestAt = startsAt + 800;
    const wait = startsAt - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Case wall-clock deadline exceeded");
    const response = await originalFetch(url, { ...options, signal: AbortSignal.timeout(remaining) });
    if (!response.ok) throw new Error(`Gateway HTTP ${response.status}; no retry scored as success`);
    const reply = await response.clone().json();
    responses.push(reply);
    const request = JSON.parse(options.body);
    trace.push({ role: "system", content: request.system }, ...request.messages, { role: "assistant", content: reply.content ?? "" });
    // Fail before spending the rest of a trial on a gateway without required telemetry.
    if (!reply.model || !reply.usage) throw new TelemetryError("Gateway omitted served model or token usage");
    return response;
  };
  try {
    const identity = reader ? `The reader is ${reader}, who wrote the document. A sentence that names them means the reader.` : "The reader wrote the document.";
    const system = notes ? promptFor("notes").replace("{reader}", identity) : promptFor("roles");
    const roleRuns = await threePasses(() => roles(sentences, system));
    const settledRoles = sentences.map((_, i) => settleRole(roleRuns.map((run) => run[i])));
    const mains = settledRoles.map((role, i) => ({ role, i, votes: roleRuns.filter((run) => ["main", "cornerstone", "key_fact"].includes(run[i])).length })).filter((r) => r.role === "main").sort((a, b) => b.votes - a.votes || a.i - b.i);
    for (const row of mains.slice(2)) settledRoles[row.i] = null;
    if (kind === "roles" || kind === "wanted") {
      return { drawn: settledRoles.map((role, i) => Boolean(role) && (!notes || keeps(sentences[i], i, sentences.length, reader))), responses, trace };
    }

    const labelRuns = await threePasses(() => labels(sentences, promptFor("general")));
    const blocks = sentences.map((text) => ({ text, section: 0, sentences: [{ text, start: 0, end: text.length }] }));
    const marks = [];
    let offset = 0;
    for (let i = 0; i < sentences.length; i++) {
      const position = { from: offset, to: offset + sentences[i].length };
      const base = { block: i, start: 0, end: sentences[i].length };
      if (settledRoles[i]) marks.push({ ...position, mark: { ...base, kind: "role", role: settledRoles[i], certainty: "solid" } });
      const given = labelRuns.map((run) => run[i]);
      const label = settleLabel(given);
      if (label) marks.push({ ...position, mark: { ...base, kind: "meaning", label, certainty: given.every((x) => x === label) ? "solid" : "dotted" } });
      offset = position.to + 1;
    }
    const visible = curatedMarks(blocks, marks).filter((entry) => entry.mark.kind === "meaning" && entry.mark.label === "hedge");
    offset = 0;
    const drawn = sentences.map((text) => {
      const hit = visible.some((entry) => entry.from < offset + text.length && entry.to > offset);
      offset += text.length + 1;
      return hit;
    });
    return { drawn, responses, trace };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

export function writeTrainTrace(out, id, rep, train, trace) {
  if (!train.has(id)) return;
  mkdirSync(join(out, "traces"), { recursive: true, mode: 0o700 });
  writeFileSync(join(out, "traces", `${id}_rep${rep}.json`), JSON.stringify(trace), { mode: 0o600 });
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) => i % 2 ? pairs : [...pairs, [value.replace(/^--/, ""), all[i + 1]]], []));
  if (!args.manifest || !args.out || !args.variant || !Number.isInteger(Number(args.reps)) || Number(args.reps) < 1) throw new Error("Required: --manifest <file> --out <folder> --variant <name> --reps <count>");
  const out = resolve(args.out);
  if (out.split(/[\\/]/).at(-1) !== args.variant) throw new Error("Variant does not match output folder");
  const state = JSON.parse(readFileSync(join(out, "..", "_state.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(args.manifest, "utf8"));
  const train = new Set(state.train_ids), test = new Set(state.test_ids);
  if (!train.size || !test.size || [...train].some((id) => test.has(id))) throw new Error("A disjoint ratchet split is required");
  const ids = new Set(manifest.cases.map((c) => c.id));
  if (ids.size !== manifest.cases.length || ids.size !== train.size + test.size || [...ids].some((id) => !train.has(id) && !test.has(id))) throw new Error("Manifest and frozen split differ");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const resultPath = join(out, "results.jsonl");
  const done = new Set();
  if (existsSync(resultPath)) for (const line of readFileSync(resultPath, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line), key = `${row.prompt_id}:${row.rep}`;
    if (done.has(key)) throw new Error("Duplicate completed slot");
    done.add(key);
  }
  for (const descriptor of manifest.cases) {
    const value = loadCase(descriptor);
    for (let rep = 0; rep < Number(args.reps); rep++) {
      if (done.has(`${value.id}:${rep}`)) continue;
      const result = await evaluateSlot({ value, rep, infer, append: (file, row) => appendFileSync(join(out, file), JSON.stringify(row) + "\n", { mode: 0o600 }) });
      if (result.error) {
        console.error(JSON.stringify({ prompt_id: value.id, rep, failure_class: result.error.failure_class }));
        process.exitCode = 1;
        return;
      }
      writeTrainTrace(out, value.id, rep, train, result.trace);
      console.log(JSON.stringify({ prompt_id: value.id, rep, grade: result.row.grade }));
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
