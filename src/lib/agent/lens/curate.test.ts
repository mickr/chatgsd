import { describe, expect, it } from "vitest";
import { curatedMarks } from "./curate";
import type { BackingVerdict, LensBlock, LensLabel, PositionedMark } from "./types";

/** One block per sentence, laid out ten positions apart, with optional section numbers. */
function note(count: number, sections: number[] = []): LensBlock[] {
  return Array.from({ length: count }, (_, i) => ({
    text: `Sentence ${i}.`,
    sentences: [{ text: `Sentence ${i}.`, start: 0, end: 11 }],
    section: sections[i] ?? 0,
  }));
}

function meaning(block: number, label: LensLabel, certainty: "solid" | "dotted" = "solid"): PositionedMark {
  return {
    from: block * 10,
    to: block * 10 + 9,
    mark: { kind: "meaning", block, start: 0, end: 11, label, certainty },
  };
}

function backing(block: number, verdict: BackingVerdict): PositionedMark {
  return {
    from: block * 10 + 2,
    to: block * 10 + 4,
    mark: { kind: "backing", block, start: 2, end: 4, specific: "42", verdict, readId: null },
  };
}

function role(block: number): PositionedMark {
  return {
    from: block * 10,
    to: block * 10 + 9,
    mark: { kind: "role", block, start: 0, end: 11, role: "key_fact", certainty: "solid" },
  };
}

function drawnLabels(marks: PositionedMark[]): string[] {
  return marks.flatMap(({ mark }) =>
    mark.kind === "meaning" ? [`${mark.label}@${mark.block}${mark.run ? `×${mark.run}` : ""}`] : [],
  );
}

describe("curatedMarks", () => {
  it("never draws labels that only say what a line is, or that the passes split on", () => {
    const blocks = note(12);
    const marks = [meaning(0, "support"), meaning(1, "claim"), meaning(3, "hedge", "dotted"), meaning(5, "question")];

    expect(drawnLabels(curatedMarks(blocks, marks))).toEqual(["question@5"]);
  });

  it("merges adjacent lines sharing a label into one run spanning them all", () => {
    const blocks = note(12);
    const facts = [0, 1, 6, 7, 9, 10].map((block) => meaning(block, "support"));
    const marks = [
      ...facts,
      meaning(2, "commitment"),
      meaning(3, "commitment"),
      meaning(4, "commitment"),
      meaning(8, "hedge"),
    ];

    const drawn = curatedMarks(blocks, marks);

    expect(drawnLabels(drawn)).toEqual(["commitment@2×3", "hedge@8"]);
    const run = drawn.find((entry) => entry.mark.kind === "meaning" && entry.mark.run);
    expect(run).toMatchObject({ from: 20, to: 49 });
  });

  it("starts a new run at a heading, and after a line labelled otherwise", () => {
    const blocks = note(24, [0, 0, ...Array<number>(22).fill(1)]);
    const marks = [
      ...[8, 9, 10, 11, 12, 13].map((block) => meaning(block, "support")),
      meaning(0, "commitment"),
      meaning(1, "commitment"),
      meaning(2, "commitment"),
      meaning(3, "hedge"),
      meaning(4, "commitment"),
    ];

    expect(drawnLabels(curatedMarks(blocks, marks)).sort()).toEqual([
      "commitment@0×2",
      "commitment@2",
      "commitment@4",
      "hedge@3",
    ]);
  });

  it("treats a label most labelled lines share as the note's register and draws none of it", () => {
    const blocks = note(12);
    const marks = [
      meaning(0, "recommendation"),
      meaning(2, "recommendation"),
      meaning(4, "recommendation"),
      meaning(6, "support"),
      meaning(8, "question"),
    ];

    expect(drawnLabels(curatedMarks(blocks, marks))).toEqual(["question@8"]);
  });

  it("draws one run per six sentences, the ones that ask most of the writer first", () => {
    const blocks = note(12);
    const marks = [
      meaning(0, "recommendation"),
      meaning(2, "padding"),
      meaning(4, "assumption"),
      meaning(6, "question"),
      meaning(8, "commitment"),
      meaning(10, "hedge"),
    ];

    expect(drawnLabels(curatedMarks(blocks, marks))).toEqual(["assumption@4", "question@6"]);
  });

  it("lets a role outrank the meaning label on its line and pass through as drawn", () => {
    const blocks = note(6);
    const marks = [role(1), meaning(1, "question"), meaning(3, "hedge")];

    const drawn = curatedMarks(blocks, marks);

    expect(drawn).toContain(marks[0]);
    expect(drawnLabels(drawn)).toEqual(["hedge@3"]);
  });

  it("always draws a figure with no source, and checked or uncheckable figures only on a role's line", () => {
    const blocks = note(6);
    const marks = [role(1), backing(0, "missing"), backing(1, "unknown"), backing(2, "unknown"), backing(3, "found")];

    const drawn = curatedMarks(blocks, marks);

    expect(drawn).toHaveLength(3);
    expect(drawn).toEqual(expect.arrayContaining([marks[0], marks[1], marks[2]]));
  });
});
