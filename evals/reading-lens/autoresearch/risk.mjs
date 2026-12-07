import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { digest } from "../ratchet/grade.mjs";
import { noteFor, sentencesOf } from "../provider.mjs";

export function parseRisks(content, sentences) {
  const unfenced = content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, "$1");
  const parsed = JSON.parse(unfenced);
  assert(Array.isArray(parsed.risks), "Missing risks array");
  const selected = new Array(sentences.length).fill(false);
  for (const row of parsed.risks) {
    assert(Number.isInteger(row?.n) && row.n >= 1 && row.n <= sentences.length, "Risk index outside document");
    assert(!selected[row.n - 1], "Repeated risk index");
    assert(typeof row.evidence === "string" && row.evidence.trim() && sentences[row.n - 1].includes(row.evidence), "Risk evidence is not an exact source quote");
    selected[row.n - 1] = true;
  }
  return selected;
}

export function voteRisks(runs) {
  assert.equal(runs.length, 3, "Risk consensus requires three passes");
  const valid = runs.filter((run) => run !== null);
  assert(valid.length >= 2, "Risk consensus requires at least two valid passes");
  const count = valid[0].length;
  assert(valid.every((run) => run.length === count && run.every((value) => typeof value === "boolean")), "Malformed risk pass");
  return valid[0].map((_, index) => valid.filter((run) => run[index]).length >= 2);
}

export function gradeRisks(gold, selected) {
  assert.equal(gold.length, selected.length, "Risk gold length differs");
  let tp = 0, fp = 0, unknown = 0, positives = 0;
  for (let index = 0; index < gold.length; index++) {
    const accepted = gold[index].accept;
    assert(Array.isArray(accepted) && (accepted.length === 0 || accepted.length === 1 && typeof accepted[0] === "boolean"), "Invalid risk judgment");
    assert.equal(typeof selected[index], "boolean");
    if (accepted[0] === true) positives++;
    if (!selected[index]) continue;
    if (!accepted.length) unknown++;
    else if (accepted[0]) tp++;
    else fp++;
  }
  return { tp, fp, unknown, positives, selected: tp + fp + unknown };
}

export function riskMetrics(counts) {
  return {
    ...counts,
    precision: counts.tp + counts.fp ? counts.tp / (counts.tp + counts.fp) : null,
    conservativePrecision: counts.selected ? counts.tp / counts.selected : null,
    recall: counts.positives ? counts.tp / counts.positives : null,
    judgedCoverage: counts.selected ? (counts.tp + counts.fp) / counts.selected : null,
  };
}

