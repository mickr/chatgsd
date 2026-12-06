import { describe, expect, it } from "vitest";
import { replay, scoreCounts } from "./replay.mjs";

const sentences = ["Keep the backup.", "The restore is blocked.", "The report is ready.", "The meeting ended.", "The next review is tomorrow."];
const value = {
  id: "fixture", kind: "wanted", notes: false, reader: "", sentences,
  gold: sentences.map((_, i) => ({ positive: Number(i < 2), negative: Number(i >= 2 && i < 4), unknown: Number(i === 4), ticked: i === 0 })),
};
const run = ["main", "key_fact", null, null, null];

describe("offline role replay", () => {
  it("scores all ten combinations with wanted lines and important picks intact", () => {
    const results = replay(value, Array(5).fill(run));
    expect(results).toHaveLength(10);
    for (const result of results) expect(result).toMatchObject({ tp: 2, fp: 0, important_drawn: 1, positives: 2 });
  });
  it("gives abstention zero recall and F1", () => {
    const [result] = replay(value, Array(5).fill(Array(5).fill(null)));
    expect(scoreCounts({ ...result, trials: 1 })).toMatchObject({ wanted_f1: 0, wanted_recall: 0, wanted_precision: 0, important_recall: 0 });
  });
  it("penalizes wrong selections and counts unknown marks separately", () => {
    const [result] = replay(value, Array(5).fill([null, null, "key_fact", null, "cornerstone"]));
    expect(result).toMatchObject({ tp: 0, fp: 1, unknown: 1 });
    expect(scoreCounts({ ...result, trials: 1 })).toMatchObject({ wanted_f1: 0, judged_coverage: 50 });
  });
  it("caps main roles at two with stable sentence-order ties", () => {
    const [result] = replay(value, Array(5).fill(Array(5).fill("main")));
    expect(result).toMatchObject({ tp: 2, fp: 0, drawn_sentences: 2 });
  });
  it("fails instead of silently omitting incomplete or invalid saved runs", () => {
    expect(() => replay(value, Array(4).fill(run))).toThrow();
    expect(() => replay(value, Array(5).fill(["main"]))).toThrow();
    expect(() => replay(value, Array(5).fill(Array(5).fill("invented")))).toThrow();
  });
});
