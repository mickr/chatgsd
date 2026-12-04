import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../../context/AgentContext";
import { sentencesIn } from "./blocks";
import { certaintyFor, clearMeaningCache, labelBlocks, pickVocabulary, type LensLabelled } from "./meaning";
import type { LensBlock } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function blockWithSentences(count: number, prefix: string): LensBlock {
  const text = Array.from({ length: count }, (_, i) => `${prefix} sentence number ${i + 1} has words.`).join(" ");
  return { text, sentences: sentencesIn(text) };
}

beforeEach(() => {
  invoke.mockReset();
  clearMeaningCache();
});

describe("certaintyFor", () => {
  it("maps agreement counts to solid, dotted, or unmarked", () => {
    expect(certaintyFor(3)).toBe("solid");
    expect(certaintyFor(2)).toBe("dotted");
    expect(certaintyFor(1)).toBeNull();
    expect(certaintyFor(0)).toBeNull();
  });
});

describe("pickVocabulary", () => {
  it("picks research when the turn used the research tool or has three or more links or citations", () => {
    const researchTurn: TranscriptItem[] = [
      { id: "t1", type: "tool", name: "research", input: { question: "churn" }, ok: true, output: "report" },
    ];
    expect(pickVocabulary(researchTurn, "Plain reply with no links.")).toBe("research");

    const plainTurn: TranscriptItem[] = [{ id: "u1", type: "user", text: "Summarize this." }];
    expect(
      pickVocabulary(plainTurn, "First fact [1]. Second fact [2]. Third fact [3]."),
    ).toBe("research");
    expect(
      pickVocabulary(
        plainTurn,
        "See [A](https://a.example), [B](https://b.example), and [C](https://c.example).",
      ),
    ).toBe("research");
    expect(
      pickVocabulary(plainTurn, "Only two links: [A](https://a.example) and https://b.example."),
    ).toBe("general");
  });
});

