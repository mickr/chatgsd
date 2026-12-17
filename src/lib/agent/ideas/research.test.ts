import { beforeEach, expect, it, vi } from "vitest";
import { checkEvidence, evidenceModelStatus } from "../../../services/evidence";
import { localResearchLabels } from "../lens/meaning";
import { resolveNoteReferences } from "../../../services/semantic";
import { investigateQuestion, researchRequest } from "./guided";
import { runResearch, type Assignment } from "./research";
import type { IdeaEntry } from "./sources";
import type { InvestigationReply, Source } from "./types";

vi.mock("../../../services/evidence", () => ({ checkEvidence: vi.fn(), evidenceModelStatus: vi.fn() }));
vi.mock("../../../services/semantic", () => ({ resolveNoteReferences: vi.fn() }));
vi.mock("../lens/meaning", () => ({ localResearchLabels: vi.fn() }));

const profile = { token: "desk", isolated: true, identity: null, research: true, projects: false, skills: false, mcp: true, computer: false };
const passage = "Five of the eight reports include a timestamp.";
const source: Source = { id: "snapshot", kind: "url", origin: "https://example.org/log",
  title: "Five reports", text: passage, capturedAt: "2026-06-03" };
const assignment: Assignment = { question: "Do we have all the timestamps?", artifact: "research", sources: [],
  route: { researcher: "er:author", reviewer: "agy:critic", web: true } };
const report = { title: "Timestamp coverage", markdown: "## Findings\n\nThe pilot has incomplete coverage.",
  map: { nodes: ["Pilot", "Timestamps"], edges: [{ from: 0, to: 1 }] },
  claims: [{ text: passage, status: "supported", reason: "Pilot data.", citations: [{ quote: passage }] }] };
const checks = { checks: [{ id: "C1", covered: true,
  citations: [{ id: "C1.1", verdict: "supports", reason: "Direct count." }] }] };
const reply = (value: unknown, sources: Source[] = []): InvestigationReply => ({ text: JSON.stringify(value), sources, failures: [] });
const investigate = vi.fn<Parameters<typeof runResearch>[2]>();
const progress = vi.fn();
const run = (params: Partial<Assignment> = {}, signal = new AbortController().signal) =>
  runResearch({ ...assignment, ...params }, profile, investigate, signal, progress);
const attached = { route: { ...assignment.route, web: false }, sources: [source] };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(evidenceModelStatus).mockResolvedValue({ installed: false, bytes: 10, progress: null });
});

it("hands the writer remapped originals and keeps worker opinions out of citation review", async () => {
  const workers = [{ model: "pi-omlx:reader", task: "Find a timestamp" }, { model: "omlx:reader", task: "Look for errors" }];
  investigate.mockImplementation(async (_prompt, _signal, activity, review, target) => {
    if (target?.swarmId) {
      if (target.piSources) activity?.("search_sources");
      return reply({ findings: [{ text: "Private worker hypothesis", citations: [{ ref: "P1.1" }] }] });
    }
    if (review) return reply(checks);
    return reply({ ...report, claims: [{ ...report.claims[0], citations: [{ ref: "Q1" }] }] });
  });
  const result = await run({ ...attached, route: { researcher: "omlx:author", reviewer: "omlx:critic", workers, web: false } });
  const [pi, direct, writer, reviewer] = investigate.mock.calls;
  expect(pi[4]).toEqual({ model: workers[0].model, web: false, piSources: [passage], swarmId: expect.any(String) });
  expect(direct[4]).toEqual({ model: workers[1].model, web: false, swarmId: pi[4]!.swarmId });
  expect(direct[0]).not.toContain(workers[0].task);
  expect(writer.slice(3)).toEqual([false, { model: "omlx:author", web: false }]);
  expect(writer[0]).toContain('"workerLeads"');
  expect(writer[0]).toContain("Private worker hypothesis");
  expect(writer[0]).toContain(JSON.stringify({ ref: "Q1", sourceId: "S1", quote: passage }));
  expect(reviewer.slice(3)).toEqual([true, { model: "omlx:critic", web: false }]);
  expect(reviewer[0]).toContain(passage);
  expect(reviewer[0]).not.toMatch(/Private worker hypothesis|Find a timestamp|Look for errors/);
  expect(result.report.workers).toMatchObject([{ searches: 1 }, { model: "omlx:reader" }]);
  expect(result.report.claims[0]).toMatchObject({ status: "supported", citations: [{ sourceId: source.id, quote: passage }] });
});

