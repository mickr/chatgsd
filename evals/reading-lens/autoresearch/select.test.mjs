import { expect, it } from "vitest";
import { select } from "./select.mjs";

it("selects the highest scoring sentences and returns them in document order", () => {
  expect(select([0.2, 0.9, 0.4, 0.8, 0.1], 2)).toEqual([false, true, false, true, false]);
});
it("breaks equal-score ties by document order without changing the input", () => {
  const scores = Object.freeze([0.5, 0.5, 0.5]);
  expect(select(scores, 2)).toEqual([true, true, false]);
});
it("does not manufacture selections for short or empty documents", () => {
  expect(select([0.8], 3)).toEqual([true]);
  expect(select([], 3)).toEqual([]);
});
it("refuses malformed probabilities and invalid budgets", () => {
  for (const scores of [[NaN], [Infinity], [-0.1], [1.1], ["0.8"]]) expect(() => select(scores)).toThrow();
  for (const limit of [0, -1, 1.5, NaN]) expect(() => select([0.8], limit)).toThrow();
});
