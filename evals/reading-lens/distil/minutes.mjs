// The remote half of the weight blend: asks for a document's minutes, each item citing the lines that say it,
// and saves the answer to <out>/<name>.json, so a stopped run resumes.
// `node minutes.mjs <folder of .json documents> <out folder> [workers]` (one request per document)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { minutes } from "../provider.mjs";

const [folder, out, workerCount] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const system = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "minutes_prompt.md"), "utf8").trim();
const files = readdirSync(folder).filter((name) => name.endsWith(".json") && !existsSync(join(out, name))).sort();

async function worker() {
  for (let file = files.shift(); file; file = files.shift()) {
    const { sentences } = JSON.parse(readFileSync(join(folder, file), "utf8"));
    try {
      const started = Date.now();
      const items = await minutes(sentences, system);
      writeFileSync(join(out, file), JSON.stringify({ file: file.replace(/\.json$/, ""), sentences, items, seconds: (Date.now() - started) / 1000 }));
      process.stderr.write(".");
    } catch (error) { process.stderr.write(`\n${file}: ${error.message}\n`); }
  }
}
await Promise.all(Array.from({ length: Number(workerCount ?? 2) }, worker));
