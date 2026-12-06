import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateSlot, loadCase } from "./grade.mjs";
import { infer, writeTrainTrace } from "./run.mjs";

const root = process.argv[2] ?? ".omp/ratchet/reading-lens-importance";
const state = JSON.parse(readFileSync(join(root, "_state.json"), "utf8"));
const train = new Set(state.train_ids);
const manifest = JSON.parse(readFileSync(process.argv[3] ?? join(root, "public-cases.json"), "utf8"));
const candidates = manifest.cases.filter((c) => train.has(c.id)).sort((a, b) => a.sentences - b.sentences || a.id.localeCompare(b.id));
const cases = candidates.some((c) => c.kind === "wanted")
  ? candidates.filter((c) => c.kind === "wanted").slice(0, 5)
  : [...candidates.filter((c) => c.kind === "roles").slice(0, 3), ...candidates.filter((c) => c.kind === "hedge").slice(0, 2)];
if (cases.length !== 5) throw new Error("Pilot needs five training cases");
const out = join(root, "pilot");
mkdirSync(out, { recursive: true, mode: 0o700 });
const results = join(out, "results.jsonl");
const done = new Set(existsSync(results) ? readFileSync(results, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).prompt_id) : []);
for (const descriptor of cases) {
  if (done.has(descriptor.id)) continue;
  const value = loadCase(descriptor);
  const result = await evaluateSlot({ value, rep: 0, infer, append: (file, row) => appendFileSync(join(out, file), JSON.stringify(row) + "\n", { mode: 0o600 }) });
  if (result.error) throw new Error(`${result.error.failure_class}: ${result.error.message}`);
  writeTrainTrace(out, value.id, 0, train, result.trace);
  console.log(JSON.stringify(result.row));
}