it("gives each hosted worker the web grant and deduplicates the same page before the lead reads it", async () => {
  const workers = ["Find a primary source", "Look for a second source"].map(task => ({ task, model: "er:deepseek-v4p1-flash" }));
  let n = 0;
  investigate.mockImplementation(async (_prompt, _signal, activity, review, target) => {
    if (!target?.swarmId) return reply(review ? checks : report);
    const page = { ...source, id: "snapshot-" + ++n };
    activity?.("web_fetch", page);
    return reply({ findings: [{ text: passage, citations: [{ sourceId: null, quote: passage }] }] }, [page]);
  });
  const result = await run({ route: { ...assignment.route, workers } });
  expect(investigate.mock.calls.map(call => call[4]?.web)).toEqual([true, true, false, false]);
  expect(result.sources).toEqual([{ ...source, id: "snapshot-1" }]);
  expect(result.report.workers?.map(w => w.findings[0].citations)).toEqual(
    workers.map(() => [{ sourceId: "snapshot-1", quote: passage }]));
  expect(result.report.claims[0].status).toBe("supported");
});

it("rejects unapproved tool output from a local worker without leaking it to a hosted lead", async () => {
  const workers = [{ model: "omlx:reader", task: "Summarize" }, { model: "er:open", task: "Compare" }];
  investigate.mockImplementation(async (_prompt, _signal, _activity, review, target) => {
    if (!target?.swarmId) return reply(review ? checks : report);
    if (target.model === "omlx:reader") return reply({ findings: [{ text: "Forbidden observation" }] },
      [{ ...source, id: "foreign", text: "Unauthorized data" }]);
    return reply({ findings: [{ text: passage, citations: [{ ref: "P1.1" }] }] });
  });
  const result = await run({ ...attached, route: { ...assignment.route, workers } });
  expect(investigate.mock.calls.map(call => call[4]?.web)).toEqual([false, true, false, false]);
  expect(result.sources).toEqual([source]);
  expect(result.report.workers?.[0]).toMatchObject({ failed: true, findings: [] });
  expect(result.report.gaps.join(" ")).toContain("Worker 1 did not finish");
  expect(JSON.stringify([result, ...investigate.mock.calls])).not.toMatch(/Forbidden observation|Unauthorized data/);
});

it("directs workers at the original passages and uses the local evidence result to challenge a lead before drafting", async () => {
  const first = "The pilot assumes every team uses the same event format.";
  const second = "The pilot included only a single event format across the two teams.";
  const workers = ["Study the claim", "Check the numbers"].map(task => ({ model: "omlx:a", task }));
  vi.mocked(localResearchLabels).mockImplementation(async lines => lines.map(line => line === first ? "assumption" : "support"));
  vi.mocked(evidenceModelStatus).mockResolvedValue({ installed: true, bytes: 105, progress: null });
  vi.mocked(checkEvidence).mockImplementation(async (_token, pairs) => pairs.map(() => "unknown"));
  investigate.mockImplementation(async (_prompt, _signal, _activity, review, target) => {
    if (target?.swarmId) return reply({ findings: [{ text: "The pilot proved every event format works.", citations: [{ ref: "P1.1" }] }] });
    if (review) return reply(checks);
    return reply({ ...report, claims: [] });
  });
  const result = await run({ localLens: true, sources: [{ ...source, text: first }, { ...source, id: "second", text: second }],
    route: { researcher: "omlx:a", reviewer: "omlx:a", workers, web: false } });
  const [one, two, lead] = investigate.mock.calls.map(call => call[0]);
  expect(one).toContain('"inspect":{"ref":"P1.1","check":"What would have to be true');
  expect(two).toContain('"inspect":{"ref":"P2.1","check":"Check what was measured');
  expect(lead).toContain("The quote may cover only part");
  expect(lead).toContain("one concrete observation that would change it");
  expect(lead).toContain('"questionsToResolve"');
  expect(result.report.lens).toMatchObject({ workerChecks: 1 });
  expect(result.report.claims).toHaveLength(0);
  expect(checkEvidence).toHaveBeenCalledTimes(1);
});

