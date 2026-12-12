import { describe, expect, it, vi } from "vitest";
import { runIdea, sanitizeIdeaMarkdown } from "./workflow";
import type { Claim, IdeaInput, IdeaProgress, Investigate, InvestigationReply, Source } from "./types";

const initial: IdeaInput = {
  intent: "develop", artifact: "design", idea: "Stage a charging queue so swimmers can start on time.",
  sources: [], web: false,
};
const draft = {
  title: "Charging queue",
  markdown: "# Charging queue\n\nTrial the queue with the early group.",
  map: { nodes: ["Queue", "Early group"], edges: [{ from: 0, to: 1, label: "starts with" }] },
  claims: [],
  gaps: [],
};
const check = { revisions: [], findings: [], gaps: [], nextCheck: null };
const observation = "The early group starts at 06:30 on Sundays.";
const filed: Source = {
  id: "passage-of-hours", origin: "Opening hours.md", kind: "note", title: "Opening hours", text: observation,
  capturedAt: "2026-12-01T00:00:00.000Z",
};
function reply(value: unknown, sources: Source[] = [], failures: string[] = []): InvestigationReply {
  return { text: JSON.stringify(value), sources, failures };
}
function claim(text: string, quote: string, sourceId: string | null = filed.id) {
  return { text, status: "supported", reason: "The opening hours list this group.", citations: [{ sourceId, quote }] };
}
function execute(investigate: Investigate, input: Partial<IdeaInput> = {}, signal = new AbortController().signal) {
  const stages: IdeaProgress[] = [];
  const result = runIdea({ ...initial, ...input }, (prompt, abort, review) => {
    if (!review) return investigate(prompt, abort);
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    return Promise.resolve(reply({ checks: data.claims.map((c: { id: string; claim: string; citations: { id: string }[] }) => ({
      id: c.id, covered: !c.claim.includes("06:00"),
      citations: c.citations.map(({ id }) => ({ id,
        verdict: c.claim.includes("06:00") ? "contradicts" : "supports", reason: "Schedule check." })),
    })) }));
  }, signal, (stage) => stages.push(stage));
  return { result, stages };
}

const draftTurnFinished = async (stages: IdeaProgress[]) => {
  await vi.waitFor(() => expect(stages.some(({ stage }) => stage === "check")).toBe(true));
};

