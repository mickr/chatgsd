import { beforeEach, describe, expect, it, vi } from "vitest";
import { sentencesIn } from "./blocks";
import { clearMeaningCache, labelBlocks } from "./meaning";
import {
  cachedRoleMarks,
  clearRolesCache,
  labelRoles,
  roleEligibility,
  type LensRoled,
} from "./roles";
import type { LensBlock } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function blockWithSentences(count: number, prefix: string): LensBlock {
  const text = Array.from(
    { length: count },
    (_, i) => `${prefix} sentence number ${i + 1} has words.`,
  ).join(" ");
  return { text, sentences: sentencesIn(text) };
}

beforeEach(() => {
  invoke.mockReset();
  clearRolesCache();
  clearMeaningCache();
});

describe("roleEligibility", () => {
  it("accepts 5 to 150 sentences and rejects too_short and too_long", () => {
    expect(roleEligibility([blockWithSentences(4, "Short")])).toBe("too_short");
    expect(roleEligibility([blockWithSentences(5, "Min")])).toBe("ok");
    expect(roleEligibility([blockWithSentences(150, "Max")])).toBe("ok");
    expect(roleEligibility([blockWithSentences(151, "Over")])).toBe("too_long");
  });
});

describe("labelRoles", () => {
  it("sends every sentence across blocks in one call, maps offsets, and caches an unchanged note", async () => {
    const blocks = [
      blockWithSentences(3, "Intro"),
      blockWithSentences(3, "Body"),
    ];
    const results: LensRoled[] = [
      { role: null, agreeing: 0 },
      { role: "main", agreeing: 3 },
      { role: "supporting", agreeing: 3 },
      { role: "cornerstone", agreeing: 2 },
      { role: "key_fact", agreeing: 3 },
      { role: "unknown_role", agreeing: 3 },
    ];
    invoke.mockResolvedValueOnce(results);

    const marks = await labelRoles(blocks);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("lens_roles", {
      sentences: [
        "Intro sentence number 1 has words.",
        "Intro sentence number 2 has words.",
        "Intro sentence number 3 has words.",
        "Body sentence number 1 has words.",
        "Body sentence number 2 has words.",
        "Body sentence number 3 has words.",
      ],
    });

    expect(marks).toEqual([
      {
        kind: "role",
        block: 0,
        start: blocks[0].sentences[1].start,
        end: blocks[0].sentences[1].end,
        role: "main",
        certainty: "solid",
      },
      {
        kind: "role",
        block: 1,
        start: blocks[1].sentences[0].start,
        end: blocks[1].sentences[0].end,
        role: "cornerstone",
        certainty: "dotted",
      },
      {
        kind: "role",
        block: 1,
        start: blocks[1].sentences[1].start,
        end: blocks[1].sentences[1].end,
        role: "key_fact",
        certainty: "solid",
      },
    ]);

    // Unchanged note hits session cache with no second call.
    expect(cachedRoleMarks(blocks)).toEqual(marks);
    const second = await labelRoles(blocks);
    expect(second).toEqual(marks);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("never calls invoke for too_short or too_long notes", async () => {
    const shortMarks = await labelRoles([blockWithSentences(4, "Short")]);
    const longMarks = await labelRoles([blockWithSentences(151, "Long")]);

    expect(shortMarks).toEqual([]);
    expect(longMarks).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shares the one-at-a-time queue with sentence labelling", async () => {
    let running = 0;
    let peak = 0;
    invoke.mockImplementation(async (command: string, args: { sentences: string[] }) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 0));
      running -= 1;
      if (command === "lens_roles") {
        return args.sentences.map((_, i) =>
          i === 0 ? { role: "main", agreeing: 3 } : { role: null, agreeing: 0 },
        );
      }
      return args.sentences.map(() => ({ label: "claim", agreeing: 3 }));
    });

    const blocks = [blockWithSentences(5, "Shared")];
    const [roleMarks, meaningMarks] = await Promise.all([
      labelRoles(blocks),
      labelBlocks(blocks, "general"),
    ]);

    expect(peak).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(roleMarks).toHaveLength(1);
    expect(meaningMarks).toHaveLength(5);
  });

  it("reports gateway errors via onError unless aborted", async () => {
    invoke.mockRejectedValueOnce("Engine Room is busy (429).");
    const onError = vi.fn();
    const blocks = [blockWithSentences(5, "Err")];

    const marks = await labelRoles(blocks, { onError });
    expect(marks).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith("Engine Room is busy (429).");

    const controller = new AbortController();
    controller.abort();
    const onAbortedError = vi.fn();
    await labelRoles(blocks, { signal: controller.signal, onError: onAbortedError });
    expect(onAbortedError).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
