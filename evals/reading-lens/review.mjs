// A second reader's pass over the answer key, in both directions.
//   node review.mjs make <keys.json> <review.md> <runs.json>...   writes a checklist to fill in
//   node review.mjs apply <keys.json> <review.md>                 folds the ticks back into the key
// Section A lists sentences where the lens's label (the most common answer across the given runs)
// is not one the key accepts: tick a row if that label is also right. Section B samples sentences
// the key gives two labels: tick a row if the second label is wrong. `apply` keeps the old key
// beside the new one as keys.before-review.json. The checklist holds the notes' text, so keep it
// with the notes, outside the repository.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [mode, keysPath, reviewPath, ...runPaths] = process.argv.slice(2);
if (!["make", "apply"].includes(mode) || !reviewPath) throw new Error("Usage: node review.mjs make|apply <keys.json> <review.md> [runs.json...]");
const keys = JSON.parse(readFileSync(keysPath, "utf8"));
const SAMPLE_OF_TWO_LABEL_ROWS = 40;
const ROW = /^- \[( |x|X)\] .*<!-- (add|drop) (.+)#(\d+) (\S+) -->\s*$/;

if (mode === "make") {
  const answers = new Map();
  const texts = new Map();
  for (const path of runPaths) for (const note of JSON.parse(readFileSync(path, "utf8"))) {
    note.sentences.forEach((text, i) => {
      const id = `${note.file}#${i}`;
      texts.set(id, { text, before: note.sentences[i - 1] ?? "" });
      answers.set(id, [...(answers.get(id) ?? []), ...note.labelRuns.map((run) => run[i] ?? "-")]);
    });
  }
  const disputed = [], twoLabel = [];
  for (const [id, given] of answers) {
    const [file, i] = [id.slice(0, id.lastIndexOf("#")), Number(id.slice(id.lastIndexOf("#") + 1))];
    const accept = keys[file]?.accept[i];
    if (!accept) continue;
    const labelled = given.filter((label) => label !== "-");
    const tally = new Map();
    for (const label of labelled.length ? labelled : ["-"]) tally.set(label, (tally.get(label) ?? 0) + 1);
    const [lens, votes] = [...tally].sort((a, b) => b[1] - a[1])[0];
    const { text, before } = texts.get(id);
    // The row's id rides on the checkbox line, so ticking it is all a reviewer has to do.
    const context = before ? `\n  - after: ${before.slice(0, 160)}` : "";
    if (!accept.includes(lens)) disputed.push(`- [ ] lens says **${lens}** (${votes} of ${given.length} runs), key says ${accept.join(" or ")}: "${text}" <!-- add ${id} ${lens} -->${context}`);
    else if (accept.length > 1) twoLabel.push(`- [ ] key accepts ${accept[0]} and also **${accept[1]}**: "${text}" <!-- drop ${id} ${accept[1]} -->${context}`);
  }
  // A fixed shuffle, so making the sheet twice gives the same sample.
  const sample = twoLabel.map((row, n) => [Math.sin(n * 12.9898) * 43758.5453 % 1, row]).sort((a, b) => a[0] - b[0]).slice(0, SAMPLE_OF_TWO_LABEL_ROWS).map(([, row]) => row);
  writeFileSync(reviewPath, [
    "# Reading lens answer key: second reader's review",
    "",
    "Labels: claim (a judgement or conclusion), support (a checkable fact, or what was said or agreed), assumption, hedge, commitment (a named person will do it), recommendation (what should be done, nobody named), question, padding, and `-` for none.",
    "",
    `## A. The lens and the key disagree (${disputed.length} rows)`,
    "",
    "Tick a row if the lens's label is **also right** for that sentence. Leave it unticked if the key is right and the lens is wrong.",
    "",
    ...disputed,
    "",
    `## B. The key accepts two labels (${sample.length} of ${twoLabel.length} rows, sampled)`,
    "",
    "Tick a row if the **second** label (in bold) is **wrong** for that sentence. Leave it unticked if either label would do.",
    "",
    ...sample,
    "",
  ].join("\n"));
  console.log(`${disputed.length} disputed rows, ${sample.length} sampled two-label rows -> ${reviewPath}`);
} else {
  let added = 0, dropped = 0, rows = 0;
  for (const line of readFileSync(reviewPath, "utf8").split("\n")) {
    const row = line.match(ROW);
    if (!row) continue;
    rows++;
    if (row[1] === " ") continue;
    const [, , action, file, index, label] = row;
    const accept = keys[file].accept[Number(index)];
    if (action === "add" && !accept.includes(label)) { accept.push(label); added++; }
    if (action === "drop" && accept.length > 1 && accept.includes(label)) { accept.splice(accept.indexOf(label), 1); dropped++; }
  }
  copyFileSync(keysPath, join(dirname(keysPath), "keys.before-review.json"));
  writeFileSync(keysPath, JSON.stringify(keys));
  console.log(`${rows} rows read: ${added} labels added to the key, ${dropped} removed`);
}
