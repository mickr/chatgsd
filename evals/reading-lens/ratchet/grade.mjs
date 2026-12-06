import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const words = (text) => [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].map((match) => ({ text: match[0].toLowerCase(), start: match.index, end: match.index + match[0].length }));

// Accept only a unique deletion-only alignment. Repeated phrases must not silently pick a different occurrence.
export function alignExtract(document, extract) {
  const source = words(document), picked = words(extract);
  if (!source.length || !picked.length) throw new Error("Empty evidence or extract");
  const forward = [], backward = [];
  let cursor = 0;
  for (const word of picked) {
    while (cursor < source.length && source[cursor].text !== word.text) cursor++;
    if (cursor === source.length) throw new Error("Extract is not a subsequence of the document");
    forward.push(cursor++);
  }
  cursor = source.length - 1;
  for (let i = picked.length - 1; i >= 0; i--) {
    while (cursor >= 0 && source[cursor].text !== picked[i].text) cursor--;
    backward[i] = cursor--;
  }
  if (forward.some((place, i) => place !== backward[i])) throw new Error("Ambiguous extract alignment");
  const selected = new Set(forward);
  return source.map((word, i) => ({ ...word, selected: selected.has(i) }));
}

export function loadCase(descriptor) {
  const bytes = readFileSync(descriptor.path);
  if (digest(bytes) !== descriptor.sha256) throw new Error(`Case digest changed: ${descriptor.id}`);
  const value = JSON.parse(bytes);
  validateCase(value);
  if (value.id !== descriptor.id || value.kind !== descriptor.kind) throw new Error("Case identity changed");
  return value;
}

export function validateCase(value) {
  if (!value || !["roles", "hedge", "wanted"].includes(value.kind) || typeof value.id !== "string") throw new Error("Invalid case identity");
  if (!Array.isArray(value.sentences) || value.sentences.length < 5 || value.sentences.length > 150 || value.sentences.some((s) => typeof s !== "string" || !s.trim())) throw new Error("Expected 5–150 nonempty sentences");
  if (!Array.isArray(value.gold) || value.gold.length !== value.sentences.length) throw new Error("Gold rows do not match sentences");
  if (value.kind === "wanted" && (typeof value.notes !== "boolean" || typeof value.reader !== "string")) throw new Error("Missing writer context");
  for (const row of value.gold) {
    if (!row || !Number.isInteger(row.positive) || !Number.isInteger(row.negative) || !Number.isInteger(row.unknown) || Math.min(row.positive, row.negative, row.unknown) < 0 || row.positive + row.negative + row.unknown === 0) throw new Error("Invalid annotation counts");
    if (value.kind === "wanted" && (row.positive + row.negative + row.unknown !== 1 || typeof row.ticked !== "boolean" || (row.ticked && row.positive !== 1))) throw new Error("Invalid writer sentence judgment");
  }
}

// Roles use human-extracted word counts; hedges use human-labelled sentence counts.
// They are separate strata and must never be described as one accuracy measure.
export function grade(value, drawn) {
  validateCase(value);
  if (!Array.isArray(drawn) || drawn.length !== value.sentences.length || drawn.some((x) => typeof x !== "boolean")) throw new Error("Invalid drawn mask");
  let tp = 0, fp = 0, unknown = 0, positives = 0, important = 0, importantDrawn = 0;
  for (let i = 0; i < drawn.length; i++) {
    const row = value.gold[i];
    positives += row.positive;
    if (row.ticked) { important++; if (drawn[i]) importantDrawn++; }
    if (drawn[i]) { tp += row.positive; fp += row.negative; unknown += row.unknown; }
  }
  const selected = tp + fp + unknown;
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = positives ? tp / positives : 0;
  return {
    precision,
    recall,
    [`${value.kind}_precision`]: precision,
    [`${value.kind}_recall`]: recall,
    ...(value.kind === "wanted" ? { important_recall: important ? importantDrawn / important : 0, important, important_drawn: importantDrawn } : {}),
    judged_coverage: selected ? (tp + fp) / selected : 0,
    tp, fp, unknown, positives,
    drawn_sentences: drawn.filter(Boolean).length,
  };
}

export class TelemetryError extends Error {}

export function telemetry(responses) {
  if (!responses.length) throw new TelemetryError("No upstream responses observed");
  const models = new Set();
  const usage = { input_tokens: 0, output_tokens: 0 };
  for (const response of responses) {
    const input = response.usage?.prompt_tokens ?? response.usage?.input_tokens;
    const output = response.usage?.completion_tokens ?? response.usage?.output_tokens;
    if (typeof response.model !== "string" || !response.model || !Number.isInteger(input) || input < 0 || !Number.isInteger(output) || output < 0) throw new TelemetryError("Gateway omitted served model or token usage");
    if (response.finish_reason !== "stop") throw new TelemetryError("Completion did not finish normally");
    models.add(response.model);
    usage.input_tokens += input;
    usage.output_tokens += output;
  }
  if (models.size !== 1) throw new TelemetryError("Served model changed within a trial");
  return { model: [...models][0], usage };
}

export async function evaluateSlot({ value, rep, infer, append }) {
  const started = performance.now();
  try {
    const prediction = await infer(value.sentences, value.kind, { notes: value.notes ?? false, reader: value.reader ?? "" });
    const measured = telemetry(prediction.responses);
    const scored = grade(value, prediction.drawn);
    const row = { prompt_id: value.id, rep, prompt: value.id, tags: [value.kind], grade: scored, status: "ok", ...measured, latency_s: (performance.now() - started) / 1000 };
    await append("results.jsonl", row);
    return { row, trace: prediction.trace };
  } catch (error) {
    const failure = { prompt_id: value.id, rep, failure_class: error instanceof TelemetryError ? "telemetry" : "inference_or_grader", message: error.message, attempts: 1 };
    await append("errors.jsonl", failure);
    return { error: failure };
  }
}