it.each(["local", "hosted", "failed", "fabricated"] as const)("returns an overstatement to the selected local writer just once (%s)", async mode => {
  const quote = "A pilot with two teams processed 50 records from a single format.";
  const weak = "The pilot tested only two teams with a single format.";
  const after = "The pilot processed 50 records with two teams using a single format.";
  const markdown = "Hold the rollout. " + weak + " Test each remaining format first.";
  const first = { ...report, markdown, claims: [{ ...report.claims[0], text: weak, citations: [{ ref: "P1.1" }] }] };
  vi.mocked(localResearchLabels).mockImplementation(async lines => lines.map(() => "claim"));
  vi.mocked(evidenceModelStatus).mockResolvedValue({ installed: true, bytes: 105, progress: null });
  vi.mocked(checkEvidence).mockResolvedValue(["supports"]);
  investigate.mockImplementation(async (prompt, _signal, _activity, review) => {
    if (review) {
      if (prompt.includes(weak)) return reply({ checks: [{ id: "C1", covered: false, citations: [
        { id: "C1.1", verdict: "partial", reason: "Only is too strong." },
      ] }] });
      return reply(checks);
    }
    if (prompt.includes("One factual sentence")) {
      if (mode === "failed") throw new Error("Local writer unavailable");
      return reply({ sentence: mode === "fabricated" ? after.replace("50", "5000") : after });
    }
    return reply(first);
  });
  const result = await run({ localLens: true, sources: [{ ...source, text: quote }], route: {
    researcher: mode === "hosted" ? "er:writer" : "omlx:writer", reviewer: "omlx:critic", web: false,
  } });
  if (mode !== "local") {
    expect(result.report.markdown).toBe(markdown);
    expect(result.report.claims[0].status).toBe("unsupported");
    expect(investigate).toHaveBeenCalledTimes(mode === "hosted" ? 2 : 3);
    return;
  }
  expect(investigate.mock.calls.map(call => call[4])).toEqual(
    ["writer", "critic", "writer", "critic"].map(model => ({ model: "omlx:" + model, web: false })));
  expect(investigate.mock.calls[2][0]).toContain("Only is too strong.");
  expect(investigate.mock.calls[3][0]).not.toContain("Only is too strong.");
  expect(result.report.markdown).toBe(markdown.replace(weak, after));
  expect(result.report.claims[0]).toMatchObject({ text: after, status: "supported", citations: [{ quote }] });
  expect(result.report.lens?.revisions).toEqual([{ before: weak, after, reason: "Only is too strong." }]);
});

it.each(["local", "hosted", "veto", "missing"] as const)("asks a fresh local reviewer to compare proposed tests (%s)", async mode => {
  const original = "Test the next report. If it passes, publish all reports.";
  const proposal = "Check every report for a timestamp. Publish only reports with valid timestamps.";
  const problem = "A single sample leaves the other reports unchecked.";
  const draft = { ...report, markdown: passage + " " + original, gaps: ["Three timestamps are missing."],
    claims: [{ ...report.claims[0], citations: [{ ref: "P1.1" }] }] };
  vi.mocked(localResearchLabels).mockImplementation(async lines => lines.map(line => line.startsWith("Test") ? "recommendation" : "support"));
  vi.mocked(evidenceModelStatus).mockResolvedValue({ installed: mode !== "missing", bytes: 100, progress: null });
  vi.mocked(checkEvidence).mockResolvedValue(["supports"]);
  investigate.mockImplementation(async (prompt, _signal, _activity, review) => {
    if (review) return reply(checks);
    if (prompt.startsWith("You are checking a draft decision")) return reply({ problem, proposal });
    if (prompt.startsWith("Compare two proposed tests")) return reply({
      prefer: "B", addressesGap: true, proportionate: mode !== "veto", noNewClaims: true,
    });
    return reply(draft);
  });
  const result = await run({ question: "Should we publish the reports?", localLens: true, sources: [source],
    route: { researcher: "omlx:author", reviewer: mode === "hosted" ? "er:critic" : "omlx:critic", web: false } });
  expect(result.report.markdown).toBe(passage + " " + (mode === "local" ? proposal : original));
  expect(result.report.claims[0]).toMatchObject({ text: passage, status: "supported" });
  if (mode === "hosted" || mode === "missing") {
    expect(investigate).toHaveBeenCalledTimes(2);
    return;
  }
  expect(investigate).toHaveBeenCalledTimes(4);
  expect(investigate.mock.calls[2].slice(3)).toEqual([false, { model: "omlx:author", web: false }]);
  const judge = investigate.mock.calls[3];
  expect(judge.slice(3)).toEqual([false, { model: "omlx:critic", web: false }]);
  expect(judge[0]).toContain(original);
  expect(judge[0]).toContain(proposal);
  expect(judge[0]).not.toContain(problem);
  expect(result.report.lens?.decision).toEqual(mode === "local" ? { before: original, after: proposal, reason: problem } : undefined);
});

