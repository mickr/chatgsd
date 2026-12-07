import { describe, expect, it } from "vitest";
import { sentencesIn } from "./blocks";

describe("sentencesIn", () => {
  it("splits normal prose and preserves exact UTF-16 offsets", () => {
    const text = "  Monthly churn went from 4.1% in February to 3.2% in May.   Annual-plan churn was flat at 1.1%.  ";
    const sentences = sentencesIn(text);
    expect(sentences.map((s) => s.text)).toEqual([
      "Monthly churn went from 4.1% in February to 3.2% in May.",
      "Annual-plan churn was flat at 1.1%.",
    ]);
    for (const s of sentences) {
      expect(text.slice(s.start, s.end)).toBe(s.text);
    }
  });

  it.each(["\n", "\r\n", "\r"])("keeps wrapped prose intact across %j", (wrap) => {
    const first = `The restore process keeps${wrap}a second copy of every archive.`;
    const second = "The audit job checks it nightly.";
    const text = `  ${first}${wrap}${second}`;
    expect(sentencesIn(text)).toEqual([
      { text: first, start: 2, end: 2 + first.length },
      { text: second, start: 2 + first.length + wrap.length, end: text.length },
    ]);
  });

  it("drops sentences under four words", () => {
    const text = "Too short. Only three words. Churn fell in March. All 86 existing tests pass.";
    expect(sentencesIn(text).map((s) => s.text)).toEqual([
      "Churn fell in March.",
      "All 86 existing tests pass.",
    ]);
  });

  it("keeps abbreviations inside their sentence", () => {
    const text =
      "Dr. Smith met Mr. Jones on Jan. 12 to review Fig. 3 together. They noted e.g. Fast models perform well here.";
    const sentences = sentencesIn(text);
    expect(sentences.map((s) => s.text)).toEqual([
      "Dr. Smith met Mr. Jones on Jan. 12 to review Fig. 3 together.",
      "They noted e.g. Fast models perform well here.",
    ]);
    for (const s of sentences) {
      expect(text.slice(s.start, s.end)).toBe(s.text);
    }
  });

  it("does not split inside filenames like watcher.rs.", () => {
    const text =
      "Reviewers should look closely at the debounce logic in watcher.rs. The fallback to polling stays for now.";
    const sentences = sentencesIn(text);
    expect(sentences.map((s) => s.text)).toEqual([
      "Reviewers should look closely at the debounce logic in watcher.rs.",
      "The fallback to polling stays for now.",
    ]);
    for (const s of sentences) {
      expect(text.slice(s.start, s.end)).toBe(s.text);
    }
  });

  it("keeps trailing citation markers with the sentence they cite", () => {
    const text =
      "PredictKube integrates with KEDA on the client side. [2] The quota was set at 145,905 tons. [3][4]";
    const sentences = sentencesIn(text);
    expect(sentences.map((s) => s.text)).toEqual([
      "PredictKube integrates with KEDA on the client side. [2]",
      "The quota was set at 145,905 tons. [3][4]",
    ]);
    for (const s of sentences) {
      expect(text.slice(s.start, s.end)).toBe(s.text);
    }
  });

  it("preserves exact UTF-16 offsets across non-ASCII and surrogate pairs", () => {
    const text =
      "Tomás Lindqvist will add validation by November 10. 🚀 Café résumé handles naïve façade cleanly.";
    const sentences = sentencesIn(text);
    expect(sentences.map((s) => s.text)).toEqual([
      "Tomás Lindqvist will add validation by November 10.",
      "🚀 Café résumé handles naïve façade cleanly.",
    ]);
    for (const s of sentences) {
      expect(text.slice(s.start, s.end)).toBe(s.text);
    }
  });
});
