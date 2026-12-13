import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { EvidenceCheck } from "../../../services/evidence";
import { localResearchLabels } from "../lens/meaning";
import { alternatives, researchLens } from "./researchLens";
import type { Claim, Source, WorkerReport } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const premise = "The rollout assumes every team uses the same event format.";
const result = "The first trial processed fifty items of a single event format.";
const question = "Should we expand the trial to all teams?";
const claim = "The trial processed fifty items of a single event format.";
const page = (text: string, id = "source"): Source => ({
  title: "Trial log", id, text, capturedAt: "now", kind: "paste",
});
const source = page(premise);
const second = page(result, "second");
const local = (label: string | null, agreeing = 3) => ({ settledBy: "model", agreeing, label });
const evidence = vi.fn<EvidenceCheck>();
const signal = () => new AbortController().signal;
function observation(): Claim {
  return { text: claim, reason: "No count here.", status: "unsupported", citations: [{
    sourceId: source.id, quote: premise, review: { verdict: "partial", reason: "No count here." },
  }] };
}
const worker: WorkerReport = { task: "Check formats", model: "omlx:a", web: false, gaps: [],
  findings: [{ text: claim, citations: [{ sourceId: source.id, quote: premise }] }] };

beforeEach(() => {
  vi.resetAllMocks();
  evidence.mockResolvedValue(null);
  vi.mocked(invoke).mockImplementation(async (_name, args) => {
    const { sentences } = args as { sentences: string[] };
    return sentences.map(s => local(s === premise ? "assumption" : "claim"));
  });
});

it("uses only the local general vocabulary in small batches, with no surrounding note or hosted fallback", async () => {
  const lines = Array.from({ length: 13 }, (_, i) => "Selected fact " + i);
  await localResearchLabels(lines, signal());
  expect(invoke).toHaveBeenCalledTimes(2);
  for (const [i, batch] of [lines.slice(0, 12), lines.slice(12)].entries()) {
    expect(invoke).toHaveBeenNthCalledWith(i + 1, "lens_label", {
      sentences: batch, context: [], vocabulary: "general", labeller: "local",
    });
  }
});

it("turns strong local marks into questions and ignores weak guesses, padding, or a provider vote", async () => {
  const lens = researchLens(question, signal(), evidence);
  await lens.read([source]);
  expect(lens.guide.focus).toEqual([{ sourceId: source.id, quote: premise, check: expect.stringContaining("overturn") }]);
  for (const row of [local("assumption", 1), local("padding"), local(null, 0), { ...local("claim"), settledBy: "vote" }]) {
    vi.mocked(invoke).mockResolvedValueOnce([row]);
    const uncertain = researchLens(question, signal(), evidence);
    await uncertain.read([source]);
    expect(uncertain.guide.focus).toEqual([]);
  }
});

it("distinguishes source assumptions and proposals from verified observations without hiding objections", async () => {
  const lens = researchLens(question, signal(), evidence);
  const plan = "We should move all teams to the importer.";
  const rows = [premise, plan, result, plan, result].map((quote, i): Claim => ({
    text: i === 4 ? plan : quote, reason: "", status: i === 3 ? "disputed" : "supported",
    citations: [{ sourceId: "source", quote, review: { verdict: i === 3 ? "contradicts" : "supports", reason: "Checked" } }],
  }));
  vi.mocked(invoke).mockResolvedValueOnce([local("assumption"), local("recommendation")]);
  await lens.separateProposals(rows);
  expect(rows.map(c => c.sourceRole)).toEqual(["assumption", "proposal", undefined, undefined, undefined]);
  expect(rows[3].status).toBe("disputed");
});

it("uses a failed worker check to find another original passage, without turning the worker into a citation", async () => {
  const lens = researchLens(question, signal(), evidence);
  evidence.mockResolvedValueOnce(["unknown"]);
  await lens.challenge([worker, worker], [source, second]);
  expect(evidence).toHaveBeenCalledExactlyOnceWith([{ claim, passage: premise }]);
  expect(lens.guide.challenges).toEqual([{ observation: claim, check: expect.stringContaining("Narrow"),
    passages: [{ sourceId: second.id, quote: result }] }]);
  expect(lens.summary()).toMatchObject({ workerChecks: 1, recovered: 0 });
});