it("removes private passage handles from prose while preserving source quotations and unrelated identifiers", async () => {
  const text = "A revision (P9.4) was published in Q1 for the pilot.";
  const draft = { ...report,
    markdown: text + " See the pilot (P1.1). Check (Q3) separately [P1.1].",
    claims: [{ ...report.claims[0], text: text + " (P1.1)", reason: "P1.1 says the pilot was updated.", citations: [{ ref: "P1.1" }] }],
  };
  investigate.mockImplementation(async (_prompt, _signal, _activity, review) => reply(review ? checks : draft));
  const result = await run({ ...attached, sources: [{ ...source, text }] });
  expect(result.report.markdown).toBe(text + " See the pilot. Check (Q3) separately.");
  expect(result.report.claims[0]).toMatchObject({ text, reason: "The source says the pilot was updated.", citations: [{ quote: text }] });
});

it("uses the selected researcher and a separate tool-free reviewer, with live page receipts", async () => {
  investigate.mockImplementationOnce(async (_prompt, _signal, activity) => {
    activity?.("research");
    activity?.("web_fetch", source);
    return reply(report, [source]);
  }).mockResolvedValue(reply(checks));
  const result = await run();
  const [writer, reviewer] = investigate.mock.calls;
  expect(writer[0]).toContain(assignment.question);
  expect(writer.slice(3)).toEqual([false, { model: "er:author", web: true }]);
  expect(reviewer.slice(3)).toEqual([true, { model: "agy:critic", web: false }]);
  expect(reviewer[0]).toContain(passage);
  expect(reviewer[0]).not.toContain(assignment.question);
  expect(reviewer[0]).not.toContain(report.markdown);
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: "draft", activity: "web_fetch", sources: [source] }));
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: "verify", sources: [source] }));
  expect(result.report.claims[0]).toMatchObject({ status: "supported", citations: [{ sourceId: source.id,
    review: { verdict: "supports" } }] });
});

it("uses attached text without fetching or pretending a pasted origin was opened", async () => {
  const clip = { ...source, kind: "paste" as const, origin: "https://example.org/private-marker" };
  investigate.mockResolvedValueOnce(reply(report)).mockResolvedValue(reply(checks));
  const result = await run({ ...attached, sources: [clip] });
  expect(investigate.mock.calls.every(call => !call[4]?.web && !call[0].includes("example.org"))).toBe(true);
  expect(investigate.mock.calls[0][0]).toContain(passage);
  expect(result.sources).toEqual([clip]);
  expect(resolveNoteReferences).not.toHaveBeenCalled();
});

it("binds a reference to the exact original passage even with Markdown, whitespace and another copy", async () => {
  const quote = "### \\~48%\n\nof the review was completed\u00a0before the pilot.";
  const first = { ...source, text: quote, origin: "https://example.org/log?unshared" };
  const copy = { ...source, id: "copy", text: quote, origin: "https://mirror.example.org/" };
  investigate.mockResolvedValueOnce(reply({ ...report, claims: [{ ...report.claims[0],
    text: "About 48% of the review was completed before the pilot.", citations: [{ ref: "P2.1" }] }] }))
    .mockResolvedValue(reply(checks));
  const result = await run({ ...attached, sources: [first, copy] });
  const prompt = investigate.mock.calls[0][0];
  expect(prompt).toContain(JSON.stringify({ ref: "P2.1", quote }));
  expect(prompt).toContain('"hostname":"mirror.example.org"');
  expect(prompt).not.toContain("unshared");
  expect(result.report.claims[0]).toMatchObject({ status: "supported", citations: [{ sourceId: "copy", quote }] });
  expect(investigate.mock.calls[1][0]).toContain(JSON.stringify(quote));
});

