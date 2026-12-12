import { beforeEach, describe, expect, it, vi } from "vitest";
import { sentencesIn } from "./blocks";
import { resetLineVerdicts } from "./feedback";
import { clearMeaningCache, labelBlocks } from "./meaning";
import {
  cachedRoleMarks,
  hasCachedRoles,
  clearRolesCache,
  labelRoles,
  MAX_ROLE_SENTENCES,
  noteLines,
  placeAt,
  ratedLine,
  ROLE_WINDOW_SENTENCES,
  roleEligibility,
  roleWindows,
  type LensRoled,
} from "./roles";
import type { LensBlock, LensMark, LensRole } from "./types";

const { invoke, feedback } = vi.hoisted(() => ({ invoke: vi.fn(), feedback: vi.fn() }));
// The writer's ratings are a local file, apart from the labelling calls these tests count.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, ...rest: unknown[]) =>
    command.startsWith("lens_feedback_") ? feedback(command, ...rest) : invoke(command, ...rest),
}));

function blockWithSentences(count: number, prefix: string): LensBlock {
  const text = Array.from(
    { length: count },
    (_, i) => `${prefix} sentence number ${i + 1} has words.`,
  ).join(" ");
  return { text, sentences: sentencesIn(text) };
}

function verdictsOnFile(verdicts: Record<string, boolean>) {
  feedback.mockImplementation(async (command: string) =>
    command === "lens_feedback_verdicts" ? verdicts : undefined,
  );
}

beforeEach(() => {
  invoke.mockReset();
  feedback.mockReset();
  verdictsOnFile({});
  clearRolesCache();
  clearMeaningCache();
  resetLineVerdicts();
});

describe("roleEligibility", () => {
  it("accepts 5 to MAX_ROLE_SENTENCES sentences and rejects too_short and too_long", () => {
    expect(roleEligibility([blockWithSentences(4, "Short")])).toBe("too_short");
    expect(roleEligibility([blockWithSentences(5, "Min")])).toBe("ok");
    expect(roleEligibility([blockWithSentences(151, "MediumLong")])).toBe("ok");
    expect(roleEligibility([blockWithSentences(ROLE_WINDOW_SENTENCES, "OneWindow")])).toBe("ok");
    expect(roleEligibility([blockWithSentences(MAX_ROLE_SENTENCES, "Max")])).toBe("ok");
    expect(roleEligibility([blockWithSentences(MAX_ROLE_SENTENCES + 1, "Over")])).toBe("too_long");
  });
});

