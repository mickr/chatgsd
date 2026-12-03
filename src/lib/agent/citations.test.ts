import { expect, it } from "vitest";
import type { TranscriptItem } from "../../context/AgentContext";
import { peekLines, readHolding } from "./citations";

type Tool = Extract<TranscriptItem, { type: "tool" }>;
const tool = (id: string, ok: boolean, output: string): Tool => ({ id, type: "tool", name: "shell_command", input: {}, ok, output });

it("vouches for a citation only when one successful read returned all of its lines", () => {
  const excerpt = 'if (process.platform !== "darwin" || process.arch !== "arm64") {\n  console.error("ChatGSD is available for Apple Silicon Macs.");';
  const gutter = tool("view", true, '20: if (process.platform !== "darwin" || process.arch !== "arm64") {\n21:   console.error("ChatGSD is available for Apple Silicon Macs.");');
  expect(readHolding([gutter], excerpt)).toBe(gutter);
  // Lines found in two different reads, or only in a failed one, aren't a citation of either.
  const first = tool("a", true, 'if (process.platform !== "darwin" || process.arch !== "arm64") {');
  const second = tool("b", true, 'console.error("ChatGSD is available for Apple Silicon Macs.");');
  expect(readHolding([first, second], excerpt)).toBeNull();
  expect(readHolding([{ ...gutter, ok: false }], excerpt)).toBeNull();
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
