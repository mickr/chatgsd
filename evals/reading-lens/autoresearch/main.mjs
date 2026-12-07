import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { filterFor } from "../filter.mjs";
import { isListNote, noteFor, roles, rolesPromptFor, sentencesOf } from "../provider.mjs";
import { settleRole } from "../votes.mjs";

const DRAWN = new Set(["main", "cornerstone", "key_fact"]);
const MARKS = new Set([null, "-", ...DRAWN, "supporting"]);
const SPLITS = new Set(["tuning", "holdout"]);
const CONFIG = new URL("../promptfooconfig.yaml", import.meta.url);
const WEIGHTS = new URL("../../../src-tauri/src/agent/lens_filter.json", import.meta.url);
export const digest = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const ratio = (n, d) => d ? n / d : null;

// This deliberately accepts only the config's inline JSON-valued gold rows.
// An unfamiliar row fails instead of silently changing the answer key.
export function roleCases(config, split) {
  if (!SPLITS.has(split)) throw new Error("Choose tuning or holdout explicitly.");
  const cases = [];
  for (const block of config.split(/(?=^  - description:)/m).slice(1)) {
    const description = block.match(/^  - description: (".*")$/m);
    if (!description) throw new Error("Unsupported case description.");
    const id = JSON.parse(description[1]);
    if (!/^\s+task: roles$/m.test(block) || (id.startsWith("Holdout") ? "holdout" : "tuning") !== split) continue;
    const doc = block.match(/^\s+doc: ([\w.-]+)$/m)?.[1];
    if (!doc) throw new Error(`Missing corpus filename for ${id}.`);
    const expect = [];
    for (const line of block.split("\n")) {
      if (!/^\s+- \{/.test(line)) continue;
      const row = line.match(/^\s+- \{ has: ("(?:[^"\\]|\\.)*"), is: (\[[^\]]*\]|"(?:[^"\\]|\\.)*"),(?: need: (?:true|false),?)? \}$/)
        ?? line.match(/^\s+- \{ has: ("(?:[^"\\]|\\.)*"), is: (\[[^\]]*\]|"(?:[^"\\]|\\.)*")(?:, need: (?:true|false))? \}$/);
      if (!row) throw new Error(`Unsupported gold row in ${id}.`);
      expect.push({ has: JSON.parse(row[1]), is: JSON.parse(row[2]) });
    }
    if (!expect.length) throw new Error(`Missing gold for ${id}.`);
    cases.push({ id, doc, split, expect });
  }
  if (!cases.length) throw new Error(`No roles cases in ${split}.`);
  return cases;
}

function goldBySentence(sentences, expect) {
  const gold = new Map();
  for (const row of expect) {
    if (typeof row.has !== "string" || !row.has) throw new Error("Gold needs a nonempty fragment.");
    const accepted = Array.isArray(row.is) ? row.is : [row.is];
    if (!accepted.length || accepted.some((role) => !MARKS.has(role))) throw new Error("Invalid gold role.");
    const hits = sentences.flatMap((text, i) => text.includes(row.has) ? [i] : []);
    if (hits.length !== 1) throw new Error(`Gold fragment must match exactly one sentence: ${row.has}`);
    if (gold.has(hits[0])) throw new Error("Multiple gold rows match one sentence.");
    gold.set(hits[0], accepted);
  }
  return gold;
}

// A case owns its full text, reader, prompt and sparse gold. No disk reads or
// ambient reader settings participate in scoring an already frozen case.
export function freezeCase({ id, split, markdown, system, reader, expect }) {
  if (!SPLITS.has(split) || typeof reader !== "string" || typeof system !== "string" || !system.trim()) throw new Error("Invalid case context.");
  const sentences = sentencesOf(markdown);
  if (sentences.length < 5 || sentences.length > 150) throw new Error(`Case ${id} is outside the app's 5–150 sentence range.`);
  goldBySentence(sentences, expect);
  const input = { id, split, markdown, sentences, system, reader, expect, notes: isListNote(markdown) };
  return { ...input, textDigest: digest(markdown), promptDigest: digest(system), caseDigest: digest(input) };
}

function validateCase(input) {
  const { textDigest, promptDigest, caseDigest, ...content } = input;
  if (textDigest !== digest(input.markdown) || promptDigest !== digest(input.system) || caseDigest !== digest(content)) throw new Error("Frozen case digest mismatch.");
  const rebuilt = freezeCase(input);
  if (rebuilt.caseDigest !== caseDigest) throw new Error("Frozen sentence preparation has changed.");
}

export function displayedRoles(input, runs, keep) {
  if (runs.length !== 3 || runs.some((run) => !Array.isArray(run) || run.length !== input.sentences.length || Array.from(run).some((mark) => !MARKS.has(mark)))) {
    throw new Error("Need exactly three complete, valid role runs.");
  }
  if (input.notes && typeof keep !== "function") throw new Error("List-shaped cases require the frozen display filter.");
  const voted = input.sentences.map((text, index) => {
    const marks = runs.map((run) => run[index]);
    return { index, text, role: settleRole(marks), agreeing: marks.filter((mark) => DRAWN.has(mark)).length, dropped: false };
  });
  const mains = voted.filter((row) => row.role === "main").sort((a, b) => b.agreeing - a.agreeing || a.index - b.index);
  for (const row of mains.slice(2)) { row.role = null; row.agreeing = 0; }
  for (const row of voted) {
    if (input.notes && row.role && !keep(row.text, row.index, voted.length, input.reader)) row.dropped = true;
  }
  return voted;
}

export function gradeMain(input, runs, keep) {
  const gold = goldBySentence(input.sentences, input.expect);
  const selected = displayedRoles(input, runs, keep).filter((row) => row.role === "main" && !row.dropped).map((row) => ({
    ...row,
    judgment: !gold.has(row.index) ? "unjudged" : gold.get(row.index).includes("main") ? "correct" : "incorrect",
  }));
  const mainBearing = [...gold.values()].some((accepted) => accepted.includes("main"));
  return { id: input.id, selected, mainBearing, recovered: mainBearing && selected.some((row) => row.judgment === "correct") };
}

export function summarize(grades) {
  const selected = grades.flatMap((grade) => grade.selected);
  const correct = selected.filter((row) => row.judgment === "correct").length;
  const incorrect = selected.filter((row) => row.judgment === "incorrect").length;
  const unjudged = selected.filter((row) => row.judgment === "unjudged").length;
  const mainBearingNotes = grades.filter((grade) => grade.mainBearing).length;
  const recoveredNotes = grades.filter((grade) => grade.recovered).length;
  return {
    notes: grades.length, displayed: selected.length, correct, incorrect, unjudged,
    precision: ratio(correct, correct + incorrect),
    conservativePrecision: ratio(correct, selected.length),
    judgedCoverage: ratio(correct + incorrect, selected.length),
    mainBearingNotes, recoveredNotes, mainBearingNoteRecall: ratio(recoveredNotes, mainBearingNotes),
  };
}

async function cli() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    split: { type: "string" }, out: { type: "string" }, input: { type: "string" }, reader: { type: "string" },
    case: { type: "string", multiple: true }, model: { type: "string" },
    resume: { type: "boolean", default: false },
  } });
  const [command] = positionals;
  if (positionals.length !== 1 || !["freeze", "run"].includes(command) || !SPLITS.has(values.split) || !values.out) {
    throw new Error("Usage: main.mjs freeze --split tuning|holdout --reader NAME --out cases.json [--case DOC.md]; main.mjs run --split tuning|holdout --input cases.json --model MODEL|app-default --out run.json");
  }
  if (command === "freeze") {
    if (values.reader === undefined) throw new Error("Supply --reader explicitly; use an empty string for an unnamed writer.");
    if (values.input || values.model || values.resume) throw new Error("freeze does not take --input, --model or --resume.");
    process.env.LENS_READER = values.reader;
    const candidates = roleCases(readFileSync(CONFIG, "utf8"), values.split);
    const wanted = new Set(values.case ?? candidates.map((row) => row.doc));
    if ([...wanted].some((doc) => !candidates.some((row) => row.doc === doc))) throw new Error("Requested case is absent from the selected split.");
    const cases = candidates.filter((row) => wanted.has(row.doc)).map((row) => {
      const markdown = noteFor(row.doc);
      return freezeCase({ ...row, markdown, system: rolesPromptFor(markdown), reader: values.reader });
    });
    const filter = JSON.parse(readFileSync(WEIGHTS, "utf8"));
    filterFor(filter);
    const bundle = { version: 1, split: values.split, source: "synthetic sparse role gold; not real-writer main-tag evidence", filter, filterDigest: digest(filter), cases };
    writeFileSync(values.out, JSON.stringify(bundle, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ frozen: cases.length, split: values.split, out: values.out }));
    return;
  }
  if (!values.input || !values.model || values.reader !== undefined || values.case) throw new Error("run needs --input and --model; context and cases come from the frozen input.");
  const bundle = JSON.parse(readFileSync(values.input, "utf8"));
  if (bundle.version !== 1 || bundle.split !== values.split || !bundle.cases?.length || bundle.cases.some((row) => row.split !== values.split)) throw new Error("Invalid input split or format.");
  if (bundle.filterDigest !== digest(bundle.filter)) throw new Error("Filter digest mismatch.");
  bundle.cases.forEach(validateCase);
  const keep = filterFor(bundle.filter);
  const result = values.resume ? JSON.parse(readFileSync(values.out, "utf8")) : { version: 1, split: values.split, input: bundle, inputDigest: digest(bundle), model: values.model,
    transport: process.env.LENS_LOCAL_URL ? { kind: "local", url: process.env.LENS_LOCAL_URL, model: process.env.LENS_LOCAL_MODEL, temperature: process.env.LENS_LOCAL_TEMPERATURE ?? "0" } : { kind: "gateway" },
    startedAt: new Date().toISOString(), complete: false, cases: [], metrics: null };
  if (result.transport.kind === "local" && (!result.transport.model || result.transport.model !== values.model)) throw new Error("--model must match explicit LENS_LOCAL_MODEL.");
  if (values.resume) {
    if (result.complete || result.inputDigest !== digest(bundle) || result.model !== values.model) throw new Error("Resume requires an incomplete run with identical inputs and model.");
    result.recoveries = [...(result.recoveries ?? []), { at: result.finishedAt, error: result.error }];
    delete result.error;
  } else {
    writeFileSync(values.out, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  }
  result.cachedCalls = 0;
  result.duplicateRoleRows = 0;
  try {
    for (const input of bundle.cases) {
      let entry = result.cases.find((row) => row.id === input.id);
      if (!entry) {
        entry = { id: input.id, caseDigest: input.caseDigest, runs: [], receipts: [] };
        result.cases.push(entry);
      }
      if (entry.caseDigest !== input.caseDigest) throw new Error("Cached case changed.");
      entry.runs = [];
      delete entry.grade;
      for (let run = 0; run < 3; run++) {
        const cached = entry.receipts.find((row) => row.run === run);
        const fetchOriginal = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
          const request = JSON.parse(options.body);
          if (cached && (cached.requestDigest !== digest(request) || cached.responseDigest !== digest(cached.response))) throw new Error("Cached inference receipt changed.");
          const response = cached ? new Response(cached.response, { status: 200 }) : await fetchOriginal(url, { ...options, signal: AbortSignal.timeout(60000) });
          if (cached) result.cachedCalls++;
          if (response.ok) {
            const raw = await response.clone().text();
            if (!cached) entry.receipts.push({ run, request, requestDigest: digest(request), response: raw, responseDigest: digest(raw) });
            const body = JSON.parse(raw);
            const checked = validateRoleReceipt(body, input.sentences.length, result.transport.kind === "local");
            result.duplicateRoleRows += checked.duplicateRows;
            if (result.actualModel && result.actualModel !== body.model) throw new Error("Model changed during main run.");
            result.actualModel = body.model;
          }
          return response;
        };
        try {
          entry.runs.push(await roles(input.sentences, input.system, values.model === "app-default" ? undefined : values.model));
        } finally {
          globalThis.fetch = fetchOriginal;
          if (!cached) await new Promise((done) => setTimeout(done, 800));
        }
      }
      entry.grade = gradeMain(input, entry.runs, keep);
      writeFileSync(values.out, JSON.stringify(result, null, 2) + "\n");
    }
    result.metrics = summarize(result.cases.map((row) => row.grade));
    result.complete = true;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
  }
  result.finishedAt = new Date().toISOString();
  writeFileSync(values.out, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ complete: result.complete, metrics: result.metrics, error: result.error, out: values.out }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
export function validateRoleReceipt(body, count, local = false) {
  if (!body.model || !body.usage) throw new Error("Response has no model or usage receipt.");
  if (!local && body.finish_reason !== "stop") throw new Error("Gateway response did not finish normally.");
  const choice = local ? body.choices?.[0] : null;
  if (local && choice?.finish_reason !== "stop") throw new Error("Local response did not finish normally.");
  const content = local ? choice?.message?.content : body.content;
  if (typeof content !== "string") throw new Error("Response has no text content.");
  const object = content.match(/\{[\s\S]*\}/)?.[0];
  if (!object) throw new Error("Response has no roles object.");
  const parsed = JSON.parse(object);
  if (!Array.isArray(parsed.roles)) throw new Error("Response has no roles array.");
  const seen = new Set();
  for (const row of parsed.roles) {
    if (!Number.isInteger(row?.n) || row.n < 1 || row.n > count || !["main", "cornerstone", "key_fact", "supporting"].includes(row.role)) {
      throw new Error("Malformed or out-of-range role receipt.");
    }
    seen.add(row.n);
  }
  return { content, duplicateRows: parsed.roles.length - seen.size };
}

