import { describe, expect, it, vi } from "vitest";
import { reviewCitations } from "./citationReview";
import type { Claim, Source } from "./types";

const quote = "Every cache hit checks access.";
const source: Source = {
  id: "account-private", kind: "paste", title: "private workspace", capturedAt: "today",
  text: "Unrelated material. ".repeat(7000) + "\n" + quote + " Only on the test cluster.\n"
    + "Other material. ".repeat(9000) + "\n## Production cache access\nProduction still skips access checks on cache hits.",
};
const fact: Claim = {
  text: "Production checks access on every cache hit.", status: "supported",
  reason: "Author insists this is true.", citations: [{ sourceId: source.id, quote }],
};

function answer(verdict: string, covered = true) {
  return { checks: [{ id: "C1", covered, citations: [{ id: "C1.1", verdict, reason: "Only in test." }] }] };
}

describe("on-device evidence check", () => {
  const approved = async () => answer("supports");

  it("checks the exact quote only, and withholds support on disagreement", async () => {
    const check = vi.fn(async () => ["contradicts" as const]);
    const [result] = await reviewCitations([fact], [source], approved, check);
    expect(check).toHaveBeenCalledWith([{ claim: fact.text, passage: quote }]);
    expect(result.status).toBe("unsupported");
    expect(result.reason).toContain("possible conflict");
    expect(result.citations[0].review?.verdict).toBe("inconclusive");
    expect(fact.status).toBe("supported");
  });

  it("leaves the existing review intact when absent or in agreement", async () => {
    const normal = await reviewCitations([fact], [source], approved);
    for (const outcome of [null, ["supports" as const]]) {
      expect(await reviewCitations([fact], [source], approved, async () => outcome)).toEqual(normal);
    }
  });

  it("never upgrades a weaker review or grades a joint claim one quote at a time", async () => {
    const check = vi.fn(async () => ["supports" as const]);
    for (const verdict of ["partial", "contradicts", "inconclusive", "unrelated"]) {
      const [claim] = await reviewCitations([fact], [source], async () => answer(verdict), check);
      expect(claim.status).not.toBe("supported");
    }
    const joint = { ...fact, citations: [...fact.citations, { sourceId: source.id, quote: "Only on the test cluster." }] };
    const [claim] = await reviewCitations([joint], [source], async () => ({ checks: [
      { id: "C1", covered: true, citations: ["C1.1", "C1.2"].map(id => ({ id, verdict: "partial", reason: "One part." })) },
    ] }), check);
    expect(claim.status).toBe("supported");
    expect(check).not.toHaveBeenCalled();
  });

  it("marks a missing, failed or oversized local result unchecked and propagates cancellation", async () => {
    for (const check of [async () => [], async () => ["tooLong" as const], async () => { throw new Error("load failed"); }]) {
      const [claim] = await reviewCitations([fact], [source], approved, check);
      expect(claim.status).toBe("unsupported");
      expect(claim.citations[0].review?.verdict).toBe("unchecked");
    }
    const abort = new DOMException("Canceled", "AbortError");
    await expect(reviewCitations([fact], [source], approved, async () => { throw abort; })).rejects.toBe(abort);
  });
});

