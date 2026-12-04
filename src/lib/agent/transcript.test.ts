import { describe, expect, it } from "vitest";
import { mentions, readMarkdownTranscript, readTranscript, transcriptText } from "./transcript";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString();
const meeting = (transcript: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ conversation: { title: "Checkout sync", owner_name: "Sam", summary_markdown: "### Decisions\n- Cards first", participants: [{ name: "Sam" }, { name: "Ana" }], transcript, ...extra } });

describe("readTranscript", () => {
  it("joins a speaker's consecutive segments into one turn timed from the first word", () => {
    const transcript = readTranscript(meeting([
      { speaker_name: "Ana", start_time: at(0), text: "Let's ship cards first." },
      { speaker_name: "Ana", start_time: at(4), text: "Refunds can wait." },
      { speaker_name: "Ravi", start_time: at(70), text: "Agreed." },
    ]))!;
    expect(transcript.turns).toEqual([
      { speaker: "Ana", at: "0:00", text: "Let's ship cards first. Refunds can wait.", continued: false },
      { speaker: "Ravi", at: "1:10", text: "Agreed.", continued: false },
    ]);
    expect(transcript.summary).toBe("### Decisions\n- Cards first");
    expect(transcript.people).toEqual(["Sam", "Ana", "Ravi"]);
  });

  it("credits the recorder with what their microphone heard when the segment has no name", () => {
    const transcript = readTranscript(meeting([
      { speaker: { source: "microphone", name: null }, speaker_source: "microphone", start_time: at(0), text: "Can you hear me?" },
      { speaker: { source: "system" }, start_time: at(3), text: "Yes." },
    ]))!;
    expect(transcript.turns.map((turn) => turn.speaker)).toEqual(["Sam", "Call audio"]);
  });

  it("splits a long stretch so each part can be quoted on its own", () => {
    const sentence = "We keep the retry budget per merchant, not per card. ".repeat(10);
    const transcript = readTranscript(meeting([
      { speaker_name: "Ana", text: sentence },
      { speaker_name: "Ana", text: "And refunds come after the ledger." },
    ]))!;
    expect(transcript.turns.map((turn) => [turn.continued, turn.at])).toEqual([[false, null], [true, null]]);
  });

  it("splits one long segment at sentence ends, so a recorder's monologue can be quoted a part at a time", () => {
    const sentence = "The collector service validates each ticket against the standard before it is filed. ";
    const transcript = readTranscript(meeting([{ speaker_name: "Ana", start_time: at(5), text: sentence.repeat(12).trim() }]))!;
    expect(transcript.turns.length).toBeGreaterThan(2);
    for (const turn of transcript.turns) {
      expect(turn.text.length).toBeLessThan(480);
      expect(turn.text.endsWith(".")).toBe(true);
    }
    expect(transcript.turns.map((turn) => turn.continued)).toEqual(transcript.turns.map((_, index) => index > 0));
    expect(transcript.turns.map((turn) => turn.text).join(" ")).toBe(sentence.repeat(12).trim());
  });

  it("times each part of a long segment by how far into it it comes", () => {
    const sentence = "The collector service validates each ticket against the standard before it is filed. ";
    const transcript = readTranscript(meeting([
      { speaker_name: "Ana", start_time: at(0), text: sentence.repeat(12).trim() },
      { speaker_name: "Ravi", start_time: at(120), text: "Agreed." },
    ]))!;
    const times = transcript.turns.map((turn) => turn.at);
    expect(times[0]).toBe("0:00");
    expect(times[times.length - 1]).toBe("2:00");
    expect(new Set(times).size).toBe(times.length);
  });

  it("finds no transcript in an answer without one", () => {
    expect(readTranscript(JSON.stringify({ conversation: { title: "Checkout sync", summary: "Cards first" } }))).toBeNull();
    expect(readTranscript("A meeting about checkout.")).toBeNull();
  });
});

describe("mentions", () => {
  const turns = [
    { speaker: "Ana", at: "0:00", text: "Retry the capture once.", continued: false },
    { speaker: "Ravi", at: "0:10", text: "Only once? The capture limit is three.", continued: false },
  ];

  it("finds the turns that say every searched word, in any case", () => {
    expect(mentions(turns, "capture ONCE")).toEqual([0, 1]);
    expect(mentions(turns, "limit capture")).toEqual([1]);
    expect(mentions(turns, "  ")).toEqual([]);
  });
});

describe("transcriptText", () => {
  const turns = Array.from({ length: 200 }, (_, index) => ({
    speaker: index % 2 ? "Ravi" : "Ana",
    at: `${index}:00`,
    text: index === 150 ? "The refund path waits for the ledger." : index === 20 ? "Cards ship first, that's settled." : `Filler turn number ${index} about nothing much.`,
    continued: false,
  }));
  const transcript = { summary: "Cards first.", people: ["Ana", "Ravi"], turns };

  it("gives the whole meeting when it fits", () => {
    const text = transcriptText(transcript, {}, 1_000_000);
    expect(text.startsWith("Summary:\nCards first.\n\nTranscript:\n[0:00] Ana: Filler turn number 0")).toBe(true);
    expect(text.split("\n").filter((line) => line.startsWith("[")).length).toBe(200);
  });

  it("cuts a long one to the stretches around what was searched and quoted, keeping the quote whole", () => {
    const text = transcriptText(transcript, { query: "refund", quoted: ["Cards ship first, that's settled."] }, 1500);
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text).toContain("[20:00] Ana: Cards ship first, that's settled.");
    expect(text).toContain("[150:00] Ana: The refund path waits for the ledger.");
    expect(text).toContain("…");
    expect(text).not.toContain("Filler turn number 100 ");
  });
});

describe("readMarkdownTranscript", () => {
  it("reads a meeting saved as Markdown with speaker lines above their words", () => {
    const transcript = readTranscript([
      "# Ticket standards",
      "",
      "<!-- hex:notes -->",
      "## Summary",
      "",
      "Teams should share one ticket template.",
      "",
      "_Written on this Mac by Apple Intelligence._",
      "<!-- /hex:notes -->",
      "",
      "## Transcript",
      "",
      "**Them** · 00:00",
      "So as a company we adopted a standard.",
      "",
      "**You** · 00:39",
      "Who enforces it?",
      "",
      "**Them** · 01:52",
      "Nobody, yet.",
      "Which is the problem.",
    ].join("\n"))!;
    expect(transcript.summary).toBe("Teams should share one ticket template.");
    expect(transcript.turns).toEqual([
      { speaker: "Them", at: "0:00", text: "So as a company we adopted a standard.", continued: false },
      { speaker: "You", at: "0:39", text: "Who enforces it?", continued: false },
      { speaker: "Them", at: "1:52", text: "Nobody, yet. Which is the problem.", continued: false },
    ]);
  });

  it("reads one-line turns, timed before or after the name", () => {
    expect(readMarkdownTranscript("[00:01] Ana: Cards first.\n[00:04] Ravi: Agreed.\n[01:00:09] Ana: Then refunds.")!.turns.map((turn) => turn.at))
      .toEqual(["0:01", "0:04", "1:00:09"]);
    expect(readMarkdownTranscript("**Ana** (00:01): Cards first.\n**Ravi** (00:04): Agreed.\n**Ana** (00:09): Then refunds.")!.people)
      .toEqual(["Ana", "Ravi"]);
  });

  it("doesn't take an ordinary note for a meeting", () => {
    expect(readMarkdownTranscript("# Plan\n\nNote: ship cards first.\nRisk: the freeze.\nOwner: Ana\nSee: https://example.test")).toBeNull();
  });
});
