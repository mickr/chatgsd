import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  labelsFor,
  loadLineLabels,
  loadLineVerdicts,
  onLineFeedbackChange,
  recordGeneration,
  recordLines,
  recordRisk,
  resetLineLabels,
  resetLineVerdicts,
  riskVerdictFor,
  shownRole,
  verdictFor,
  type LineVerdict,
  type RatedLine,
} from "./feedback";
import type { LensModelRole, LensRole } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const line: RatedLine = {
  note: "notes/kickoff.md",
  sentence: "Sam to send the revised quote by Friday.",
  place: 1,
  size: 24,
  listed: true,
  lens: { role: null, voted: "key_fact", agreeing: 2 },
};

function deferred() {
  let settle!: { resolve: (value?: unknown) => void; reject: (error: unknown) => void };
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle };
}

function onFile(verdicts: Record<string, boolean>) {
  invoke.mockImplementation(async (command: string) =>
    command === "lens_feedback_verdicts" ? verdicts : undefined,
  );
}

beforeEach(() => {
  invoke.mockReset();
  resetLineVerdicts();
  resetLineLabels();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("shownRole", () => {
  const cases: [LensModelRole | null, LineVerdict | null, LensRole | null][] = [
    [null, null, null],
    [null, "wanted", "picked"],
    [null, "unwanted", null],
    ["main", null, "main"],
    ["main", "wanted", "main"],
    ["main", "unwanted", null],
    ["cornerstone", null, "cornerstone"],
    ["cornerstone", "wanted", "cornerstone"],
    ["cornerstone", "unwanted", null],
    ["key_fact", null, "key_fact"],
    ["key_fact", "wanted", "key_fact"],
    ["key_fact", "unwanted", null],
  ];

  it.each(cases)("the lens's %s with the writer's %s draws %s", (lens, verdict, drawn) => {
    expect(shownRole(lens, verdict)).toBe(drawn);
  });
});

describe("the writer's verdicts", () => {
  it("are read once a session, by exact line, ignoring anything that isn't a verdict", async () => {
    onFile({ "Ship it.": true, "Ana will draft the plan.": false, "Odd.": "yes" } as unknown as Record<string, boolean>);

    await Promise.all([loadLineVerdicts(), loadLineVerdicts()]);
    await loadLineVerdicts();

    expect(invoke).toHaveBeenCalledExactlyOnceWith("lens_feedback_verdicts");
    expect(verdictFor("Ship it.")).toBe("wanted");
    expect(verdictFor("Ana will draft the plan.")).toBe("unwanted");
    expect(verdictFor("ship it.")).toBeNull();
    expect(verdictFor("Odd.")).toBeNull();
  });

  it("leave none and only warn when the file can't be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    invoke.mockRejectedValueOnce("Couldn't read your ratings: denied");

    await expect(loadLineVerdicts()).resolves.toBeUndefined();

    expect(verdictFor("Ship it.")).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("keep a rating made while the file is still loading", async () => {
    const file = deferred();
    invoke.mockImplementation((command: string) =>
      command === "lens_feedback_verdicts" ? file.promise : Promise.resolve(),
    );
    const loading = loadLineVerdicts();

    await recordLines([line], null);
    await recordLines([{ ...line, sentence: "Ship it." }], "unwanted");
    file.resolve({ [line.sentence]: true, "Ship it.": true, "Ana will draft the plan.": false });
    await loading;

    expect(verdictFor(line.sentence)).toBeNull();
    expect(verdictFor("Ship it.")).toBe("unwanted");
    expect(verdictFor("Ana will draft the plan.")).toBe("unwanted");
  });
});

describe("recordLines", () => {
  it("sends the line as the training script reads it", async () => {
    invoke.mockResolvedValue(undefined);

    await expect(recordLines([line], "unwanted")).resolves.toBeNull();
    await recordLines([{ ...line, lens: null }], null);

    expect(invoke.mock.calls).toEqual([
      [
        "lens_feedback_record",
        {
          entry: {
            kind: "line",
            note: "notes/kickoff.md",
            sentence: "Sam to send the revised quote by Friday.",
            place: 1,
            size: 24,
            listed: true,
            lens: { role: null, voted: "key_fact", agreeing: 2 },
            wanted: false,
          },
        },
      ],
      [
        "lens_feedback_record",
        {
          entry: {
            kind: "line",
            note: "notes/kickoff.md",
            sentence: "Sam to send the revised quote by Friday.",
            place: 1,
            size: 24,
            listed: true,
            lens: null,
            wanted: null,
          },
        },
      ],
    ]);
  });

  it("holds the verdict before the save finishes", async () => {
    const save = deferred();
    invoke.mockReturnValueOnce(save.promise);

    const saving = recordLines([line], "wanted");
    expect(verdictFor(line.sentence)).toBe("wanted");

    save.resolve();
    await expect(saving).resolves.toBeNull();
    expect(verdictFor(line.sentence)).toBe("wanted");
  });

  it("puts the earlier verdict back and returns the error when the save fails", async () => {
    onFile({ [line.sentence]: true });
    await loadLineVerdicts();
    invoke.mockRejectedValueOnce("Couldn't save your rating: disk full");

    const saving = recordLines([line], "unwanted");
    expect(verdictFor(line.sentence)).toBe("unwanted");

    await expect(saving).resolves.toBe("Couldn't save your rating: disk full");
    expect(verdictFor(line.sentence)).toBe("wanted");
  });

  it("forgets a first verdict whose save fails", async () => {
    invoke.mockRejectedValueOnce(new Error("Couldn't save your rating: disk full"));

    await expect(recordLines([line], "wanted")).resolves.toBe("Couldn't save your rating: disk full");

    expect(verdictFor(line.sentence)).toBeNull();
  });
});

describe("onLineFeedbackChange", () => {
  const unsubscribes: (() => void)[] = [];
  const listen = (listener: () => void) => unsubscribes.push(onLineFeedbackChange(listener));

  afterEach(() => {
    for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  });

  it("tells a listener when the saved verdicts arrive, and not when they can't be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const listener = vi.fn(() => verdictFor("Ship it."));
    listen(listener);
    invoke.mockRejectedValueOnce("Couldn't read your ratings: denied");

    await loadLineVerdicts();
    expect(listener).not.toHaveBeenCalled();

    resetLineVerdicts();
    onFile({ "Ship it.": true });
    await loadLineVerdicts();
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveLastReturnedWith("wanted");
  });

  it("tells a listener the moment a line is rated or a rating withdrawn, and again when a failed save puts the earlier verdict back", async () => {
    const seen: (LineVerdict | null)[] = [];
    listen(() => seen.push(verdictFor(line.sentence)));
    const save = deferred();
    invoke.mockReturnValueOnce(Promise.resolve()).mockReturnValueOnce(save.promise);

    await recordLines([line], "wanted");
    const withdrawing = recordLines([line], null);
    expect(seen).toEqual(["wanted", null]);

    save.reject("Couldn't save your rating: disk full");
    await withdrawing;
    expect(seen).toEqual(["wanted", null, "wanted"]);
  });

  it("tells a listener once for a rating of many lines, and once more when some of their saves fail", async () => {
    const lines = ["One.", "Two.", "Three."].map((sentence, place) => ({ ...line, sentence, place }));
    const seen: (LineVerdict | null)[][] = [];
    listen(() => seen.push(lines.map((each) => verdictFor(each.sentence))));
    invoke
      .mockReturnValueOnce(Promise.resolve())
      .mockReturnValueOnce(Promise.reject("Couldn't save your rating: disk full"))
      .mockReturnValueOnce(Promise.resolve());

    await expect(recordLines(lines, "wanted")).resolves.toBe("Couldn't save your rating: disk full");

    expect(seen).toEqual([
      ["wanted", "wanted", "wanted"],
      ["wanted", null, "wanted"],
    ]);
  });

  it("stops telling a listener once it unsubscribes", async () => {
    const listener = vi.fn();
    const unsubscribe = onLineFeedbackChange(listener);
    invoke.mockResolvedValue(undefined);

    unsubscribe();
    await recordLines([line], "unwanted");

    expect(listener).not.toHaveBeenCalled();
  });
});

describe("recordGeneration", () => {
  it("sends everything drawn on the note, picks included", async () => {
    invoke.mockResolvedValue(undefined);

    const error = await recordGeneration(
      {
        note: "notes/kickoff.md",
        size: 24,
        listed: true,
        marked: [
          { sentence: "Decision: ship it on 3 March.", place: 0, role: "main" },
          { sentence: "Ana will draft the plan.", place: 2, role: "picked" },
        ],
      },
      "wanted",
    );

    expect(error).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("lens_feedback_record", {
      entry: {
        kind: "generation",
        note: "notes/kickoff.md",
        size: 24,
        listed: true,
        marked: [
          { sentence: "Decision: ship it on 3 March.", place: 0, role: "main" },
          { sentence: "Ana will draft the plan.", place: 2, role: "picked" },
        ],
        wanted: true,
      },
    });
  });
});

describe("recordRisk", () => {
  it("records risk thumbs under the risk label family with risk_agreeing and never touches role verdicts", async () => {
    invoke.mockImplementation(async (command: string) =>
      command === "lens_feedback_labels"
        ? {
            "Loaded risk.": { role: null, risk: "risk", meaning: null },
            "Dismissed risk.": { role: "cornerstone", risk: "not_risk", meaning: null },
          }
        : undefined,
    );
    await loadLineLabels();
    expect(riskVerdictFor("Loaded risk.")).toBe("wanted");
    expect(labelsFor("Loaded risk.")).toEqual(["risk"]);
    expect(riskVerdictFor("Dismissed risk.")).toBe("unwanted");
    expect(labelsFor("Dismissed risk.")).toEqual(["cornerstone"]);

    invoke.mockReset().mockResolvedValue(undefined);
    const riskyLine = {
      ...line,
      lens: { role: "cornerstone" as const, voted: "cornerstone" as const, agreeing: 3, riskAgreeing: 2 },
      meaning: null,
    };

    await expect(recordRisk([riskyLine], "unwanted")).resolves.toBeNull();
    expect(riskVerdictFor(riskyLine.sentence)).toBe("unwanted");
    expect(labelsFor(riskyLine.sentence)).toEqual([]);
    expect(verdictFor(riskyLine.sentence)).toBeNull();

    await expect(recordRisk([riskyLine], null)).resolves.toBeNull();
    expect(riskVerdictFor(riskyLine.sentence)).toBeNull();

    expect(invoke.mock.calls).toEqual([
      [
        "lens_feedback_record",
        {
          entry: {
            kind: "label",
            note: "notes/kickoff.md",
            sentence: riskyLine.sentence,
            place: 1,
            size: 24,
            listed: true,
            lens: { role: "cornerstone", voted: "cornerstone", agreeing: 3, risk_agreeing: 2 },
            meaning: null,
            family: "risk",
            label: "not_risk",
          },
        },
      ],
      [
        "lens_feedback_record",
        {
          entry: {
            kind: "label",
            note: "notes/kickoff.md",
            sentence: riskyLine.sentence,
            place: 1,
            size: 24,
            listed: true,
            lens: { role: "cornerstone", voted: "cornerstone", agreeing: 3, risk_agreeing: 2 },
            meaning: null,
            family: "risk",
            label: null,
          },
        },
      ],
    ]);
  });
});
