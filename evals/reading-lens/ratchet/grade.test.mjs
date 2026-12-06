import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alignExtract, digest, evaluateSlot, grade, loadCase, telemetry, TelemetryError } from "./grade.mjs";
import { infer, writeTrainTrace } from "./run.mjs";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFileSync: (path, ...args) => String(path).endsWith("/agent/engineroom/state.json")
      ? JSON.stringify({ server_url: "https://gateway.invalid", session: { token: "disposable-test-token" } })
      : actual.readFileSync(path, ...args),
  };
});

const sentences = [
  "The backup may be incomplete.",
  "The restore completed without errors.",
  "The report lists seven servers.",
  "The team recorded the outcome.",
  "The meeting ended at noon.",
  "The next review starts tomorrow.",
];
const value = { id: "fixture", kind: "hedge", sentences, gold: [{ positive: 1, negative: 0, unknown: 0 }, ...sentences.slice(1).map(() => ({ positive: 0, negative: 1, unknown: 0 }))] };
const measured = { model: "observed-model", usage: { prompt_tokens: 12, completion_tokens: 6 }, finish_reason: "stop" };
const folders = [];
const folder = () => { const path = mkdtempSync(join(tmpdir(), "lens-ratchet-")); folders.push(path); return path; };
afterEach(() => { vi.unstubAllGlobals(); for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("gold mapping", () => {
  it("maps a human deletion-only extract to its unique source words", () => {
    expect(alignExtract("Alpha reduces delays. Beta costs money.", "Alpha reduces delays").map((w) => w.selected)).toEqual([true, true, true, false, false, false]);
  });
  it("refuses repeated phrases with ambiguous highlight locations", () => {
    expect(() => alignExtract("Safety matters. Safety matters.", "Safety matters")).toThrow("Ambiguous");
  });
  it("refuses paraphrases instead of manufacturing extractive labels", () => {
    expect(() => alignExtract("The service stopped.", "The service restarted.")).toThrow("subsequence");
    expect(() => alignExtract("The service stopped.", "")).toThrow("Empty");
  });
  it("detects modified external case data before scoring", () => {
    const path = join(folder(), "case.json"), bytes = JSON.stringify(value);
    writeFileSync(path, bytes);
    const descriptor = { id: value.id, kind: value.kind, path, sha256: digest(bytes) };
    expect(loadCase(descriptor).id).toBe("fixture");
    writeFileSync(path, bytes.replace("incomplete", "complete"));
    expect(() => loadCase(descriptor)).toThrow("digest changed");
  });
});

describe("precision with recall and coverage guards", () => {
  it("gives the reference selection full credit and abstention zero", () => {
    expect(grade(value, [true, false, false, false, false, false])).toMatchObject({ precision: 1, recall: 1, judged_coverage: 1, tp: 1, fp: 0 });
    expect(grade(value, [false, false, false, false, false, false])).toMatchObject({ precision: 0, recall: 0, judged_coverage: 0 });
  });
  it("rejects a confident wrong selection and penalizes selecting everything", () => {
    expect(grade(value, [false, true, false, false, false, false])).toMatchObject({ precision: 0, recall: 0, fp: 1 });
    expect(grade(value, Array(6).fill(true))).toMatchObject({ precision: 1 / 6, recall: 1, fp: 5 });
  });
  it("does not turn unjudged uncertainty subclasses into negative labels", () => {
    const unknown = { ...value, gold: [value.gold[0], { positive: 0, negative: 0, unknown: 1 }, ...value.gold.slice(2)] };
    expect(grade(unknown, [true, true, false, false, false, false])).toMatchObject({ precision: 1, recall: 1, judged_coverage: 0.5, unknown: 1, fp: 0 });
  });
  it("counts unwanted words inside a drawn sentence rather than granting the whole sentence credit", () => {
    const evidence = { ...value, kind: "roles", gold: [{ positive: 2, negative: 3, unknown: 0 }, ...value.gold.slice(1)] };
    expect(grade(evidence, [true, false, false, false, false, false])).toMatchObject({ precision: 0.4, recall: 1, tp: 2, fp: 3 });
  });
  it("grades writer acceptances while protecting original important picks and unknown coverage", () => {
    const writer = { ...value, kind: "wanted", notes: false, reader: "", gold: [
      { positive: 1, negative: 0, unknown: 0, ticked: true },
      { positive: 1, negative: 0, unknown: 0, ticked: false },
      { positive: 0, negative: 1, unknown: 0, ticked: false },
      ...sentences.slice(3).map(() => ({ positive: 0, negative: 0, unknown: 1, ticked: false })),
    ] };
    expect(grade(writer, [true, true, false, false, false, false])).toMatchObject({ wanted_precision: 1, important_recall: 1, recall: 1, judged_coverage: 1 });
    expect(grade(writer, [false, true, true, true, false, false])).toMatchObject({ wanted_precision: 0.5, important_recall: 0, recall: 0.5, judged_coverage: 2 / 3, unknown: 1 });
    expect(grade(writer, Array(6).fill(false))).toMatchObject({ wanted_precision: 0, important_recall: 0, recall: 0, judged_coverage: 0 });
  });
  it("is deterministic and refuses malformed output rather than treating it as abstention", () => {
    const mask = [true, false, false, false, false, false];
    expect(grade(value, mask)).toEqual(grade(value, mask));
    for (const output of ["", "I don't know", "The answer is definitely Paris.", [], [true]]) expect(() => grade(value, output)).toThrow();
  });
});

describe("ratchet trial records", () => {
  it("keeps an induced API failure out of scored results", async () => {
    const written = [];
    await evaluateSlot({ value, rep: 0, infer: async () => { throw new Error("HTTP 503"); }, append: (file, row) => written.push({ file, row }) });
    expect(written).toEqual([{ file: "errors.jsonl", row: { prompt_id: "fixture", rep: 0, failure_class: "inference_or_grader", message: "HTTP 503", attempts: 1 } }]);
  });
  it("fails closed when the gateway returns an answer without served-model telemetry", async () => {
    const written = [];
    await evaluateSlot({ value, rep: 1, infer: async () => ({ drawn: [true, false, false, false, false, false], responses: [{ content: "answer", finish_reason: "stop" }] }), append: (file, row) => written.push({ file, row }) });
    expect(written.map((x) => x.file)).toEqual(["errors.jsonl"]);
    expect(written[0].row.failure_class).toBe("telemetry");
  });
  it("records actual response usage and rejects mixed models or truncated responses", async () => {
    const written = [];
    await evaluateSlot({ value, rep: 0, infer: async () => ({ drawn: [true, false, false, false, false, false], responses: [measured, measured] }), append: (file, row) => written.push({ file, row }) });
    expect(written[0]).toMatchObject({ file: "results.jsonl", row: { model: "observed-model", usage: { input_tokens: 24, output_tokens: 12 }, grade: { precision: 1 } } });
    expect(() => telemetry([measured, { ...measured, model: "another-model" }])).toThrow(TelemetryError);
    expect(() => telemetry([{ ...measured, finish_reason: "length" }])).toThrow(TelemetryError);
  });
  it("writes training transcripts but never held-out transcripts", () => {
    const out = folder(), train = new Set(["train"]), trace = [{ role: "assistant", content: "training only" }];
    writeTrainTrace(out, "test", 0, train, trace);
    expect(existsSync(join(out, "traces"))).toBe(false);
    writeTrainTrace(out, "train", 0, train, trace);
    expect(JSON.parse(readFileSync(join(out, "traces", "train_rep0.json"), "utf8"))).toEqual(trace);
    expect(existsSync(join(out, "traces", "test_rep0.json"))).toBe(false);
  });
});

describe("existing flow adapter", () => {
  it("applies the real curation function to a unanimously labelled hedge", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      const output = body.system.includes("Roles:") ? { roles: [] } : { labels: [{ n: 1, label: "hedge" }] };
      return new Response(JSON.stringify({ ...measured, content: JSON.stringify(output) }));
    }));
    const prediction = await infer(sentences, "hedge");
    expect(prediction.drawn).toEqual([true, false, false, false, false, false]);
    expect(telemetry(prediction.responses).usage).toEqual({ input_tokens: 72, output_tokens: 36 });
  });
});

