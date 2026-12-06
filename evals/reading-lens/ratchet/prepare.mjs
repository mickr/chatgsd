import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { sentencesIn } from "../../../src/lib/agent/lens/blocks.ts";
import { alignExtract, digest, validateCase } from "./grade.mjs";

const [sourceDirectory, outputDirectory, manifestPath] = process.argv.slice(2);
if (!sourceDirectory || !outputDirectory || !manifestPath) throw new Error("Usage: node --experimental-strip-types prepare.mjs <public source folder> <private case folder> <manifest.json>");
const output = resolve(outputDirectory);
mkdirSync(output, { recursive: true, mode: 0o700 });
const cases = [], rejected = {}, groups = new Set();
const countRejection = (reason) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
const add = (value) => {
  validateCase(value);
  if (groups.has(value.group)) { countRejection("duplicate source"); return; }
  groups.add(value.group);
  const bytes = JSON.stringify(value) + "\n";
  const path = join(output, `${value.id}.json`);
  writeFileSync(path, bytes, { mode: 0o600 });
  cases.push({ id: value.id, kind: value.kind, group: value.group, path, sha256: digest(bytes), sentences: value.sentences.length, positive: value.gold.reduce((n, x) => n + x.positive, 0), negative: value.gold.reduce((n, x) => n + x.negative, 0), unknown: value.gold.reduce((n, x) => n + x.unknown, 0) });
};

const debatePath = join(sourceDirectory, "debatesum-page-000000.json");
const debateBytes = readFileSync(debatePath);
const debate = JSON.parse(debateBytes).rows.map(({ row }) => row);
// Hash order is fixed before any model run, independent of model failures or labels.
debate.sort((a, b) => digest(a["Full-Document"]).localeCompare(digest(b["Full-Document"])));
for (const row of debate) {
  if (cases.filter((c) => c.kind === "roles").length >= 24) break;
  const text = row["Full-Document"];
  const sentences = sentencesIn(text);
  if (sentences.length < 5 || sentences.length > 150) { countRejection("roles outside app sentence limits"); continue; }
  let aligned;
  try { aligned = alignExtract(text, row.Extract); }
  catch (error) { countRejection(error.message); continue; }
  const gold = sentences.map(({ start, end }) => {
    const within = aligned.filter((word) => word.start >= start && word.end <= end);
    return { positive: within.filter((word) => word.selected).length, negative: within.filter((word) => !word.selected).length, unknown: 0 };
  });
  if (!gold.some((g) => g.positive) || !gold.some((g) => g.negative)) { countRejection("roles lacks positive or negative words"); continue; }
  const group = digest(String(row.Citation || text).trim().toLowerCase());
  add({ id: `debate-${digest(text).slice(0, 16)}`, kind: "roles", group, sentences: sentences.map((s) => s.text), gold, reference: { citation: row.Citation, abstract: row.Abstract }, provenance: { dataset: "DebateSum", source_sha256: digest(debateBytes), unit: "human-extracted word", limitation: "Argument-conditioned highlights, not exhaustive whole-note importance or main-role labels. Abstract is grader-only context, not a scored main-idea label." } });
}

const archivePath = join(sourceDirectory, "szeged-uncertainty.zip");
const archiveBytes = readFileSync(archivePath);
const parsed = spawnSync("python3", ["-c", String.raw`
import json, sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as archive:
    root = ET.fromstring(archive.read('wiki.xml'))
rows = []
for document in root.iter('Document'):
    parts = [p for p in document.findall('DocumentPart') if p.get('type') == 'Text']
    sentences = []
    for part in parts:
        for sentence in part.iter('Sentence'):
            text = ''.join(sentence.itertext())
            types = [cue.get('type', '').strip() for cue in sentence.iter('ccue')]
            # Other uncertainty types are unjudged, never negative hedge labels.
            gold = True if 'speculation_modal_probable_' in types else (None if types else False)
            sentences.append({'text': text, 'gold': gold})
    rows.append({'id': document.findtext('DocID'), 'sentences': sentences})
print(json.dumps(rows))
`, archivePath], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
if (parsed.status !== 0) throw new Error(`XML reader failed: ${parsed.stderr}`);
const wiki = JSON.parse(parsed.stdout);
wiki.sort((a, b) => digest(JSON.stringify(a.sentences.map((s) => s.text))).localeCompare(digest(JSON.stringify(b.sentences.map((s) => s.text)))));
for (const document of wiki) {
  if (cases.filter((c) => c.kind === "hedge").length >= 24) break;
  // Avoid transferring a label to a different sentence after app segmentation.
  const mapped = document.sentences.map((row) => ({ ...row, segments: sentencesIn(row.text) }));
  if (mapped.some((row) => row.segments.length !== 1 || row.segments[0].text.trim() !== row.text.trim())) { countRejection("hedge sentence boundary mismatch"); continue; }
  if (mapped.length < 5 || mapped.length > 150) { countRejection("hedge outside app sentence limits"); continue; }
  if (!mapped.some((r) => r.gold === true) || !mapped.some((r) => r.gold === false)) { countRejection("hedge lacks positives or negatives"); continue; }
  const sentences = mapped.map((r) => r.segments[0].text);
  const group = digest(sentences.join("\n").toLowerCase());
  add({ id: `wiki-${group.slice(0, 16)}`, kind: "hedge", group, sentences, gold: mapped.map((r) => ({ positive: Number(r.gold === true), negative: Number(r.gold === false), unknown: Number(r.gold === null) })), provenance: { dataset: "Szeged WikiWeasel", original_id: document.id, source_sha256: digest(archiveBytes), unit: "human-labelled sentence", limitation: "Epistemic uncertainty only. Other uncertainty subclasses are unjudged. Does not label warning usefulness, commitments, questions, or assumptions." } });
}
if (cases.length < 15 || !cases.some((c) => c.kind === "roles") || !cases.some((c) => c.kind === "hedge")) throw new Error("Insufficient aligned cases; do not approve or run");
const manifest = { version: 1, diagnostic_only: true, cases, rejected, limitations: ["Report roles and hedge scores separately; their annotation units differ.", "Public summaries and uncertainty annotations do not establish the writer's wanted-highlight precision or main-role correctness.", "Private notes remain a historical transfer check; all 18 trained the shipped filter and cannot be fresh held-out evidence."] };
mkdirSync(resolve(manifestPath, ".."), { recursive: true });
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
console.log(JSON.stringify({ cases: cases.length, roles: cases.filter((c) => c.kind === "roles").length, hedge: cases.filter((c) => c.kind === "hedge").length, rejected }));
