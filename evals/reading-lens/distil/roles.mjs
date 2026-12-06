// The teacher pass for the weight model: asks the app's roles prompt about every note in a
// folder several times and saves each note's runs to <out>/<name>.json, so a stopped run resumes.
// `node roles.mjs <folder of .md or .json> <out folder> [runs] [workers]` (one request per note per run)
// A .json input is a document already split, {sentences: [...]}, as public_sets.py writes; nothing else in it is sent.
// A .md note is asked with the prompt the app would pick for its shape (rolesPromptFor); LENS_READER names the reader.
// LENS_PROMPTS_DIR=<folder holding roles.txt and roles_notes.txt> asks with those in place of the app's, to try one before it ships.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promptFor, roles, rolesPromptFor, sentencesOf } from "../provider.mjs";

const [folder, out, runCount, workerCount] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const RUNS = Number(runCount ?? 3), MIN_SENTENCES = 5, MAX_SENTENCES = 150, WORKERS = Number(workerCount ?? 2);
const INPUT = /\.(md|json)$/;
const files = readdirSync(folder).filter((name) => INPUT.test(name) && !existsSync(join(out, name.replace(INPUT, ".json")))).sort();
const split = (file, text) => (file.endsWith(".json") ? JSON.parse(text).sentences : sentencesOf(text));

async function worker() {
  for (let file = files.shift(); file; file = files.shift()) {
    const text = readFileSync(join(folder, file), "utf8");
    const sentences = split(file, text).slice(0, MAX_SENTENCES);
    const system = file.endsWith(".json") ? promptFor("roles") : rolesPromptFor(text);
    if (sentences.length < MIN_SENTENCES) continue;
    try {
      const roleRuns = [];
      for (let run = 0; run < RUNS; run++) roleRuns.push(await roles(sentences, system));
      writeFileSync(join(out, file.replace(INPUT, ".json")), JSON.stringify({ file, sentences, roleRuns }));
      process.stderr.write(".");
    } catch (error) { process.stderr.write(`\n${file}: ${error.message}\n`); }
  }
}
await Promise.all(Array.from({ length: WORKERS }, worker));