describe("Ideas workflow", () => {
  it("searches the end of the last attached source before applying the model's source limit", async () => {
    const sources = Array.from({ length: 9 }, (_, i) => ({
      ...filed, id: String(i), origin: String(i), text: "Reference material. ".repeat(6000),
    }));
    sources[8].text += "\nThe 2026 queue uses programmable charging stations.";
    const provider = vi.fn<Investigate>().mockResolvedValueOnce(reply(draft));
    await execute(provider, { intent: "explore", sources }).result;
    const prompt = provider.mock.calls[0][0];
    expect(prompt).toContain("programmable charging stations");
    expect(prompt).toContain('"omittedSourceCount":1');
    expect(prompt.length).toBeLessThan(20000);
  });

  it("rechecks an unchanged quote independently when its claim is reversed on a revision", async () => {
    const first = claim("Sunday starts at 06:30.", observation);
    const changed = "Sunday starts at 07:30.";
    const review = (verdict: string) => reply({ checks: [{ id: "C1", covered: verdict === "supports",
      citations: [{ id: "C1.1", verdict, reason: "The schedule gives 06:30." }] }] });
    const provider = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply({ ...draft, claims: [first] }))
      .mockResolvedValueOnce(review("supports"))
      .mockResolvedValueOnce(reply({ ...draft, claims: [{ ...first, text: changed,
        citations: [{ ref: "Q1" }] }] }))
      .mockResolvedValueOnce(review("contradicts"));
    const input = { ...initial, sources: [filed], intent: "revisit" as const };
    const signal = new AbortController().signal;
    const a = await runIdea(input, provider, signal, vi.fn());
    const b = await runIdea({ ...input, previous: a.report }, provider, signal, vi.fn());
    expect(provider.mock.calls.map(call => call[2])).toEqual([false, true, false, true]);
    expect(provider.mock.calls[3][0]).toContain(changed);
    expect(provider.mock.calls[3][0]).not.toContain(first.reason);
    expect(provider.mock.calls[3][0]).not.toContain(draft.markdown);
    expect(a.report.claims[0].status).toBe("supported");
    expect(b.report.claims).toMatchObject([{ status: "disputed", text: changed,
      citations: [{ quote: observation, review: { verdict: "contradicts" } }] }]);
  });

  it("keeps the draft but never the writer's endorsement on a failed, malformed or tool-assisted verification", async () => {
    const fact = claim("Sunday start.", observation);
    const approved = { checks: [{ id: "C1", covered: true, citations: [{ id: "C1.1", verdict: "supports", reason: "Fine" }] }] };
    const author = reply({ ...draft, claims: [{ ...fact, citations: [
      { ...fact.citations[0], review: { verdict: "supports", reason: "Trust me" } },
    ] }] });
    for (const bad of [new Error("Offline"), reply({}), reply(approved, [filed]), reply(approved, [], ["Tool error"])]) {
      const provider = vi.fn<Investigate>().mockResolvedValueOnce(author);
      if (bad instanceof Error) provider.mockRejectedValueOnce(bad);
      else provider.mockResolvedValueOnce(bad);
      const { report } = await runIdea({ ...initial, sources: [filed], intent: "verify" }, provider,
        new AbortController().signal, vi.fn());
      expect(report.markdown).toBe(draft.markdown);
      expect(report.claims).toMatchObject([{ status: "unsupported", citations: [{ review: { verdict: "unchecked" } }] }]);
      expect(report.gaps.join(" ")).toContain("independently checked");
    }
  });

  it("propagates cancellation from the independent reviewer", async () => {
    const provider = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply({ ...draft, claims: [claim("Sunday start.", observation)] }))
      .mockRejectedValueOnce(new DOMException("Stopped", "AbortError"));
    await expect(runIdea({ ...initial, sources: [filed], intent: "verify" }, provider,
      new AbortController().signal, vi.fn())).rejects.toMatchObject({ name: "AbortError" });
    expect(provider.mock.calls[1][2]).toBe(true);
  });

  it("finds evidence deep in a capture and searches again when the review changes direction", async () => {
    const rule = "Validate the reader's permissions on each request.";
    const exception = "A maintenance window requires written approval.";
    const page = { ...filed, kind: "url" as const, id: "url-example", text:
      "Introduction and unrelated details. ".repeat(205) + "\n### Reader permissions\n" + rule +
      "\n" + "Background and site navigation. ".repeat(285) + exception + " Further information.".repeat(200) };
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockResolvedValueOnce(reply({ ...check, revisions: ["Check maintenance approval."], nextCheck: "Which maintenance window requires approval?" }))
      .mockResolvedValueOnce(reply({ ...draft, markdown: "Verify approval." }))
      .mockResolvedValueOnce(reply(check));
    await execute(investigate, { sources: [page], idea: "When should we check reader permissions?" }).result;
    const prompts = investigate.mock.calls.map(([prompt]) => prompt);
    expect(prompts[0]).toContain(rule);
    expect(prompts[3]).toContain(exception);
    expect(prompts.every(p => p.length < 8000)).toBe(true);
  });

  it("carries a verified quote through a rewrite without copying it back, including citations from the check", async () => {
    const quote = "The recorded hours ".repeat(20) + observation;
    const source = { ...filed, text: quote };
    const fact = claim("The early group starts on Sunday.", quote);
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockResolvedValueOnce(reply({ ...check, findings: [fact], revisions: ["Shorten the plan."] }, [source]))
      .mockResolvedValueOnce(reply({ ...draft, markdown: "Use Sunday hours.", claims: [{ ...fact, citations: [] }] }));
    const { report } = await execute(investigate).result;
    expect(report.claims).toMatchObject([fact]);
    expect(report.gaps).toEqual([]);
    const revised = vi.fn<Investigate>().mockImplementation(async prompt => {
      const input = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
      const prior = input.report.claims[0].citations[0];
      return reply({ ...draft, claims: [{ ...fact, text: "Sunday is the first group’s day.", citations: [{ ref: prior.ref }] }] });
    });
    const next = await execute(revised, { intent: "revisit", sources: [source], previous: report }).result;
    expect(next.report.claims[0]).toMatchObject({ status: "supported", citations: fact.citations });
    expect(next.report.gaps).toEqual([]);
  });

  it("keeps an omitted observation separate from a new assertion and never persists model-facing labels", async () => {
    const old = claim("Sunday start.", observation);
    const previous = { ...draft, map: "", claims: [old] } as IdeaInput["previous"];
    const second = { ...filed, id: "second", text: "Bookings close on Monday.", title: "Booking rules" };
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({ ...draft, claims: [
      claim("Booking has a deadline.", second.text, "S2"),
    ] }));
    const { report } = await execute(investigate, { intent: "revisit", previous, sources: [second, filed] }).result;
    expect(report.claims).toMatchObject([claim("Booking has a deadline.", second.text, second.id), old]);
  });

  it("does not append an older formulation when a revision reuses its evidence and updates a second quote", async () => {
    const guide = { ...filed, id: "guide", kind: "url" as const, text: "Always verify the opening hours." };
    const hours = { ...filed, text: observation + " Sunday opening is subject to change." };
    const prior = claim("Confirm the start time for the early group.", guide.text, guide.id);
    prior.citations.push({ sourceId: hours.id, quote: observation });
    const previous = { ...draft, map: "", claims: [prior] } as IdeaInput["previous"];
    const revised = claim("Check the start time on Sunday.", guide.text, guide.id);
    revised.citations.push({ sourceId: hours.id, quote: "Sunday opening is subject to change." });
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({ ...draft, claims: [revised] }));
    const { report } = await execute(investigate, { intent: "revisit", previous, sources: [guide, hours] }).result;
    expect(report.claims).toMatchObject([revised]);
  });

  it("does not lend a previous citation to a changed number, a reversal or an invented reference", async () => {
    const prior = claim("Start at 06:30.", observation);
    const previous = { ...draft, map: "", claims: [prior] } as IdeaInput["previous"];
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({ ...draft, claims: [
      { ...prior, text: "Start at 07:30.", citations: [] },
      { ...prior, status: "disputed", citations: [] },
      { ...prior, text: "Start on Friday.", citations: [{ ref: "Q99" }] },
    ] }));
    const { report } = await execute(investigate, { intent: "revisit", previous, sources: [filed] }).result;
    expect(report.claims.map(c => c.status)).toEqual(["unsupported", "unsupported", "unsupported"]);
    expect(report.claims.flatMap(c => c.citations)).toEqual([]);
  });

  it("removes stale quotations before the next prompt, including when a reply omits its claim list", async () => {
    const previous = { ...draft, map: "", claims: [claim("Sunday start.", observation)] } as IdeaInput["previous"];
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({ markdown: "Refresh the timetable." }));
    const { report } = await execute(investigate,
      { intent: "revisit", previous, sources: [{ ...filed, id: "new-edition", text: "New schedule pending." }] }).result;
    expect(investigate.mock.calls[0][0]).not.toContain(observation);
    expect(report.claims.flatMap(c => c.citations)).toEqual([]);
  });

  it("publishes a usable draft while the scoped check is still pending, then revises from captured evidence", async () => {
    let completeCheck: (result: InvestigationReply) => void = () => {};
    const pendingCheck = new Promise<InvestigationReply>((resolve) => { completeCheck = resolve; });
    const revised = {
      ...draft,
      markdown: "# Charging queue\n\nStage the queue before the Sunday start.",
      claims: [claim("The early group starts at 06:30 on Sundays.", observation)],
    };
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockImplementationOnce(() => pendingCheck)
      .mockResolvedValueOnce(reply(revised));
    const { result, stages } = execute(investigate, { web: true });

    await draftTurnFinished(stages);
    expect(stages[1].preview?.markdown).toBe(draft.markdown);
    expect(stages[1].preview?.map).toBe('flowchart TD\nN0["Queue"]\nN1["Early group"]\nN0 -->|starts with| N1');
    expect(investigate.mock.calls[0][0]).toContain("Do not use tools in this turn");
    expect(investigate.mock.calls[1][0]).toContain("read-only workers");
    expect(investigate.mock.calls[1][0]).toContain("one focused research question");
    completeCheck(reply({
      ...check, revisions: ["Make Sunday's 06:30 start an explicit design constraint."],
      findings: [claim("The early group starts at 06:30 on Sundays.", observation, null)],
    }, [filed], ["The service schedule could not be read."]));

    expect(await result).toMatchObject({
      sources: [filed],
      report: {
        markdown: revised.markdown,
        claims: [{ status: "supported", citations: [{ sourceId: filed.id, quote: observation }] }],
        gaps: ["The service schedule could not be read."],
      },
    });
    expect(investigate.mock.calls[2][0]).toContain(observation);
    expect(investigate.mock.calls[2][0]).toContain('"noteId":"Opening hours.md"');
    expect(investigate.mock.calls[2][0]).not.toContain(filed.id);
    expect(stages.map(({ stage }) => stage)).toEqual(["draft", "check", "revise", "verify"]);
  });

  it("downgrades fabricated, wrong-source, ambiguous, normalized, and link-only citations", async () => {
    const homePage = "https://example.invalid/verification";
    const sources: Source[] = [
      filed,
      { ...filed, id: "other", origin: "Other copy.md", title: "Other copy", text: observation },
      { ...filed, id: "url", kind: "url", text: homePage },
    ];
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({
      ...draft,
      claims: [
        claim("Not checked", "The late group starts at midnight."),
        claim("Wrong source", observation, "url"),
        claim("Missing source", observation, null),
        claim("Case-specific", observation.toLowerCase()),
        claim("Link-only", homePage, "url"),
        claim("Concrete receipt", observation),
        claim(" concrete receipt ", observation),
      ],
    }));

    const { report } = await execute(investigate, { intent: "verify", sources }).result;
    expect(report.claims.map(({ status }) => status)).toEqual([
      "unsupported", "unsupported", "unsupported", "unsupported", "unsupported", "supported",
    ]);
    expect(report.claims.slice(0, 5).every(({ citations }) => citations.length === 0)).toBe(true);
    expect(report.claims[report.claims.length - 1]?.citations).toMatchObject([{ sourceId: filed.id, quote: observation, review: { verdict: "supports" } }]);
    expect(report.gaps).toContain("Some claim evidence could not be matched to a captured source.");
    expect(investigate).toHaveBeenCalledTimes(1);
    expect(investigate.mock.calls[0][0]).toContain("The web is off");
  });

  it("keeps one source record for repeat reads and normalizes alias citations", async () => {
    const repeated = { ...filed, id: "second-read" };
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({
      ...draft,
      claims: [claim("The early group starts at 06:30.", observation, repeated.id)],
    }, [repeated]));
    const { report, sources } = await execute(investigate, { intent: "connect", sources: [filed] }).result;
    expect(sources).toEqual([filed]);
    expect(report.claims[0].citations).toMatchObject([{ sourceId: filed.id, quote: observation, review: { verdict: "supports" } }]);
  });

  it("retries a malformed draft once with the captured passages and no new lookups", async () => {
    const broken = { text: '{"markdown":"Unfinished', sources: [filed], failures: [] };
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(reply({ ...draft, claims: [claim("Sunday start.", observation, "S1")] }));
    const { report } = await execute(investigate, { intent: "revisit", web: true }).result;
    expect(investigate.mock.calls[1][0]).toContain(observation);
    expect(investigate.mock.calls[1][0]).toContain("Do not use tools");
    expect(investigate.mock.calls[1][0]).not.toContain("Unfinished");
    expect(report.claims[0].citations).toMatchObject([{ sourceId: filed.id, quote: observation, review: { verdict: "supports" } }]);
    const alwaysBroken = vi.fn<Investigate>().mockResolvedValue(broken);
    await expect(execute(alwaysBroken).result).rejects.toThrow("usable draft");
    expect(alwaysBroken).toHaveBeenCalledTimes(2);
  });

  it("keeps usable prose when a model omits structures and fenced JSON wraps the reply", async () => {
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce({
      text: '```json\n{"markdown":"# Queue memo\\n\\nReview the Sunday start."}\n```',
      sources: [], failures: [],
    });
    const { report } = await execute(investigate, { intent: "explore" }).result;
    expect(report).toMatchObject({
      title: "Queue memo", map: 'flowchart TD\nN0["Queue memo"]', claims: [],
      gaps: ["The map is incomplete.", "The draft did not include a claim list."],
    });
  });

  it("rejects active Markdown and emits only bounded literal Mermaid labels and checked arrows", async () => {
    const investigate = vi.fn<Investigate>().mockResolvedValueOnce(reply({
      ...draft,
      markdown: 'Read [the note](https://example.invalid) and ![the diagram](https://example.invalid/img).\n<div>Read a sample</div>\n```mermaid\nclick A "https://example.invalid"\n```',
      map: { nodes: ['Draft\nclick A "secrets"', 'Constraint <svg> \\path'], edges: [{ from: 0, to: 1 }, { from: 1, to: 91 }] },
    }));
    const { report } = await execute(investigate, { intent: "explore" }).result;
    expect(report.markdown).toBe("Read the note and the diagram.\n&lt;div&gt;Read a sample&lt;/div&gt;");
    expect(sanitizeIdeaMarkdown(report.markdown)).toBe(report.markdown);
    expect(report.map).toBe('flowchart TD\nN0["Draft click A secrets"]\nN1["Constraint svg path"]\nN0 --> N1');
    expect(report.gaps).toContain("The map is incomplete.");
  });

  it("stops when the check has no useful change or the rewrite merely reformats the draft", async () => {
    const arrived = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft)).mockResolvedValueOnce(reply(check));
    await expect(execute(arrived).result).resolves.toMatchObject({ report: { markdown: draft.markdown } });
    expect(arrived).toHaveBeenCalledTimes(2);

    const cosmetic = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockResolvedValueOnce(reply({ ...check, revisions: ["Emphasize the proposal"], nextCheck: "Check cost." }))
      .mockResolvedValueOnce(reply({ ...draft, markdown: draft.markdown.replace("queue with", "**queue** with") }));
    await expect(execute(cosmetic).result).resolves.toMatchObject({ report: { markdown: draft.markdown, gaps: ["Check cost."] } });
    expect(cosmetic).toHaveBeenCalledTimes(3);
  });

  it("keeps the last usable artifact and newly gathered evidence if check or revision fails", async () => {
    const disputed: Claim = {
      text: "The trial can start at 06:00.", status: "disputed", reason: "The posted time is 06:30.",
      citations: [{ sourceId: filed.id, quote: observation }],
    };
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockResolvedValueOnce(reply({ ...check, findings: [disputed], revisions: ["Change start time."], gaps: ["Holiday hours are unknown."] }, [filed]))
      .mockResolvedValueOnce({ text: "Malformed", sources: [], failures: ["Revision provider unavailable."] });
    const { report, sources } = await execute(investigate).result;
    expect(report.markdown).toBe(draft.markdown);
    expect(report.claims).toMatchObject([{ ...disputed, reason: "Schedule check." }]);
    expect(report.gaps).toEqual([
      "Revision provider unavailable.", "The revision did not return a usable draft. The last usable draft is shown.",
      "Holiday hours are unknown.",
    ]);
    expect(sources).toEqual([filed]);

    const refused = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft)).mockRejectedValueOnce(new Error("offline"));
    await expect(execute(refused).result).resolves.toMatchObject({ report: {
      markdown: draft.markdown, gaps: ["The evidence check could not be completed. The last usable draft is shown."],
    } });
  });

  it.each([false, true])("retains conflicting evidence even when the author omits it (revision %s)", async (revise) => {
    const positive = claim("The start is 06:00.", "The early group starts");
    const contrary = { ...claim(positive.text, observation), status: "disputed", reason: "The schedule says 06:30." };
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply({ ...draft, claims: [positive] }))
      .mockResolvedValueOnce(reply({ ...check, findings: [contrary], revisions: revise ? ["Qualify the time."] : [] }))
      .mockResolvedValueOnce(reply({ ...draft, markdown: "Leave time open.", claims: [] }));
    const { report } = await execute(investigate, { sources: [filed] }).result;
    expect(report.claims).toMatchObject([{ ...contrary, reason: "Schedule check." }]);
  });

  it("honors a provider cancellation during review without saving a partial result", async () => {
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockRejectedValueOnce(new DOMException("Stopped", "AbortError"));
    await expect(execute(investigate).result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("uses an extra check for a concrete unresolved question, then observes the round cap", async () => {
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockResolvedValueOnce(reply({ ...check, revisions: ["Name Sunday timing."], nextCheck: "Can the holiday hours change the pilot?" }))
      .mockResolvedValueOnce(reply({ ...draft, markdown: "Trial after 06:30 on Sunday." }))
      .mockResolvedValueOnce(reply({ ...check, revisions: ["Exclude holidays."], nextCheck: "Check whether weekday rollout is possible." }))
      .mockResolvedValueOnce(reply({ ...draft, markdown: "Trial after 06:30 on Sundays, excluding holidays." }));
    const { result, stages } = execute(investigate);
    await expect(result).resolves.toMatchObject({ report: {
      markdown: "Trial after 06:30 on Sundays, excluding holidays.", gaps: ["Check whether weekday rollout is possible."],
    } });
    expect(investigate.mock.calls[3][0]).toContain("Can the holiday hours change the pilot?");
    expect(investigate).toHaveBeenCalledTimes(5);
    expect(stages[3].preview?.markdown).toBe("Trial after 06:30 on Sunday.");
  });

  it("cancels immediately while waiting for a provider, ignores late results, and starts no revision", async () => {
    let finishCheck: (result: InvestigationReply) => void = () => {};
    const controller = new AbortController();
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply(draft))
      .mockImplementationOnce(() => new Promise((resolve) => { finishCheck = resolve; }));
    const { result, stages } = execute(investigate, {}, controller.signal);
    const aborted = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await draftTurnFinished(stages);
    controller.abort();
    await aborted;
    finishCheck(reply({ ...check, revisions: ["Change the queue."] }, [filed]));
    await Promise.resolve();
    expect(stages.map(({ stage }) => stage)).toEqual(["draft", "check"]);
    expect(investigate).toHaveBeenCalledTimes(2);
    expect(investigate.mock.calls[1][1]).toBe(controller.signal);
    await expect(execute(investigate, {}, controller.signal).result).rejects.toMatchObject({ name: "AbortError" });
    expect(investigate).toHaveBeenCalledTimes(2);
  });

  it("asks one defense question then evaluates the user's answer in a single artifact-shaped follow-up", async () => {
    const question = "How would you tell whether the queue reduces late starts?";
    const investigate = vi.fn<Investigate>()
      .mockResolvedValueOnce(reply({ question }))
      .mockResolvedValueOnce(reply(draft));
    const ask = await execute(investigate, { intent: "defend", artifact: "experiment" }).result;
    expect(ask.report).toMatchObject({ markdown: question, claims: [] });
    await execute(investigate, {
      intent: "defend", artifact: "experiment", direction: "Compare late starts before and after the queue.", previous: ask.report,
    }).result;
    const followUp = investigate.mock.calls[1][0];
    expect(followUp).toContain("Evaluate the user's answer");
    expect(followUp).toContain("proposed experiment with a falsifiable hypothesis");
    expect(followUp).toContain("Compare late starts before and after the queue.");
    expect(investigate).toHaveBeenCalledTimes(2);
  });
});