describe("labelBlocks", () => {
  it("runs one labelling call at a time across replies, so scrolling a long conversation stays under the gateway's rate limit", async () => {
    let running = 0;
    let peak = 0;
    invoke.mockImplementation(async (_command: string, args: { sentences: string[] }) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 0));
      running -= 1;
      return args.sentences.map(() => ({ label: "claim", agreeing: 3 }));
    });

    const replies = ["First", "Second", "Third"].map((prefix) => [blockWithSentences(4, prefix)]);
    const marks = await Promise.all(replies.map((blocks) => labelBlocks(blocks, "general")));

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
    expect(marks.map((reply) => reply.length)).toEqual([4, 4, 4]);
  });

  it("keeps labelling later replies after one call fails", async () => {
    invoke.mockRejectedValueOnce("Engine Room is busy.");
    invoke.mockImplementation(async (_command: string, args: { sentences: string[] }) =>
      args.sentences.map(() => ({ label: "claim", agreeing: 3 })),
    );
    const onError = vi.fn();

    const [failed, labelled] = await Promise.all([
      labelBlocks([blockWithSentences(4, "Failing")], "general", { onError }),
      labelBlocks([blockWithSentences(4, "Working")], "general"),
    ]);

    expect(failed).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith("Engine Room is busy.");
    expect(labelled).toHaveLength(4);
  });

  it("skips replies with fewer than three labelled-size sentences", async () => {
    const blocks = [blockWithSentences(2, "Short")];
    const marks = await labelBlocks(blocks, "general");
    expect(marks).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("batches whole blocks up to 12 sentences, sends last 4 sentences as context, and caches hits", async () => {
    // 5 + 6 = 11 in batch 1; 4 in batch 2 (keeps block boundaries intact).
    const blocks = [
      blockWithSentences(5, "Alpha"),
      blockWithSentences(6, "Beta"),
      blockWithSentences(4, "Gamma"),
    ];

    invoke.mockImplementation(async (_cmd: string, args: { sentences: string[] }) =>
      args.sentences.map((_, i): LensLabelled => ({
        label: i % 2 === 0 ? "claim" : "support",
        agreeing: i === 0 ? 3 : i === 1 ? 2 : 1,
      })),
    );

    const first = await labelBlocks(blocks, "general");
    expect(invoke).toHaveBeenCalledTimes(2);

    const firstCall = invoke.mock.calls[0][1] as {
      sentences: string[];
      context: string[];
      vocabulary: string;
    };
    expect(firstCall.sentences).toHaveLength(11);
    expect(firstCall.context).toEqual([]);
    expect(firstCall.vocabulary).toBe("general");

    const secondCall = invoke.mock.calls[1][1] as {
      sentences: string[];
      context: string[];
      vocabulary: string;
    };
    expect(secondCall.sentences).toHaveLength(4);
    expect(secondCall.context).toEqual(firstCall.sentences.slice(-4));
    expect(secondCall.vocabulary).toBe("general");

    // Each batch produces 2 marks (i=0 solid claim, i=1 dotted support; rest agreeing=1 dropped).
    expect(first).toHaveLength(4);
    expect(first[0]).toMatchObject({ kind: "meaning", block: 0, label: "claim", certainty: "solid" });
    expect(first[1]).toMatchObject({ kind: "meaning", block: 0, label: "support", certainty: "dotted" });
    expect(first[2]).toMatchObject({ kind: "meaning", block: 2, label: "claim", certainty: "solid" });
    expect(first[3]).toMatchObject({ kind: "meaning", block: 2, label: "support", certainty: "dotted" });

    // Second call with the same blocks & vocabulary hits the in-memory cache.
    const second = await labelBlocks(blocks, "general");
    expect(second).toEqual(first);
    expect(invoke).toHaveBeenCalledTimes(2);

    // Different vocabulary misses cache and invokes again.
    await labelBlocks(blocks, "research");
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("keeps other batches' marks and reports the error once when a batch fails", async () => {
    const blocks = [
      blockWithSentences(8, "First"),
      blockWithSentences(7, "Second"),
      blockWithSentences(6, "Third"),
    ];

    invoke
      .mockResolvedValueOnce(
        Array.from({ length: 8 }, (_, i): LensLabelled => ({
          label: i === 0 ? "claim" : null,
          agreeing: i === 0 ? 3 : 0,
        })),
      )
      .mockRejectedValueOnce("Engine Room is busy (429).")
      .mockRejectedValueOnce("Another error that must not duplicate.");

    const onError = vi.fn();
    const marks = await labelBlocks(blocks, "general", { onError });

    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ kind: "meaning", block: 0, label: "claim", certainty: "solid" });
    expect(onError).toHaveBeenCalledExactlyOnceWith("Engine Room is busy (429).");
  });

  it("retains succeeding later batches after a middle batch fails", async () => {
    const blocks = [
      blockWithSentences(8, "First"),
      blockWithSentences(7, "Second"),
      blockWithSentences(6, "Third"),
    ];

    invoke
      .mockResolvedValueOnce(
        Array.from({ length: 8 }, (_, i): LensLabelled => ({
          label: i === 0 ? "support" : null,
          agreeing: i === 0 ? 3 : 0,
        })),
      )
      .mockRejectedValueOnce(new Error("Temporary 503"))
      .mockResolvedValueOnce(
        Array.from({ length: 6 }, (_, i): LensLabelled => ({
          label: i === 0 ? "recommendation" : null,
          agreeing: i === 0 ? 3 : 0,
        })),
      );

    const onError = vi.fn();
    const marks = await labelBlocks(blocks, "general", { onError });

    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatchObject({ kind: "meaning", block: 0, label: "support", certainty: "solid" });
    expect(marks[1]).toMatchObject({ kind: "meaning", block: 2, label: "recommendation", certainty: "solid" });
    expect(onError).toHaveBeenCalledExactlyOnceWith("Temporary 503");
  });
});
