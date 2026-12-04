// Scores an `unlabelled.mjs` output against a hand-written key for the same notes.
// `node keyed.mjs <runs.json> <keys.json> [--misses]`
// The key maps each note's file name to { set, accept: [[label, ...], ...] }: for
// every sentence, the labels a careful reader would accept ("-" means none).
// The vote is recomputed from the saved runs, so an old output is scored by the
// current vote rule. Misses are listed for the tuning notes only; held-out notes show totals.
import { readFileSync } from "node:fs";
import { settleLabel } from "./votes.mjs";

const args = process.argv.slice(2);
const [runsPath, keysPath] = args.filter((arg) => !arg.startsWith("--"));
if (!runsPath || !keysPath) throw new Error("Usage: node keyed.mjs <runs.json> <keys.json> [--misses]");
const notes = JSON.parse(readFileSync(runsPath, "utf8"));
const keys = JSON.parse(readFileSync(keysPath, "utf8"));

const totals = {};
const confusion = new Map();
const missed = [];
for (const note of notes) {
  const key = keys[note.file];
  if (!key) continue;
  const total = (totals[key.set] ??= { sentences: 0, voted: 0, runs: 0, runsRight: 0 });
  note.sentences.forEach((sentence, i) => {
    const accept = key.accept[i];
    const got = settleLabel(note.labelRuns.map((run) => run[i])) ?? "-";
    total.sentences++;
    if (accept.includes(got)) total.voted++;
    for (const run of note.labelRuns) {
      total.runs++;
      if (accept.includes(run[i] ?? "-")) total.runsRight++;
    }
    if (accept.includes(got) || key.set !== "tuning") return;
    const pair = `${accept[0]} → ${got}`;
    confusion.set(pair, (confusion.get(pair) ?? 0) + 1);
    missed.push(`${accept.join("/").padEnd(26)} got ${got.padEnd(14)} ${sentence.slice(0, 110)}`);
  });
}

const percent = (part, whole) => `${((100 * part) / whole).toFixed(1)}%`;
for (const [set, total] of Object.entries(totals).sort()) {
  console.log(`${set.padEnd(8)} ${total.sentences} sentences: after the vote ${percent(total.voted, total.sentences)}, single runs ${percent(total.runsRight, total.runs)}`);
}
if (args.includes("--misses")) {
  console.log("\nTuning notes, expected → got:");
  for (const [pair, count] of [...confusion].sort((a, b) => b[1] - a[1])) console.log(`${String(count).padStart(3)}  ${pair}`);
  console.log(`\n${missed.join("\n")}`);
}
