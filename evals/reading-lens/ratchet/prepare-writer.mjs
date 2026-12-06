import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { digest, validateCase } from "./grade.mjs";
import { isListNote, sentencesOf } from "../provider.mjs";

const [source, inventoryPath, outputDirectory, manifestPath] = process.argv.slice(2);
if (!source || !inventoryPath || !outputDirectory || !manifestPath) throw new Error("Usage: prepare-writer.mjs <private root> <note inventory> <private output folder> <manifest>");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const sourceNames = ["weight-review.ticked.md", "weight-review.ids.md", "lens-accept.ticked.md", "lens-accept.key.json"];
const profilePath = join(homedir(), "Library/Application Support/ai.chatgsd.desktop/agent/profile.json");
const reader = existsSync(profilePath) ? JSON.parse(readFileSync(profilePath, "utf8")).name ?? "" : "";
if (typeof reader !== "string") throw new Error("Invalid writer profile name");
const sources = Object.fromEntries(sourceNames.map((name) => [name, readFileSync(join(source, name), "utf8")]));
const boxes = (text) => text.split(/\r?\n/).flatMap((line) => {
  const box = line.match(/^\s*[-*+] \[(.)\]/);
  return box ? [{ tick: Boolean(box[1].trim()), line, id: line.match(/<!-- (.+)#(\d+) -->/) }] : [];
});
const filled = boxes(sources[sourceNames[0]]), named = boxes(sources[sourceNames[1]]);
if (filled.length !== named.length || named.some((row) => !row.id)) throw new Error("Writer tick sheet and ID copy do not align");
const ticks = new Set();
for (let i = 0; i < named.length; i++) if (filled[i].tick) ticks.add(`${named[i].id[1]}#${Number(named[i].id[2])}`);
const accepted = boxes(sources[sourceNames[2]]), key = JSON.parse(sources[sourceNames[3]]);
if (accepted.length !== key.asked.length) throw new Error("Acceptance sheet and key do not align");
const verdicts = new Map(key.asked.map((row, i) => [`${row.file}#${row.sentence}`, accepted[i].tick]));
if (verdicts.size !== key.asked.length) throw new Error("Duplicate acceptance judgment");
for (const id of ticks) verdicts.set(id, true);
const output = resolve(outputDirectory);
mkdirSync(output, { recursive: true, mode: 0o700 });
const cases = [];
for (const document of inventory.documents) {
  const markdownPath = join(source, document.historical_set, document.source);
  const markdown = readFileSync(markdownPath, "utf8");
  const saved = JSON.parse(readFileSync(join(source, `roles-${document.historical_set}`, document.source.replace(/\.md$/, ".json")), "utf8"));
  const sentences = sentencesOf(markdown);
  if (saved.file !== document.source || JSON.stringify(sentences) !== JSON.stringify(saved.sentences)) throw new Error(`Sentence identity changed: ${document.id}`);
  const gold = sentences.map((_, index) => {
    const id = `${document.source}#${index}`, wanted = verdicts.get(id);
    return { positive: Number(wanted === true), negative: Number(wanted === false), unknown: Number(wanted === undefined), ticked: ticks.has(id) };
  });
  for (const id of verdicts.keys()) {
    const prefix = `${document.source}#`;
    if (id.startsWith(prefix) && Number(id.slice(prefix.length)) >= sentences.length) throw new Error(`Judgment outside document: ${document.id}`);
  }
  const value = { id: document.id, kind: "wanted", notes: isListNote(markdown), reader, sentences, gold, provenance: { source_file: document.source, markdown_sha256: digest(markdown), annotation_sha256: Object.fromEntries(sourceNames.map((name) => [name, digest(sources[name])])), historical_set: document.historical_set, fresh_holdout: false, unit: "writer-judged sentence", limitations: ["The shipped filter trained on all 18 notes; these are historical transfer checks, not unseen-document accuracy.", "Unjudged lines are unknown, not rejected. Initial ticks identify especially important lines separately from later acceptances.", reader ? "The request uses the current desktop profile's writer name." : "The desktop profile supplies no writer name.", "This judges whether a line should be highlighted, not whether its main/cornerstone/key_fact role is correct."] } };
  validateCase(value);
  const bytes = JSON.stringify(value) + "\n", path = join(output, `${value.id}.json`);
  writeFileSync(path, bytes, { mode: 0o600 });
  cases.push({ id: value.id, kind: value.kind, group: digest(markdown), path, sha256: digest(bytes), notes: value.notes, sentences: sentences.length, positive: gold.reduce((n, g) => n + g.positive, 0), negative: gold.reduce((n, g) => n + g.negative, 0), unknown: gold.reduce((n, g) => n + g.unknown, 0), important: gold.filter((g) => g.ticked).length, historical_set: document.historical_set });
}
if (new Set(cases.map((c) => c.group)).size !== cases.length) throw new Error("Duplicate source documents cannot cross splits");
mkdirSync(resolve(manifestPath, ".."), { recursive: true });
writeFileSync(manifestPath, JSON.stringify({ version: 1, historical_only: true, cases }, null, 2) + "\n");
console.log(JSON.stringify({ cases: cases.length, wanted: cases.reduce((n, c) => n + c.positive, 0), rejected: cases.reduce((n, c) => n + c.negative, 0), unjudged: cases.reduce((n, c) => n + c.unknown, 0), important: cases.reduce((n, c) => n + c.important, 0) }));
