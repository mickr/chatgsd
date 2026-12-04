// Runs the lens over notes that have no answer key and reports what can be
// measured without one: how often three runs agree, how much gets marked, and
// how long it takes. `node unlabelled.mjs <folder of .md notes> [out.json] [--labels-only]`
// Each note costs about (sentences / 12 + 1) x 3 gateway requests.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { labels, promptFor, roles, sentencesOf } from "./provider.mjs";
import { settleLabel, settleRole } from "./votes.mjs";

const args = process.argv.slice(2);
const labelsOnly = args.includes("--labels-only");
const [folder, outPath] = args.filter((arg) => !arg.startsWith("--"));
if (!folder) throw new Error("Usage: node unlabelled.mjs <folder> [out.json]");
const RUNS = 3;
const MIN_ROLE_SENTENCES = 5;
const MAX_ROLE_SENTENCES = 150;

const count = (items, wanted) => items.filter((item) => item === wanted).length;
const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

async function timed(work) {
  const started = performance.now();
  return { value: await work(), ms: performance.now() - started };
}

const notes = [];
for (const file of readdirSync(folder).filter((name) => name.endsWith(".md")).sort()) {
  const sentences = sentencesOf(readFileSync(join(folder, file), "utf8"));
  const note = { file, sentences, labelRuns: [], roleRuns: [], labelMs: [], roleMs: [] };
  for (let run = 0; run < RUNS; run++) {
    const labelled = await timed(() => labels(sentences, promptFor("general")));
    note.labelRuns.push(labelled.value);
    note.labelMs.push(labelled.ms);
    if (labelsOnly || sentences.length < MIN_ROLE_SENTENCES || sentences.length > MAX_ROLE_SENTENCES) continue;
    const roled = await timed(() => roles(sentences, promptFor("roles")));
    note.roleRuns.push(roled.value);
    note.roleMs.push(roled.ms);
  }
  note.labels = sentences.map((_, i) => settleLabel(note.labelRuns.map((run) => run[i])));
  note.roles = note.roleRuns.length === RUNS ? sentences.map((_, i) => settleRole(note.roleRuns.map((run) => run[i]))) : [];
  notes.push(note);
  process.stderr.write(".");
}
process.stderr.write("\n");
if (outPath) writeFileSync(outPath, JSON.stringify(notes));

const total = notes.reduce((sum, note) => sum + note.sentences.length, 0);
const allLabelRuns = notes.flatMap((note) => note.sentences.map((_, i) => note.labelRuns.map((run) => run[i] ?? null)));
const unanimous = allLabelRuns.filter((marks) => marks.every((mark) => mark === marks[0])).length;
const voted = notes.flatMap((note) => note.labels);
const share = (part, whole) => `${part} of ${whole} (${Math.round((100 * part) / whole)}%)`;

console.log(`${notes.length} notes, ${total} sentences`);
console.log(`Labels: all three runs gave the same answer for ${share(unanimous, total)}`);
console.log(`Labels: labelled after the vote ${share(voted.filter(Boolean).length, total)}`);
console.log(`  ${[...new Set(voted.filter(Boolean))].map((label) => `${label} ${count(voted, label)}`).join(", ")}`);
console.log(`Labels: median time for a note ${(median(notes.flatMap((note) => note.labelMs)) / 1000).toFixed(1)} s`);

if (labelsOnly) process.exit(0);
const roled = notes.filter((note) => note.roles.length);
const roleMarks = roled.flatMap((note) => note.roles);
const roleTotal = roled.reduce((sum, note) => sum + note.sentences.length, 0);
const mains = roled.map((note) => Math.min(2, count(note.roles, "main")));
console.log(`Roles: ${roled.length} notes; a main point survived the vote in ${share(mains.filter(Boolean).length, roled.length)}`);
console.log(`Roles: marked after the vote ${share(roleMarks.filter(Boolean).length, roleTotal)}: ${DRAWN_ROLES.map((role) => `${role} ${count(roleMarks, role)}`).join(", ")}`);
console.log(`Roles: median time for a note ${(median(roled.flatMap((note) => note.roleMs)) / 1000).toFixed(1)} s`);
