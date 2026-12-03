import { expect, it } from "vitest";
import type { TranscriptItem } from "../../context/AgentContext";
import { peekLines, readHolding } from "./citations";

type Tool = Extract<TranscriptItem, { type: "tool" }>;

const PATH = "/repo/npm/chatgsd/bin/chatgsd.js";
const EXCERPT = 'if (process.platform !== "darwin" || process.arch !== "arm64") {\n  console.error("ChatGSD is available for Apple Silicon Macs.");';
const FILE = '20: if (process.platform !== "darwin" || process.arch !== "arm64") {\n21:   console.error("ChatGSD is available for Apple Silicon Macs.");';
const read = (id: string, input: unknown, output: string, ok = true): Tool => ({ id, type: "tool", name: "read_file", input, ok, output });

it("vouches for a citation only when a read of that file returned it as consecutive whole lines", () => {
  const fileRead = read("view", { Path: PATH }, FILE);
  expect(readHolding([fileRead], { path: PATH, excerpt: EXCERPT })).toBe(fileRead);
  // A command's relative file argument counts once resolved against the folder it ran in.
  const sed = read("sed", { command: "sed -n 18,24p bin/chatgsd.js", cwd: "/repo/npm/chatgsd" }, FILE);
  expect(readHolding([sed], { path: "npm/chatgsd/bin/chatgsd.js", excerpt: EXCERPT })).toBe(sed);
  expect(readHolding([{ ...fileRead, ok: false }], { path: PATH, excerpt: EXCERPT })).toBeNull();
});

it("refuses a citation the read can't back", () => {
  const fileRead = read("view", { Path: PATH }, FILE);
  // The right lines under another file's name.
  expect(readHolding([fileRead], { path: "/repo/npm/chatgsd/lib/install.js", excerpt: EXCERPT })).toBeNull();
  // Lines split across two reads of the same file.
  const [first, second] = FILE.split("\n");
  expect(readHolding([read("a", { Path: PATH }, first), read("b", { Path: PATH }, second)], { path: PATH, excerpt: EXCERPT })).toBeNull();
  // The cited lines out of order, or a fragment of a line.
  expect(readHolding([fileRead], { path: PATH, excerpt: EXCERPT.split("\n").reverse().join("\n") })).toBeNull();
  expect(readHolding([fileRead], { path: PATH, excerpt: 'process.arch !== "arm64"' })).toBeNull();
  // Nothing specific enough to identify a place in the file.
  expect(readHolding([read("c", { Path: PATH }, "20: }\n21: }")], { path: PATH, excerpt: "}\n}" })).toBeNull();
});

it("peeks at the cited lines with their neighbours and the read's own line numbers", () => {
  const output = "19: \n20: if (bad) {\n21:   console.error(\"no\");\n22:   process.exit(1);\n23: }";
  // The agent said line 40; the read's gutter says 20, and the gutter wins.
  expect(peekLines(output, "if (bad) {\n  console.error(\"no\");", 40)).toEqual([
    { number: 19, text: "", cited: false },
    { number: 20, text: "if (bad) {", cited: true },
    { number: 21, text: "  console.error(\"no\");", cited: true },
    { number: 22, text: "  process.exit(1);", cited: false },
  ]);
  // A raw file read has no gutter, so the cited line numbers it.
  expect(peekLines("a\nb\nc", "b", 7)).toEqual([
    { number: 6, text: "a", cited: false },
    { number: 7, text: "b", cited: true },
    { number: 8, text: "c", cited: false },
  ]);
  // No backing read: show only what was cited.
  expect(peekLines(null, "x\ny", null)).toEqual([
    { number: null, text: "x", cited: true },
    { number: null, text: "y", cited: true },
  ]);
});
