import type { TranscriptItem } from "../../context/AgentContext";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

/**
 * The successful tool call whose recorded output holds every line of `excerpt`.
 * Lines are matched trimmed, so line-number gutters and indentation don't matter,
 * but they must all come from one read.
 */
export function readHolding(items: TranscriptItem[], excerpt: string): ToolItem | null {
  const wanted = excerpt
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!wanted.length) return null;
  for (const item of items) {
    if (item.type !== "tool" || !item.ok || !item.output) continue;
    const output = item.output;
    if (wanted.every((line) => output.includes(line))) return item;
  }
  return null;
}

export interface PeekLine {
  number: number | null;
  text: string;
  cited: boolean;
}

// A read tool's line-number gutter: "20: code", "20\tcode", "  20 | code", "20→code".
const GUTTER = /^\s*(\d+)\s*(?:[:|→\t])\s?/;

/**
 * The cited lines as the read returned them, with `context` lines either side.
 * Line numbers come from the read's own gutter when it has one, otherwise
 * from the cited line; without a backing read, only the excerpt is shown.
 */
export function peekLines(
  output: string | null,
  excerpt: string,
  line: number | null,
  context = 1,
): PeekLine[] {
  const cited = excerpt.replace(/^\n+|\n+$/g, "").split("\n");
  const fallback = cited.map((text, index) => ({
    number: line === null ? null : line + index,
    text,
    cited: true,
  }));
  if (!output) return fallback;
  const lines = output.split("\n");
  const start = lines.findIndex((_, i) =>
    cited.every((want, k) => {
      const got = lines[i + k];
      return got !== undefined && (want.trim() ? got.includes(want.trim()) : !got.replace(GUTTER, "").trim());
    }),
  );
  if (start < 0) return fallback;
  const from = Math.max(0, start - context);
  const to = Math.min(lines.length, start + cited.length + context);
  return lines.slice(from, to).map((raw, offset) => {
    const index = from + offset;
    const gutter = GUTTER.exec(raw);
    return {
      number: gutter ? Number(gutter[1]) : line === null ? null : line + index - start,
      text: gutter ? raw.slice(gutter[0].length) : raw,
      cited: index >= start && index < start + cited.length,
    };
  });
}