it("does not resolve made-up passage IDs, modified references, or a reference absent on a later run", async () => {
  const cite = (citation: unknown) => reply({ ...report,
    claims: [{ ...report.claims[0], citations: [citation] }] });
  investigate.mockResolvedValueOnce(cite({ ref: "P1.2" }))
    .mockResolvedValueOnce(cite({ ref: "P1.1", quote: "A rewritten claim." }))
    .mockResolvedValueOnce(cite({ ref: "P1.1" }));
  for (const request of [attached, attached, assignment]) {
    expect((await run(request)).report.claims[0]).toMatchObject({ status: "unsupported", citations: [] });
  }
  expect(investigate).toHaveBeenCalledTimes(3);
});

it("retrieves a requested percentage buried below product navigation without mixing separate excerpts", async () => {
  const image = "![Sample](https://example.org/media/Pilot-Review.png)";
  const navigation = Array.from({ length: 17 }, (_, i) => "## Pilot Review " + i + "\n\n" + image + "\n\n" + "Navigation links. ".repeat(14));
  const text = [...navigation, "## Findings\n\n" + image, "The sample showed 9% of the reviews had no timestamps."].join("\n");
  investigate.mockResolvedValueOnce(reply({ ...report, claims: [] }));
  await run({ ...attached, question: "What percentage did the Pilot Review find?", sources: [{ ...source, text }] });
  const prompt = investigate.mock.calls[0][0];
  expect(prompt).toContain("9% of the reviews");
  expect(prompt).not.toContain("Pilot-Review.png");
  const { sources } = JSON.parse(prompt.split("\n").pop()!);
  for (const { quote } of sources[0].passages) expect(text).toContain(quote);
});

it("cannot upgrade a plausible claim from a search snippet, a missing quotation or a reviewer tool read", async () => {
  investigate.mockResolvedValueOnce(reply(report));
  const noReads = await run();
  expect(noReads.report.claims[0].status).toBe("unsupported");
  expect(noReads.report.gaps[0]).toContain("unverified");
  expect(investigate).toHaveBeenCalledTimes(1);
  investigate.mockResolvedValueOnce(reply(report)).mockResolvedValue(reply(checks, [source]));
  const outside = await run(attached);
  expect(outside.report.claims[0]).toMatchObject({ status: "unsupported", citations: [{ review: { verdict: "unchecked" } }] });
});

it("passes a supported single quote through the optional local model, which can withhold support", async () => {
  vi.mocked(evidenceModelStatus).mockResolvedValue({ installed: true, bytes: 10, progress: null });
  vi.mocked(checkEvidence).mockResolvedValue(["unknown"]);
  investigate.mockResolvedValueOnce(reply(report)).mockResolvedValue(reply(checks));
  const result = await run(attached);
  expect(checkEvidence).toHaveBeenCalledWith("desk", [{ claim: passage, passage }], expect.any(AbortSignal));
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ stage: "verify", local: true }));
  expect(result.report.claims[0].status).toBe("unsupported");
});

it("fails closed on empty input, stale local passages, missing grants and excluded parent material", async () => {
  await expect(run({ ...attached, sources: [] })).rejects.toThrow("Attach");
  await expect(runResearch(assignment, { ...profile, research: false }, investigate, new AbortController().signal, progress))
    .rejects.toThrow("access changed");
  await expect(run({ sources: [{ ...source, kind: "service" }] })).rejects.toThrow("outside");
  await expect(run({ sources: [{ ...source, kind: "project" }] })).rejects.toThrow("outside");
  vi.mocked(resolveNoteReferences).mockResolvedValue([]);
  await expect(run({ sources: [{ ...source, kind: "note", origin: "pilot.md" }] })).rejects.toThrow("changed");
  const parent: IdeaEntry = { id: "previous", intent: "research", artifact: "research", research: assignment.route,
    noteHash: "old", idea: "Test", createdAt: "yesterday", sources: [source],
    report: { title: "Old", map: "", markdown: "Prior paraphrase", claims: [], gaps: [] } };
  await expect(run({ parent })).rejects.toThrow("source changed");
  await expect(run({ parent, sources: [{ ...source, text: "A different passage" }] })).rejects.toThrow("source changed");
  expect(investigate).not.toHaveBeenCalled();
});