describe("labelRoles", () => {
  it("sends every sentence across blocks in one call, maps offsets, and caches an unchanged note", async () => {
    const blocks = [
      blockWithSentences(3, "Intro"),
      blockWithSentences(3, "Body"),
    ];
    const results: LensRoled[] = [
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: "main", agreeing: 3, dropped: false, riskAgreeing: 0 },
      { role: "supporting", agreeing: 3, dropped: false, riskAgreeing: 0 },
      { role: "cornerstone", agreeing: 2, dropped: false, riskAgreeing: 0 },
      { role: "key_fact", agreeing: 3, dropped: false, riskAgreeing: 0 },
      { role: "unknown_role", agreeing: 3, dropped: false, riskAgreeing: 0 },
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
      notes: false,
      headings: [],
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
    const longMarks = await labelRoles([blockWithSentences(MAX_ROLE_SENTENCES + 1, "Long")]);

    expect(shortMarks).toEqual([]);
    expect(longMarks).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("classifies 200-sentence notes in one whole-note call and windows notes over 400 sentences by section", async () => {
    const medium = [blockWithSentences(200, "Medium")];
    invoke.mockImplementationOnce(async (_cmd, args: { sentences: string[] }) =>
      args.sentences.map((_, i) => ({
        role: i === 4 ? "main" : null,
        agreeing: i === 4 ? 3 : 0,
        dropped: false,
        riskAgreeing: i === 180 ? 3 : 0,
      })),
    );
    const mediumMarks = await labelRoles(medium);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(mediumMarks).toHaveLength(2);

    invoke.mockReset();
    clearRolesCache();

    const headings = [
      { before: 0, level: 1, text: "Report" },
      { before: 0, level: 2, text: "Background" },
      { before: 120, level: 3, text: "Details" },
      { before: 310, level: 2, text: "Findings" },
      { before: 390, level: 3, text: "Subfinding" },
      { before: 460, level: 2, text: "Conclusion" },
    ];
    expect(roleWindows(600, headings)).toEqual([
      {
        start: 0,
        end: 310,
        headings: [
          { before: 0, level: 1, text: "Report" },
          { before: 0, level: 2, text: "Background" },
          { before: 120, level: 3, text: "Details" },
        ],
      },
      {
        start: 310,
        end: 600,
        headings: [
          { before: 0, level: 1, text: "Report" },
          { before: 0, level: 2, text: "Findings" },
          { before: 80, level: 3, text: "Subfinding" },
          { before: 150, level: 2, text: "Conclusion" },
        ],
      },
    ]);

    const part1 = blockWithSentences(310, "PartOne");
    const part2 = blockWithSentences(290, "PartTwo");
    invoke
      .mockImplementationOnce(async (_cmd, args: { sentences: string[]; offset: number; size: number }) => {
        expect(args.offset).toBe(0);
        expect(args.size).toBe(600);
        return args.sentences.map((_, i) => ({
          role: i === 2 ? "main" : null,
          agreeing: i === 2 ? 2 : 0,
          dropped: false,
          riskAgreeing: 0,
        }));
      })
      .mockImplementationOnce(async (_cmd, args: { sentences: string[]; offset: number; size: number }) => {
        expect(args.offset).toBe(310);
        expect(args.size).toBe(600);
        return args.sentences.map((_, i) => ({
          role: i === 150 ? "main" : null,
          agreeing: i === 150 ? 3 : 0,
          dropped: false,
          riskAgreeing: i === 10 ? 2 : 0,
        }));
      });

    const longMarks = await labelRoles([part1, part2], { headings });
    expect(invoke).toHaveBeenCalledTimes(2);
    // The 3/3 main in window 2 wins whole-note main; window 1's 2/3 main becomes a cornerstone.
    expect(longMarks).toEqual([
      {
        kind: "role",
        block: 0,
        start: part1.sentences[2].start,
        end: part1.sentences[2].end,
        role: "cornerstone",
        certainty: "dotted",
      },
      {
        kind: "risk",
        block: 1,
        start: part2.sentences[10].start,
        end: part2.sentences[10].end,
        certainty: "dotted",
      },
      {
        kind: "role",
        block: 1,
        start: part2.sentences[150].start,
        end: part2.sentences[150].end,
        role: "main",
        certainty: "solid",
      },
    ]);

    // Editing only the second section reuses window 1 from cache and re-runs only window 2.
    const editedPart2 = blockWithSentences(295, "EditedTwo");
    invoke.mockImplementationOnce(async (_cmd, args: { sentences: string[]; offset: number; size: number }) => {
      expect(args.offset).toBe(310);
      expect(args.size).toBe(605);
      return args.sentences.map(() => ({ role: null, agreeing: 0, dropped: false, riskAgreeing: 0 }));
    });
    const afterEditMarks = await labelRoles([part1, editedPart2], { headings });
    expect(invoke).toHaveBeenCalledTimes(3);
    // With no main in window 2 now, window 1's cached main stands as the note's main point.
    expect(afterEditMarks).toEqual([
      {
        kind: "role",
        block: 0,
        start: part1.sentences[2].start,
        end: part1.sentences[2].end,
        role: "main",
        certainty: "dotted",
      },
    ]);

    // Aborting during window 1 stops before launching window 2.
    clearRolesCache();
    invoke.mockReset();
    const controller = new AbortController();
    invoke.mockImplementationOnce(async (_cmd, args: { sentences: string[] }) => {
      controller.abort();
      return args.sentences.map(() => ({ role: null, agreeing: 0, dropped: false, riskAgreeing: 0 }));
    });
    const abortedMarks = await labelRoles([part1, part2], { headings, signal: controller.signal });
    expect(abortedMarks).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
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
          i === 0 ? { role: "main", agreeing: 3, riskAgreeing: 0, dropped: false } : { role: null, agreeing: 0, riskAgreeing: 0, dropped: false },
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

  it("keeps local sentences moving while a previous provider request finishes", async () => {
    const blocks = [blockWithSentences(5, "Local")];
    let release!: (value: unknown[]) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce(Array(5).fill({ label: "claim", agreeing: 3, settledBy: "model" }));
    const pending = labelRoles(blocks);
    await Promise.resolve();
    const local = labelBlocks(blocks, "general", { labeller: "local", modelInstalled: true });
    await Promise.resolve();
    const beforeRelease = invoke.mock.calls.length;
    release(Array(5).fill({ role: null, agreeing: 0, dropped: false, riskAgreeing: 0 }));
    await pending;
    expect(await local).toHaveLength(5);
    expect(beforeRelease).toBe(2);
  });

  it("does not cache incomplete or impossible risk votes", async () => {
    const blocks = [blockWithSentences(5, "Risk")];
    const row = { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 };
    const onError = vi.fn();
    invoke.mockResolvedValueOnce([row])
      .mockResolvedValueOnce(Array(5).fill({ ...row, riskAgreeing: 4 }))
      .mockResolvedValueOnce(Array(5).fill(row));
    for (let failure = 0; failure < 2; failure++) {
      expect(await labelRoles(blocks, { onError })).toEqual([]);
      expect(hasCachedRoles(blocks)).toBe(false);
    }
    await labelRoles(blocks, { onError });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(hasCachedRoles(blocks)).toBe(true);
  });

  it("asks about a note that is mostly list lines as notes, and about prose as prose", async () => {
    const listed = (prefix: string): LensBlock => ({ ...blockWithSentences(2, prefix), listed: true });
    invoke.mockImplementation(async (_command, args) =>
      args.sentences.map(() => ({ role: null, agreeing: 0, dropped: false, riskAgreeing: 0 })),
    );

    await labelRoles([listed("One"), listed("Two"), blockWithSentences(2, "Aside")]);
    await labelRoles([listed("One"), blockWithSentences(2, "Two"), blockWithSentences(2, "Aside")]);

    expect(invoke.mock.calls.map(([, args]) => (args as { notes: boolean }).notes)).toEqual([true, false]);
  });

  it("keeps a note's answer as notes apart from the same sentences as prose", async () => {
    const prose = [blockWithSentences(5, "Same")];
    const notes = prose.map((block) => ({ ...block, listed: true }));
    invoke.mockResolvedValueOnce(prose[0].sentences.map((_, i) => ({
      role: i === 0 ? "main" : null, agreeing: i === 0 ? 3 : 0, dropped: false, riskAgreeing: 0,
    })));

    await labelRoles(prose);

    expect(hasCachedRoles(prose)).toBe(true);
    expect(hasCachedRoles(notes)).toBe(false);
    expect(cachedRoleMarks(notes)).toEqual([]);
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

it("keeps risk independent of filtered roles and invalidates the cache on a heading-only edit", async () => {
  const blocks = [blockWithSentences(5, "Risk")];
  const headings = [{ before: 0, level: 1, text: "Current failures" }];
  invoke.mockResolvedValue([
    { role: "main", agreeing: 3, dropped: false, riskAgreeing: 3 },
    { role: "key_fact", agreeing: 2, dropped: true, riskAgreeing: 2 },
    { role: null, agreeing: 0, dropped: false, riskAgreeing: 1 },
    { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
    { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
  ]);
  const marks = await labelRoles(blocks, { headings });
  expect(marks.map((m) => [m.kind, m.start, m.kind === "backing" ? null : m.certainty])).toEqual([
    ["role", blocks[0].sentences[0].start, "solid"],
    ["risk", blocks[0].sentences[0].start, "solid"],
    ["risk", blocks[0].sentences[1].start, "dotted"],
  ]);
  expect(hasCachedRoles(blocks, headings)).toBe(true);
  expect(hasCachedRoles(blocks, [{ ...headings[0], text: "Resolved failures" }])).toBe(false);
  expect(noteLines(blocks, headings).results).not.toBeNull();
});

describe("role marks and the writer's verdicts", () => {
  const line = (n: number) => `Line sentence number ${n} has words.`;
  const drawn = (block: LensBlock, marks: LensMark[]) =>
    marks.map((mark) => mark.kind === "role" && [block.text.slice(mark.start, mark.end), mark.role, mark.certainty]);

  it("are the lens's own, nothing on a line the filter dropped, whatever the writer rated and without reading their verdicts", async () => {
    const block = blockWithSentences(5, "Line");
    verdictsOnFile({ [line(2)]: false, [line(4)]: true, [line(5)]: true });
    invoke.mockResolvedValueOnce([
      { role: "main", agreeing: 3, dropped: false, riskAgreeing: 0 },
      { role: "key_fact", agreeing: 3, dropped: false, riskAgreeing: 0 },
      { role: "key_fact", agreeing: 2, dropped: true, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: "cornerstone", agreeing: 2, dropped: true, riskAgreeing: 0 },
    ]);

    const marks = await labelRoles([block]);

    const lensOwn = [
      [line(1), "main", "solid"],
      [line(2), "key_fact", "solid"],
    ];
    expect(drawn(block, marks)).toEqual(lensOwn);
    expect(drawn(block, cachedRoleMarks([block]))).toEqual(lensOwn);
    expect(feedback).not.toHaveBeenCalled();
  });

  it("describes a line as the roles call sees it, with the lens's view only while the cache holds the exact note", async () => {
    const blocks = [
      { ...blockWithSentences(3, "One"), listed: true },
      { ...blockWithSentences(3, "Two"), listed: true },
    ];
    expect(noteLines(blocks).results).toBeNull();
    expect(ratedLine("notes/a.md", noteLines(blocks), 0).lens).toBeNull();

    invoke.mockResolvedValueOnce([
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: "main", agreeing: 3, dropped: false, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: "key_fact", agreeing: 2, dropped: true, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
    ]);
    await labelRoles(blocks);
    const lines = noteLines(blocks);
    const place = placeAt(lines, 1, blocks[1].sentences[1].start);

    expect(place).toBe(4);
    expect(ratedLine("notes/a.md", lines, place)).toEqual({
      note: "notes/a.md",
      sentence: "Two sentence number 2 has words.",
      place: 4,
      size: 6,
      listed: true,
      lens: { role: null, voted: "key_fact", agreeing: 2 },
    });
    expect(ratedLine("notes/a.md", lines, 1).lens).toEqual({ role: "main", voted: "main", agreeing: 3 });
    expect(ratedLine("notes/a.md", lines, 0).lens).toEqual({ role: null, voted: null, agreeing: 0 });

    // Between two sentences is the next one, past the last is the last, and a block with none has no line.
    expect(placeAt(lines, 0, blocks[0].sentences[0].end + 1)).toBe(1);
    expect(placeAt(lines, 0, blocks[0].text.length + 5)).toBe(2);
    expect(placeAt(lines, 7, 0)).toBe(-1);

    const edited = [blocks[0], { ...blockWithSentences(3, "Changed"), listed: true }];
    expect(noteLines(edited).results).toBeNull();
  });

  it("takes the lens's view from a role mark still standing on the line once the cache no longer holds the note", async () => {
    const blocks = [blockWithSentences(5, "Kept")];
    invoke.mockResolvedValueOnce([
      { role: "key_fact", agreeing: 2, dropped: false, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
      { role: null, agreeing: 0, dropped: false, riskAgreeing: 0 },
    ]);
    await labelRoles(blocks);
    const roleMark = (role: LensRole, certainty: "solid" | "dotted"): LensMark => ({
      kind: "role",
      block: 0,
      start: 0,
      end: 10,
      role,
      certainty,
    });
    const meaningMark: LensMark = { kind: "meaning", block: 0, start: 0, end: 10, label: "claim", certainty: "solid" };

    // While the cache holds the note, its result wins over whatever stands.
    expect(ratedLine("n.md", noteLines(blocks), 0, roleMark("main", "solid")).lens).toEqual({
      role: "key_fact",
      voted: "key_fact",
      agreeing: 2,
    });

    const stale = noteLines([blockWithSentences(5, "Edited")]);
    expect(ratedLine("n.md", stale, 0, roleMark("main", "solid")).lens).toEqual({ role: "main", voted: "main", agreeing: 3 });
    expect(ratedLine("n.md", stale, 0, roleMark("cornerstone", "dotted")).lens).toEqual({
      role: "cornerstone",
      voted: "cornerstone",
      agreeing: 2,
    });
    expect(ratedLine("n.md", stale, 0, roleMark("picked", "solid")).lens).toBeNull();
    expect(ratedLine("n.md", stale, 0, meaningMark).lens).toBeNull();
    expect(ratedLine("n.md", stale, 0).lens).toBeNull();
  });
});
