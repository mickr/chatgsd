import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import grade from "./assert.mjs";
import { FEATURES, features, filterFor, keeps } from "./filter.mjs";
import { noteFor, sentencesOf } from "./provider.mjs";

const shippedWeights = () =>
  JSON.parse(readFileSync(new URL("../../src-tauri/src/agent/lens_filter.json", import.meta.url), "utf8"));
/** One feature of a note's only line. */
const feature = (name, sentence, reader = "") => features(sentence, 0, 1, reader)[FEATURES.indexOf(name)];

describe("the evals' copy of the roles filter", () => {
  it("keeps and drops each parity line as the script's probability says", () => {
    const weights = shippedWeights();

    for (const line of weights.parity) {
      expect(keeps(line.sentence, line.place, line.size, line.reader), line.sentence).toBe(
        line.probability >= weights.keep_at,
      );
    }
  });

  it("refuses weights whose parity lines it doesn't reproduce, naming the line and the feature", () => {
    const weights = shippedWeights();
    const line = weights.parity.find((entry) => entry.sentence.includes("\u0663"));
    line.features[FEATURES.indexOf("figure")] = 0;

    expect(() => filterFor(weights)).toThrow(`figure of ${JSON.stringify(line.sentence)} is 1, the script has 0`);
  });

  it("refuses weights whose parity probability it doesn't reproduce", () => {
    const weights = shippedWeights();
    weights.parity[0].probability += 1e-6;

    expect(() => filterFor(weights)).toThrow(`the probability of ${JSON.stringify(weights.parity[0].sentence)}`);
  });

  it("refuses weights that list the features in another order", () => {
    const weights = shippedWeights();
    weights.features.reverse();

    expect(() => filterFor(weights)).toThrow("not filter.mjs's place, words");
  });

  it("names the reader by first name as a whole word, and nobody when the writer gave no name", () => {
    expect(feature("names_reader", "Sam to send it.", "Sam Okafor")).toBe(1);
    expect(feature("names_reader", "Ask Sam.", "Sam")).toBe(1);
    expect(feature("names_reader", "Samantha to book it.", "Sam")).toBe(0);
    expect(feature("names_reader", "sam to send it.", "Sam")).toBe(0);
    expect(feature("names_reader", "Sam to send it.", "  Sam\tOkafor ")).toBe(1);
    expect(feature("names_reader", "Sam to send it.")).toBe(0);
    expect(feature("others_task", "Sam to send it.")).toBe(1);
  });

  it("follows Python on combining marks, other scripts' digits and the separators U+001C to U+001F", () => {
    // A decomposed accent is not a word character in Python, so this is no label.
    expect(feature("label", "De\u0301cision: keep it.")).toBe(0);
    expect(feature("label", "D\u00e9cision: keep it.")).toBe(1);
    expect(feature("figure", "Due in \u0663 weeks.")).toBe(1);
    // Python splits words and trims on U+001F, and JavaScript's \s does not.
    expect(feature("words", "Is it\u001Fdone?\u001F")).toBe(Math.log(3));
    expect(feature("question", "Is it done?\u001F")).toBe(1);
    expect(feature("ends_on_name", "Follow up (Ana)\u001F")).toBe(1);
  });
});

describe("grading a roles run", () => {
  // roadmap-sync.md is mostly list lines, and the filter turns this line of it down.
  const dropped = "Shipping without offline mode was discussed and rejected";
  const rows = [{ has: dropped, is: "-" }];
  const sentences = sentencesOf(noteFor("roadmap-sync.md"));
  const output = sentences.map((sentence) => `[${sentence.startsWith(dropped) ? "cornerstone" : "-"}] ${sentence}`).join("\n");

  it("grades a drawn role the filter turns down as nothing on a note from a meeting", () => {
    const graded = grade(output, { vars: { task: "roles", doc: "roadmap-sync.md", expect: rows } });

    expect(graded.reason).toContain(`ok   - ← got -: "${dropped}"`);
  });

  it("grades the same marks as drawn on a prose note and for sentence labels", () => {
    const prose = grade(output, { vars: { task: "roles", doc: "incident.md", expect: rows } });
    const labels = grade(output, { vars: { task: "labels", doc: "roadmap-sync.md", expect: rows } });

    expect(prose.reason).toContain(`MISS - ← got cornerstone: "${dropped}"`);
    expect(labels.reason).toContain(`MISS - ← got cornerstone: "${dropped}"`);
  });
});