describe("independent citation review", () => {
  it("cannot borrow a missing fact from nearby sentences even when the contextual reviewer approves", async () => {
    const nearby = "No cached sentence has a reliable source mapping.";
    const compound = { ...fact, text: "Cache hits check access and sentences lack a source mapping." };
    const judge = vi.fn(async (prompt: string) => prompt.includes(nearby)
      ? answer("supports") : answer("partial", false));
    const [result] = await reviewCitations([compound], [{ ...source, text: quote + " " + nearby }], judge);
    expect(result.status).toBe("unsupported");
    expect(result.citations[0].review).toMatchObject({ verdict: "partial" });
    expect(judge.mock.calls.map(([p]) => p.includes(nearby))).toEqual([false, true]);
  });

  it("context can invalidate apparent support, and a missing contextual check never leaves an endorsement", async () => {
    for (const [full, status] of [[answer("contradicts"), "disputed"], [undefined, "unsupported"]] as const) {
      const [result] = await reviewCitations([fact], [source], async p =>
        p.includes("Only on the test cluster.") ? full : answer("supports"));
      expect(result.status).toBe(status);
    }
  });

  it("can check public attribution without receiving query strings, private titles or local document paths", async () => {
    const web = { ...source, kind: "url" as const, text: quote, origin: "https://manual.example.org/internal-draft?private=secret" };
    const note = { ...source, id: "note", kind: "note" as const, text: quote, origin: "private/Review.md" };
    const judge = vi.fn(async (_: string) => answer("supports"));
    await reviewCitations([{ ...fact, citations: [...fact.citations, { sourceId: note.id, quote }] }], [web, note], judge);
    const prompt = judge.mock.calls[0][0];
    expect(prompt).toContain("manual.example.org");
    for (const omitted of [web.title, "internal-draft", "secret", note.origin]) expect(prompt).not.toContain(omitted);
  });

  it("keeps the enclosing section with a late quote even when its heading falls outside the adjacent text", async () => {
    const text = "## Retired guidance\n" + "Background. ".repeat(4000)
      + "\n### Required checks[¶](#checks)\n" + "Details. ".repeat(300) + quote + "\n### Next topic";
    const judge = vi.fn(async (_: string) => answer("supports"));
    await reviewCitations([fact], [{ ...source, text }], judge);
    const prompt = judge.mock.calls[0][0];
    const input = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    expect(input.claims[0].citations[0].section).toBe("Required checks");
  });

  it("derives single-citation coverage solely from its individual verdict", async () => {
    const check = { id: "C1", citations: [{ id: "C1.1", verdict: "supports", reason: "Explicit requirement." }] };
    const [result] = await reviewCitations([fact], [source], async () => ({ checks: [check] }));
    expect(result.status).toBe("supported");
    const [incomplete] = await reviewCitations([fact], [source], async () => answer("partial", true));
    expect(incomplete.status).toBe("unsupported");
  });

  it("looks past the quote for a qualification and a remote counterexample without sharing the writer's judgment", async () => {
    const judge = vi.fn(async (_: string) => answer("contradicts"));
    const [result] = await reviewCitations([fact], [source], judge);
    const prompt = judge.mock.calls[1][0];
    expect(prompt).toContain(quote);
    expect(prompt).toContain("Only on the test cluster.");
    expect(prompt).toContain("Production still skips access checks");
    expect(prompt).not.toContain(fact.reason);
    expect(prompt).not.toContain(source.id);
    expect(prompt).not.toContain(source.title);
    expect(prompt).not.toContain('"status"');
    expect(prompt.length).toBeLessThan(6000);
    expect(result).toMatchObject({ status: "disputed", citations: [{ quote, review: { verdict: "contradicts" } }] });
    expect(result.reason).not.toContain("Author insists");
  });

  it.each(["partial", "unrelated", "inconclusive"])("an exact but %s passage cannot verify a claim", async verdict => {
    const [result] = await reviewCitations([fact], [source], async () => answer(verdict));
    expect(result.status).toBe("unsupported");
    expect(result.citations[0].review?.verdict).toBe(verdict);
  });

  it("checks each component of a compound claim, binds out-of-order answers by ID and requires joint coverage", async () => {
    const compound = { ...fact, citations: [...fact.citations, { sourceId: source.id, quote: "Only on the test cluster." }] };
    const check = async (covered: boolean) => {
      const [result] = await reviewCitations([compound], [source], async () => ({
        checks: [{ id: "C1", covered, citations: [
          { id: "C1.2", verdict: "partial", reason: "Environment." },
          { id: "C1.1", verdict: "partial", reason: "Behavior." },
        ] }],
      }));
      return result;
    };
    const checked = await check(true);
    expect(checked.status).toBe("supported");
    expect(checked.citations.map(c => c.review?.reason)).toEqual(["Behavior.", "Environment."]);
    expect((await check(false)).status).toBe("unsupported");
  });

  it("does not accept duplicate, missing or invented verdicts, even if the writer attached one", async () => {
    const original = { ...fact, citations: [{...fact.citations[0], review: { verdict: "supports" as const, reason: "I wrote it" }}] };
    const claim = answer("supports").checks[0];
    for (const invalid of [undefined, {}, { checks: [claim, claim] }, answer("approved"),
      { checks: [{ ...claim, citations: [...claim.citations, ...claim.citations] }] },
      { checks: [{ ...claim, citations: [{ ...claim.citations[0], id: "C2.1" }] }] }]) {
      const [result] = await reviewCitations([original], [source], async () => invalid);
      expect(result.status).toBe("unsupported");
      expect(result.citations[0].review?.verdict).toBe("unchecked");
    }
  });

  it("checks the same quote separately under distinct claims and keeps a decision a decision", async () => {
    const [first, second] = await reviewCitations([fact, { ...fact, text: "Require checks.", status: "decision" }],
      [source], async () => ({ checks: [answer("contradicts").checks[0], {
        id: "C2", covered: false, citations: [{ id: "C2.1", verdict: "partial", reason: "Only an example." }],
      }] }));
    expect(first.status).toBe("disputed");
    expect(second.status).toBe("decision");
    expect(second.citations[0].review?.verdict).toBe("partial");
  });

  it("keeps related quotations in the same request and binds each batch to distinct claim IDs", async () => {
    const text = Array.from({ length: 4 }, (_, i) => "Evidence for case " + i + ". " + "More details. ".repeat(20)).join("\n");
    const claims = Array.from({ length: 12 }, (_, i) => ({ ...fact, text: "Composite claim " + i,
      citations: text.split("\n").map(line => ({ sourceId: source.id, quote: line.trim() })) }));
    const seen: string[] = [];
    const judge = vi.fn(async (prompt: string) => {
      expect(prompt.length).toBeLessThan(36000);
      const { claims } = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
      return { checks: claims.map((claim: { id: string; citations: { id: string }[] }) => {
        expect(claim.citations).toHaveLength(4);
        seen.push(claim.id);
        return { id: claim.id, covered: true, citations: claim.citations.map(({ id }) =>
          ({ id, verdict: "partial", reason: "One component." })) };
      }) };
    });
    const checked = await reviewCitations(claims, [{ ...source, text }], judge);
    expect(judge.mock.calls.length).toBeGreaterThan(1);
    expect(new Set(seen).size).toBe(12);
    expect(checked.every(c => c.status === "supported" && c.citations.every(q => q.review?.verdict === "partial"))).toBe(true);
  });
});
