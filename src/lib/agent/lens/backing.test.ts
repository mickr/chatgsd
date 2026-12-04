import { describe, expect, it } from "vitest";
import plants from "../../../../docs/prototypes/reading-lens/corpus/plants.json";
import type { TranscriptItem } from "../../../context/AgentContext";
import { CONTEXT_READ } from "../context";
import { backingMarks, RECORDED_OUTPUT_CAP } from "./backing";
import { sentencesIn } from "./blocks";
import type { LensBlock } from "./types";

const CORPUS_FILES = import.meta.glob(
  "../../../../docs/prototypes/reading-lens/corpus/*.md",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

function readCorpus(filename: string): string {
  const key = `../../../../docs/prototypes/reading-lens/corpus/${filename}`;
  const text = CORPUS_FILES[key];
  if (typeof text !== "string") throw new Error(`Missing corpus file: ${filename}`);
  return text;
}

function blockOf(text: string): LensBlock {
  return { text, sentences: sentencesIn(text) };
}

function mcpRead(id: string, output: string, input: unknown = { tool: "get_report" }): TranscriptItem {
  return { id, type: "tool", name: "mcp_call", input, ok: true, output };
}

function blocksFromCorpusMarkdown(markdown: string): LensBlock[] {
  return markdown
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter((paragraph) => paragraph && !paragraph.startsWith("#"))
    .map(blockOf);
}

describe("backingMarks", () => {
  it("returns no marks when there are no outside reads before the reply", () => {
    const blocks = [blockOf("Churn fell to 4.4% on November 3 and cost $412,000.")];
    const items: TranscriptItem[] = [
      { id: "u1", type: "user", text: "Summarize the report." },
      { id: "t1", type: "tool", name: "read_document", input: {}, ok: true, output: "4.4% $412,000" },
      { id: "t2", type: "tool", name: "shell_command", input: {}, ok: true, output: "4.4% $412,000" },
      { id: "t3", type: "tool", name: "mcp_call", input: {}, ok: false, output: "4.4%" },
    ];
    expect(backingMarks(blocks, items)).toEqual([]);
  });

  it("classifies found, missing, and unknown verdicts across numbers, dates, and quotations", () => {
    const read = mcpRead(
      "read-1",
      'Meeting notes from October 14: latency fell to 1800ms. Elena said we will ship the fix on Friday.',
    );
    const blocks = [
      blockOf(
        'On October 14 latency was 1,800 ms and Elena said "we will ship the fix on Friday" while errors hit 38% and she never said "we will cancel the launch" on November 9.',
      ),
    ];

    const marks = backingMarks(blocks, [read]);
    expect(marks).toEqual([
      expect.objectContaining({ kind: "backing", specific: "October 14", verdict: "found", readId: "read-1" }),
      expect.objectContaining({ kind: "backing", specific: "1,800", verdict: "found", readId: "read-1" }),
      expect.objectContaining({
        kind: "backing",
        specific: '"we will ship the fix on Friday"',
        verdict: "found",
        readId: "read-1",
      }),
      expect.objectContaining({ kind: "backing", specific: "38%", verdict: "missing", readId: null }),
      expect.objectContaining({
        kind: "backing",
        specific: '"we will cancel the launch"',
        verdict: "missing",
        readId: null,
      }),
      expect.objectContaining({ kind: "backing", specific: "November 9", verdict: "missing", readId: null }),
    ]);

    for (const mark of marks) {
      if (mark.kind === "backing") {
        expect(blocks[mark.block].text.slice(mark.start, mark.end)).toBe(mark.specific);
      }
    }
  });

  it("applies the echo rule so a specific sent in the tool input does not vouch for itself", () => {
    const echoed = mcpRead(
      "read-echo",
      'Created ticket: "47 minutes of downtime on November 3" and "we will ship the fix soon".',
      {
        tool: "create_ticket",
        arguments: {
          title: "47 minutes on November 3",
          body: "we will ship the fix soon",
        },
      },
    );
    const blocks = [
      blockOf('Checkout failed for 47 minutes on November 3 because "we will ship the fix soon".'),
    ];
    const marks = backingMarks(blocks, [echoed]);
    expect(marks.map((m) => (m.kind === "backing" ? [m.specific, m.verdict, m.readId] : null))).toEqual([
      ["47", "missing", null],
      ["November 3", "missing", null],
      ['"we will ship the fix soon"', "missing", null],
    ]);
  });

  it("leaves the writer's own figures, dates and words unmarked, since no read could vouch for them", () => {
    const asked: TranscriptItem = {
      id: "u1",
      type: "user",
      text: 'Plan for the March 12 deadline with a budget of $40,000. Dana said "ship it without the importer".',
    };
    const read = mcpRead("read-1", "The importer work is estimated at 15 days.");
    const blocks = [
      blockOf(
        'With $40,000 and the March 12 deadline, "ship it without the importer" saves 15 days but costs 22 support hours.',
      ),
    ];
    const marks = backingMarks(blocks, [asked, read]);
    expect(marks.map((m) => (m.kind === "backing" ? [m.specific, m.verdict] : null))).toEqual([
      ["15", "found"],
      ["22", "missing"],
    ]);
  });

  it("marks unfound specifics as unknown when any read is clipped at the recording cap", () => {
    const clippedByEvents = mcpRead(
      "read-clipped",
      `${"a".repeat(18_000)}\n…\n${"b".repeat(12_000)}`,
    );
    const clippedAtCap = mcpRead("read-near-cap", "x".repeat(RECORDED_OUTPUT_CAP));
    const clippedTranscript: TranscriptItem = {
      id: "read-meeting",
      type: "tool",
      name: CONTEXT_READ,
      input: { server: "granola", tool: "get_meeting" },
      ok: true,
      output: "Summary:\nShort.\n\nTranscript, only the parts around what was searched for and quoted (2 of 40 turns):\nA: hello",
    };

    const blocks = [blockOf("Revenue reached $412,000 in May.")];
    for (const read of [clippedByEvents, clippedAtCap, clippedTranscript]) {
      const marks = backingMarks(blocks, [read]);
      expect(marks).toEqual([
        expect.objectContaining({ kind: "backing", specific: "$412,000", verdict: "unknown", readId: null }),
      ]);
    }
  });

  it("compares numbers by digits across formatting differences and skips small bare integers, list ordinals, and citations", () => {
    const read = mcpRead("read-num", "Latency p50 1800ms -> 240ms. Contract value 1900. Date November 30.");
    const blocks = [
      blockOf("1. Step one touched 4 files and dropped latency from 1,800 ms to 240 ms. [12]"),
      blockOf("10. Contract was $1,900 on November 3."),
    ];
    const marks = backingMarks(blocks, [read]);
    expect(marks.map((m) => (m.kind === "backing" ? [m.specific, m.verdict] : null))).toEqual([
      ["1,800", "found"],
      ["240", "found"],
      ["$1,900", "found"],
      // November 3 must not match November 30.
      ["November 3", "missing"],
    ]);
  });

  it("flags exactly the ten planted wrong figures in the reading-lens corpus with no false alarms", () => {
    let totalCaught = 0;

    for (const [name, { wrong }] of Object.entries(plants)) {
      const doc = readCorpus(`${name}.md`);
      const source = readCorpus(`${name}.source.md`);
      const blocks = blocksFromCorpusMarkdown(doc);
      const marks = backingMarks(blocks, [mcpRead(`src-${name}`, source)]);
      const missing = marks
        .filter((mark): mark is Extract<typeof mark, { kind: "backing" }> => mark.kind === "backing" && mark.verdict === "missing")
        .map((mark) => mark.specific);

      expect(missing, `${name} missing specifics`).toEqual(expect.arrayContaining(wrong));
      expect(missing, `${name} should have no false alarms`).toHaveLength(wrong.length);
      totalCaught += missing.length;
    }

    expect(totalCaught).toBe(10);
  });
});