it("searches beyond the initial excerpts and deduplicates copied passages", () => {
  const text = Array.from({ length: 30 }, (_, i) => "Expand the trial to all teams. A different discussion for team " + i + ".").join("\n\n");
  const options = alternatives(question, claim, [source, page(text + "\n\n" + result, "long"), second], [{ sourceId: source.id, quote: premise }]);
  expect(options.filter(item => item.quote === result)).toHaveLength(1);
  expect(options.some(item => item.quote === premise)).toBe(false);
});

it.each(["supports", "contradicts"] as const)("requires an independent check before replacing an insufficient passage (%s)", async verdict => {
  const lens = researchLens(question, signal(), evidence);
  evidence.mockResolvedValue([verdict]);
  const claims = [observation()];
  const original = observation();
  const status = verdict === "supports" ? "supported" : "disputed";
  await lens.revisit(claims, [source, second], async items => {
    expect(claims[0]).toEqual(original);
    expect(items[0].citations).toEqual([{ sourceId: "second", quote: result }]);
    return items.map(c => ({ ...c, status, citations: c.citations.map(q => ({ ...q, review: { verdict, reason: "Rechecked" } })) }));
  });
  expect(claims[0]).toMatchObject({ text: claim, status, reason: "Rechecked", citations: [{ sourceId: second.id, quote: result }] });
  expect(lens.summary()).toMatchObject({ additionalChecks: 1, replaced: [{ claim, previous: { quote: premise }, reason: "No count here." }] });
});

it("does not shop for a better verdict on conflicts, failed checks, decisions, hypotheses or uncited statements", async () => {
  const lens = researchLens(question, signal(), evidence);
  const conflict = observation();
  conflict.citations[0].review!.localConflict = true;
  const unchecked = observation();
  unchecked.citations[0].review!.verdict = "unchecked";
  const claims = [conflict, unchecked, { ...observation(), citations: [] },
    ...(["decision", "hypothesis", "supported", "disputed"] as const).map(status => ({ ...observation(), status }))];
  const verify = vi.fn();
  await lens.revisit(claims, [source, second], verify);
  expect(verify).not.toHaveBeenCalled();
  expect(evidence).not.toHaveBeenCalled();
});

it("keeps the original when the independent check disagrees or the evidence model cannot run", async () => {
  const lens = researchLens(question, signal(), evidence);
  const claims = [observation()];
  evidence.mockResolvedValueOnce(["supports"]).mockRejectedValueOnce(new Error("missing"));
  const verify = vi.fn().mockResolvedValue([{ ...observation(), status: "supported" }]);
  await lens.revisit(claims, [source, second], verify);
  await lens.revisit(claims, [source, second], verify);
  expect(claims).toEqual([observation()]);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(lens.summary()?.recovered).toBe(0);
});

it.each(["supports", "contradicts"] as const)("keeps conflicting evidence out of the rewrite path (%s)", async answer => {
  const lens = researchLens(question, signal(), evidence);
  const claims = [observation()];
  evidence.mockResolvedValue([answer]);
  await lens.revisit(claims, [source, second], async items => items.map(c => ({
    ...c, status: answer === "supports" ? "disputed" : "supported",
    citations: c.citations.map(q => ({ ...q, review: { verdict: answer === "supports" ? "contradicts" : "supports", reason: "Check" } })),
  })));
  expect(evidence).toHaveBeenCalledOnce();
  const request = vi.fn();
  await lens.narrow({ title: "", map: "", markdown: claim, claims, gaps: [] }, request, vi.fn());
  expect(request).not.toHaveBeenCalled();
  expect(claims).toEqual([observation()]);
});

it("stops before the next local batch and never uses an incomplete response", async () => {
  const control = new AbortController();
  vi.mocked(invoke).mockImplementationOnce(async () => { control.abort(); return []; });
  await expect(localResearchLabels(Array(13).fill(claim), control.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenCalledTimes(1);
  vi.mocked(invoke).mockResolvedValueOnce([]);
  const lens = researchLens(question, signal(), evidence);
  await lens.read([source]);
  expect(lens.summary()).toBeUndefined();
});