export function freezeRiskRun(out, inputs, prompt, resume) {
  if (resume) {
    assert.deepEqual(JSON.parse(readFileSync(resolve(out, "inputs.json"))), inputs, "Cannot resume with changed risk inputs");
    assert.equal(digest(readFileSync(resolve(out, "prompt.txt"))), digest(prompt), "Cannot resume with a changed risk prompt");
  } else {
    mkdirSync(out, { mode: 0o700 });
    writeFileSync(resolve(out, "inputs.json"), JSON.stringify(inputs, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    writeFileSync(resolve(out, "prompt.txt"), prompt, { flag: "wx", mode: 0o600 });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    gold: { type: "string" }, prompt: { type: "string" }, out: { type: "string" },
    split: { type: "string", default: "development" }, limit: { type: "string" },
    resume: { type: "boolean", default: false },
  } });
  assert(values.gold && values.prompt && values.out, "Required: --gold --prompt --out [--split development|holdout] [--limit N]");
  assert(["development", "holdout"].includes(values.split));
  const goldBytes = readFileSync(values.gold), promptBytes = readFileSync(values.prompt);
  const source = JSON.parse(goldBytes);
  let cases = source.cases.filter((row) => row.split === values.split);
  if (values.limit !== undefined) {
    const limit = Number(values.limit);
    assert(Number.isInteger(limit) && limit > 0);
    cases = cases.slice(0, limit);
  }
  assert(cases.length, "No risk cases selected");
  for (const row of cases) {
    const markdown = noteFor(row.doc), sentences = sentencesOf(markdown);
    assert.equal(digest(markdown), row.sourceSha256, "Risk source changed");
    assert.equal(digest(JSON.stringify(sentences)), row.sentencesSha256, "Risk sentence ordering changed");
    assert.deepEqual(row.sentences.map((sentence) => sentence.text), sentences);
    assert(row.sentences.every((sentence, index) => sentence.n === index + 1));
    assert(sentences.length >= 5 && sentences.length <= 150 && sentences.every((text) => text.length <= 600), "Risk case exceeds whole-note limits");
    gradeRisks(row.sentences, sentences.map(() => false));
  }
  const state = JSON.parse(readFileSync(resolve(homedir(), "Library/Application Support/ai.chatgsd.desktop/agent/engineroom/state.json")));
  assert(state.session?.token, "Sign in to Engine Room in ChatGSD first");
  const endpoint = `${(state.server_url ?? "https://engineroom.sh").replace(/\/$/, "")}/api/v1/chatgsd/agent/complete`;
  const out = resolve(values.out);
  freezeRiskRun(out, { goldSha256: digest(goldBytes), promptSha256: digest(promptBytes), provenance: source.provenance, cases }, promptBytes, values.resume);
  assert(!existsSync(resolve(out, "result.json")), "Risk run is already complete; use its saved result");
  const save = (name, value) => writeFileSync(resolve(out, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const counts = { tp: 0, fp: 0, unknown: 0, positives: 0, selected: 0 };
  const records = [], models = new Set();
  let calls = 0, cachedCalls = 0, invalidReceipts = 0;
  for (let note = 0; note < cases.length; note++) {
    const row = cases[note], sentences = row.sentences.map((sentence) => sentence.text), runs = [], failures = [];
    for (let repeat = 0; repeat < 3; repeat++) {
      const name = `${note}-${repeat}.json`;
      let receipt;
      if (values.resume && existsSync(resolve(out, name))) {
        receipt = JSON.parse(readFileSync(resolve(out, name)));
        cachedCalls++;
      } else {
        const response = await fetch(endpoint, {
          method: "POST", headers: { authorization: `Bearer ${state.session.token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ system: promptBytes.toString("utf8").trim(), messages: [{ role: "user", content: `Document:\n${sentences.map((text, index) => `${index + 1}. ${text}`).join("\n")}` }], stream: false }),
          signal: AbortSignal.timeout(60000),
        });
        receipt = { status: response.status, ...(response.ok ? await response.json() : {}) };
        save(name, receipt);
        await new Promise((done) => setTimeout(done, 800));
      }
      assert(receipt.status >= 200 && receipt.status < 300, `Risk request failed: HTTP ${receipt.status}`);
      assert(receipt.model && receipt.usage && receipt.finish_reason === "stop", "Incomplete risk inference receipt");
      models.add(receipt.model);
      assert.equal(models.size, 1, "Model changed during risk run");
      try {
        runs.push(parseRisks(receipt.content, sentences));
      } catch (error) {
        failures.push({ repeat, error: error.message });
        runs.push(null);
        invalidReceipts++;
      }
      calls++;
    }
    const selected = voteRisks(runs), result = gradeRisks(row.sentences, selected);
    for (const key of Object.keys(counts)) counts[key] += result[key];
    records.push({ doc: row.doc, runs, failures, selected, counts: result });
  }
  assert.equal(calls, cases.length * 3);
  const result = { goldSha256: digest(goldBytes), promptSha256: digest(promptBytes), annotationProvenance: source.provenance, split: values.split, documents: cases.length, calls, cachedCalls, resumed: values.resume, invalidReceipts, model: [...models][0], metrics: riskMetrics(counts), records };
  save("result.json", result);
  console.log(JSON.stringify({ ...result, records: undefined }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