describe("writer-note visibility", () => {
  it("applies the shipped filter to meeting notes but not prose", async () => {
    const weights = JSON.parse(readFileSync(new URL("../../../src-tauri/src/agent/lens_filter.json", import.meta.url), "utf8"));
    const rejected = weights.parity.find((row) => row.probability < weights.keep_at && row.size >= 5 && row.size <= 150);
    expect(rejected).toBeDefined();
    const lines = Array(rejected.size).fill("Another sentence with no selected role.");
    lines[rejected.place] = rejected.sentence;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      ...measured,
      content: JSON.stringify({ roles: [{ n: rejected.place + 1, role: "main" }] }),
    }))));
    const meeting = await infer(lines, "wanted", { notes: true, reader: rejected.reader });
    expect(meeting.drawn.some(Boolean)).toBe(false);
    const prose = await infer(lines, "wanted", { notes: false, reader: rejected.reader });
    expect(prose.drawn[rejected.place]).toBe(true);
    expect(prose.drawn.filter(Boolean).length).toBe(1);
  }, 10000);
});

it("finishes outstanding vote requests before restoring the transport after a failure", async () => {
  let started = 0, finished = 0;
  const fetch = vi.fn(async () => {
    if (++started === 1) return new Response("Unavailable", { status: 503 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    finished++;
    return new Response(JSON.stringify({ ...measured, content: '{"roles":[]}' }));
  });
  vi.stubGlobal("fetch", fetch);
  await expect(infer(sentences, "roles")).rejects.toThrow("HTTP 503");
  expect(started).toBe(3);
  expect(finished).toBe(2);
  expect(globalThis.fetch).toBe(fetch);
});
