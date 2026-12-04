// Prints the numbers a prompt change is judged on from a promptfoo JSON output:
// per model, set and task, the mean score, pass rate, missed main points and latency.
// `node summary.mjs run.json --misses` also lists which rows the tuning set missed;
// the held-out notes only ever show totals, so prompts can't be fitted to them.
import { readFileSync } from "node:fs";
import grade from "./assert.mjs";
import { settleLabel, settleRole } from "./votes.mjs";

const [path, ...flags] = process.argv.slice(2);
if (!path) throw new Error("Usage: node summary.mjs <promptfoo-output.json> [--misses]");
const results = JSON.parse(readFileSync(path, "utf8")).results.results;
const HOLDOUT = "Holdout · ";

const RUNS_VOTED = 3;
const MAX_MAIN = 2;

/** One sentence's mark from three runs, by the app's vote rules. */
const settle = (marks, task) => (task === "roles" ? settleRole(marks) : settleLabel(marks)) ?? "-";

/** What the app would draw from three runs of one note. */
function voted(outputs, task) {
  const runs = outputs.map((output) => output.split("\n").map((line) => line.match(/^\[([^\]]+)\] (.*)$/)));
  let mains = 0;
  return runs[0].map((first, index) => {
    let kept = settle(runs.map((run) => run[index]?.[1]), task);
    if (kept === "main" && ++mains > MAX_MAIN) kept = "-";
    return `[${kept}] ${first?.[2] ?? ""}`;
  }).join("\n");
}

function triples(items) {
  const found = [];
  for (let a = 0; a < items.length; a++)
    for (let b = a + 1; b < items.length; b++)
      for (let c = b + 1; c < items.length; c++) found.push([items[a], items[b], items[c]]);
  return found;
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
const groups = new Map();
const misses = new Map();

for (const result of results) {
  const description = result.testCase?.description ?? "";
  const held = description.startsWith(HOLDOUT);
  const task = result.testCase?.vars?.task ?? "?";
  const model = result.provider?.label ?? result.provider?.id ?? "?";
  const key = `${model}\t${held ? "holdout" : "tuning"}\t${task}`;
  const group = groups.get(key) ?? { runs: 0, errors: 0, score: 0, passed: 0, mainMissed: 0, latency: [], notes: new Map() };
  groups.set(key, group);
  group.runs++;
  const reason = result.gradingResult?.componentResults?.[0]?.reason ?? "";
  if (result.error && !reason) {
    group.errors++;
    continue;
  }
  group.score += result.score ?? 0;
  if (result.success) group.passed++;
  if (result.latencyMs) group.latency.push(result.latencyMs);
  const note = group.notes.get(description) ?? { vars: result.testCase.vars, outputs: [] };
  group.notes.set(description, note);
  note.outputs.push(String(result.response?.output ?? ""));
  const missed = reason.split("\n").filter((line) => line.startsWith("MISS"));
  const needed = new Set((result.testCase?.vars?.expect ?? []).filter((row) => row.need).map((row) => row.has));
  if (missed.some((line) => [...needed].some((has) => line.includes(`"${has}"`)))) group.mainMissed++;
  if (held) continue;
  for (const line of missed) {
    const at = `${model}\t${description}\t${line}`;
    misses.set(at, (misses.get(at) ?? 0) + 1);
  }
}

console.log("model\tset\ttask\truns\terrors\tscore\tpassed\tmain missed\tvoted score\tvoted main missed\tmedian s\tp90 s");
for (const [key, group] of [...groups].sort()) {
  const scored = group.runs - group.errors;
  const latency = group.latency.sort((a, b) => a - b);
  // Every three-run combination of each note's runs, voted the way the app votes.
  const votes = [...group.notes.values()].flatMap((note) => triples(note.outputs).map((outputs) => {
    const graded = grade(voted(outputs, note.vars.task), { vars: note.vars });
    const needed = (note.vars.expect ?? []).filter((row) => row.need);
    const missedMain = needed.some((row) => graded.reason.split("\n").some((line) => line.startsWith("MISS") && line.includes(`"${row.has}"`)));
    return { score: graded.score, missedMain };
  }));
  const votedScore = votes.length ? (votes.reduce((sum, vote) => sum + vote.score, 0) / votes.length).toFixed(3) : "-";
  const seconds = (ms) => (ms === undefined ? "-" : (ms / 1000).toFixed(1));
  console.log([
    key, group.runs, group.errors,
    scored ? (group.score / scored).toFixed(3) : "-",
    `${group.passed}/${scored}`, group.mainMissed,
    votedScore, `${votes.filter((vote) => vote.missedMain).length}/${votes.length}`,
    seconds(quantile(latency, 0.5)), seconds(quantile(latency, 0.9)),
  ].join("\t"));
}

if (flags.includes("--misses")) {
  console.log("\nMissed on the tuning notes (runs · model · note · row):");
  for (const [at, count] of [...misses].sort((a, b) => b[1] - a[1])) console.log(`${count}\t${at}`);
}
