// Builds data.jsonl, the hand-keyed sentences the students are scored on: one row per sentence
// with its accepted labels and what each saved teacher run said. Run from the data folder, which
// holds keys.json and the `unlabelled.mjs` outputs named below. `set` in the key decides the role:
// "tuning" notes are the dev set, "holdout" notes the test.
import { readFileSync, writeFileSync } from "node:fs";
const keys = JSON.parse(readFileSync("keys.json", "utf8"));
// Saved `unlabelled.mjs` outputs made with the prompt the teacher labels with now.
const RUNS = { tuning: ["w1-1", "w1-2", "w2-1"], holdout: ["w1h-1", "w1h-2", "w2h-1", "w3h-1", "w3h-2"] };
const rows = new Map();
for (const [set, files] of Object.entries(RUNS)) for (const name of files) {
  for (const note of JSON.parse(readFileSync(`${name}.json`, "utf8"))) note.sentences.forEach((text, i) => {
    const id = `${note.file}#${i}`;
    const row = rows.get(id) ?? { id, file: note.file, i, set, text, context: note.sentences.slice(Math.max(0, i - 4), i), accept: keys[note.file].accept[i], runs: {} };
    if (row.text !== text) throw new Error(`sentence drift in ${id}`);
    row.runs[name] = note.labelRuns.map((run) => run[i] ?? "-");
    rows.set(id, row);
  });
}
writeFileSync("data.jsonl", [...rows.values()].map((row) => JSON.stringify(row)).join("\n") + "\n");
const count = (set) => [...rows.values()].filter((row) => row.set === set).length;
console.log("tuning", count("tuning"), "holdout", count("holdout"));