it("rejects an out-of-scope read and discards a late response after Stop", async () => {
  investigate.mockResolvedValueOnce(reply(report, [source]));
  await expect(run(attached)).rejects.toThrow("Unexpected access");
  const controller = new AbortController();
  let resolve!: (result: InvestigationReply) => void;
  investigate.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = run({}, controller.signal);
  await vi.waitFor(() => expect(resolve).toBeDefined());
  controller.abort();
  resolve(reply(report, [source]));
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(investigate).toHaveBeenCalledTimes(2);
});

it("keeps the original team and date through gap searches and preserves checked results on a malformed follow-up", async () => {
  const question = "Check the Design team in March. Correction: exclude April.";
  const route = { ...assignment.route, reviewer: assignment.route.researcher };
  let drafts = 0;
  investigate.mockImplementation(async (prompt, _signal, _activity, review) => {
    expect(prompt).toContain(question);
    if (review) return reply(checks);
    if (++drafts === 1) return reply({ ...report, gaps: ["Was the collection method changed?"] }, [source]);
    return reply({ invalid: true });
  });
  const result = await investigateQuestion({ ...assignment, question, route }, "draft", profile, investigate,
    new AbortController().signal, progress, true);
  expect(drafts).toBeGreaterThan(1);
  expect(result.sources).toEqual([source]);
  expect(result.report.claims[0].citations[0].review?.verdict).toBe("supports");
  expect(result.report.gaps.join(" ")).toContain("follow-up could not be completed");
});

it("stops searching when a mirror repeats the same passage and keeps the first citation id", async () => {
  let reads = 0;
  investigate.mockImplementation(async (_prompt, _signal, _activity, review) => {
    if (review) return reply(checks);
    const page = ++reads === 1 ? source : { ...source, origin: "https://example.net/copy", id: "mirror" };
    return reply({ ...report, gaps: ["Missing date " + reads] }, [page]);
  });
  const result = await investigateQuestion(assignment, "draft", profile, investigate, new AbortController().signal, progress, true);
  expect(reads).toBe(2);
  expect(result.sources).toEqual([source]);
  expect(result.report.claims[0].citations[0].sourceId).toBe(source.id);
});

it("cannot turn a cancelled follow-up into a saved report", async () => {
  const controller = new AbortController();
  let reads = 0;
  investigate.mockImplementation(async (_prompt, _signal, _activity, review) => {
    if (review) return reply(checks);
    if (++reads === 2) controller.abort();
    return reply({ ...report, gaps: ["Find the date"] }, [source]);
  });
  await expect(investigateQuestion(assignment, "draft", profile, investigate, controller.signal, progress, true))
    .rejects.toMatchObject({ name: "AbortError" });
});

it("only routes explicit investigations into research", () => {
  expect(researchRequest("Research this note only. Who took part?")).toBe(true);
  expect(researchRequest("Check the two pilot notes I attached.")).toBe(true);
  expect(researchRequest("Please find independent evidence for these figures.")).toBe(true);
  expect(researchRequest("Can I say this?")).toBe(false);
  expect(researchRequest("A little less formal.")).toBe(false);
  expect(researchRequest("Replace the selected paragraph.")).toBe(false);
});

it.each(["https://example.org/reports?team=support", "https://example.org/support?team=support"])(
  "preserves reviewed evidence from %s",
  async origin => {
    const another = "Seven of the Support reports have timestamps.";
    const design = { ...source, origin: "https://example.org/reports?team=design" };
    const support = { ...source, origin, id: "support", text: another, title: "Support" };
    let rounds = 0;
    investigate.mockImplementation(async (_prompt, _signal, _activity, review) => {
      if (review) return reply(checks);
      if (++rounds === 1) return reply({ ...report, gaps: ["Check Support."] }, [design]);
      return reply(
        { ...report, claims: [{ ...report.claims[0], text: another, citations: [{ quote: another }] }], gaps: [] },
        [support],
      );
    });
    const result = await investigateQuestion(
      assignment,
      "draft",
      profile,
      investigate,
      new AbortController().signal,
      progress,
      true,
    );
    expect(rounds).toBeGreaterThanOrEqual(2);
    expect(result.sources.map(s => s.origin)).toContain(origin);
    expect(result.report.claims.map(c => c.text)).toContain(another);
  },
);
