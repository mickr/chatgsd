// The teacher pass for distillation: labels every note in a folder three times with the app's
// prompt and saves each note's runs to <out>/<name>.json, so a stopped run resumes.
// `node label.mjs <folder of .md> <out folder>` (about one request per four sentences)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { labels, promptFor, sentencesOf } from "../provider.mjs";

const [folder, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const system = promptFor("general");
const RUNS = 3, MIN_SENTENCES = 5, MAX_SENTENCES = 150;
const files = readdirSync(folder).filter((name) => name.endsWith(".md") && !existsSync(join(out, name.replace(/\.md$/, ".json")))).sort();

async function worker() {
  for (let file = files.shift(); file; file = files.shift()) {
    const sentences = sentencesOf(readFileSync(join(folder, file), "utf8")).slice(0, MAX_SENTENCES);
    if (sentences.length < MIN_SENTENCES) continue;
    try {
      const labelRuns = [];
      for (let run = 0; run < RUNS; run++) labelRuns.push(await labels(sentences, system));
      writeFileSync(join(out, file.replace(/\.md$/, ".json")), JSON.stringify({ file, sentences, labelRuns }));
      process.stderr.write(".");
    } catch (error) { process.stderr.write(`\n${file}: ${error.message}\n`); }
  }
}
await Promise.all([worker(), worker()]);
