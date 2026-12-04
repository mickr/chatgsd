import type { TranscriptItem } from "../../context/AgentContext";
import { CONTEXT_READ } from "./context";
import { readTranscript } from "./transcript";
import type { ExternalSource } from "./ui/externalSource";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;
export interface Citation {
  path: string;
  excerpt: string;
}

// A read tool's line-number gutter: "20: code", "20\tcode", "  20 | code", "20→code".
const GUTTER = /^\s*(\d+)\s*(?:[:|→\t])\s?/;
// A cited line this long is specific enough to identify a place in a file.
const SPECIFIC_LINE = 8;

const citedLines = (excerpt: string) => excerpt.replace(/^\n+|\n+$/g, "").split("\n");

/** A recorded line equals a cited one, with or without the read's line-number gutter. */
function sameLine(got: string, want: string) {
  const wanted = want.trim();
  return got.trim() === wanted || got.replace(GUTTER, "").trim() === wanted;
}

/** Where the cited lines start as consecutive whole lines of `lines`, or -1. */
function locate(lines: string[], cited: string[]) {
  return lines.findIndex((_, i) =>
    cited.every((want, k) => lines[i + k] !== undefined && sameLine(lines[i + k], want)),
  );
}

const normal = (path: string) => path.replace(/^\.\//, "").replace(/\/+$/, "");
/** Two paths name the same file when one is the other, or ends with it at a folder boundary. */
function samePath(a: string, b: string) {
  const [x, y] = [normal(a), normal(b)];
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** Every path a tool call names: string arguments, and a command's words resolved against its folder. */
function pathsIn(input: unknown): string[] {
  const strings: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(input);
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const cwd = [record.cwd, record.Cwd].find((v): v is string => typeof v === "string" && !!v);
  const words = strings.flatMap((s) => s.split(/\s+/)).map((word) => word.replace(/^["']|["']$/g, ""));
  return [...strings, ...words, ...(cwd ? words.map((word) => `${normal(cwd)}/${normal(word)}`) : [])];
}

/**
 * The successful tool call that read `citation.path` and returned its excerpt as
 * consecutive whole lines. A citation that names a different file than the read,
 * or quotes nothing specific, is never vouched for.
 */
export function readHolding(items: TranscriptItem[], citation: Citation): ToolItem | null {
  const cited = citedLines(citation.excerpt);
  if (!cited.some((line) => line.trim().length >= SPECIFIC_LINE)) return null;
  for (const item of items) {
    if (item.type !== "tool" || !item.ok || !item.output) continue;
    if (!pathsIn(item.input).some((path) => samePath(path, citation.path))) continue;
    if (locate(item.output.split("\n"), cited) >= 0) return item;
  }
  return null;
}

export interface PeekLine {
  number: number | null;
  text: string;
  cited: boolean;
}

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
  const cited = citedLines(excerpt);
  const fallback = cited.map((text, index) => ({
    number: line === null ? null : line + index,
    text,
    cited: true,
  }));
  if (!output) return fallback;
  const lines = output.split("\n");
  const start = locate(lines, cited);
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

// What a source can be checked against: a connected service's answer, a page
// fetched by research, or what the app itself read for the writer. A command's
// or a file's output can be whatever the agent made it, so it vouches for nothing.
export const SOURCE_READS = new Set(["mcp_call", CONTEXT_READ]);

function isSourceRead(name: string) {
  return (
    SOURCE_READS.has(name) ||
    name === "web_fetch" ||
    (name.startsWith("mcp_") && name !== "mcp_tools" && !name.startsWith("mcp_scratch_"))
  );
}

/** Text as a reader sees it: JSON/HTML escapes undone, quotes unified, and whitespace collapsed. */
export function plain(text: string) {
  return text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([nrt])/g, " ")
    .replace(/\\(["\\/])/g, "$1")
    .replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&(?:amp|#38|#x26);/gi, "&")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const TIMED_SPEAKER_LINE =
  /^(?:\[\d{1,2}:\d{2}(?::\d{2})?\]\s*|\d{1,2}:\d{2}(?::\d{2})?\s+)?([A-Za-z][A-Za-z0-9 ._-]{0,40}?)(?:\s*\(\d{1,2}:\d{2}(?::\d{2})?\))?:\s+(.+)$/;

/**
 * Consecutive transcript chunks by the same speaker joined into stretches, so a
 * quote spanning adjacent ASR segments matches without bridging across speakers.
 */
function speakerStretches(raw: string): string {
  const parsed = readTranscript(raw);
  if (parsed?.turns.length) {
    const stretches: string[] = [];
    for (const turn of parsed.turns) {
      if (turn.continued && stretches.length) stretches[stretches.length - 1] += ` ${plain(turn.text)}`;
      else stretches.push(plain(turn.text));
    }
    return stretches.join("\n|\n");
  }
  const stretches: Array<{ speaker: string; text: string }> = [];
  for (const line of raw.split("\n")) {
    const match = TIMED_SPEAKER_LINE.exec(line.trim());
    if (!match) continue;
    const [, speaker, words] = match;
    const cleaned = plain(words);
    if (!cleaned) continue;
    const last = stretches[stretches.length - 1];
    if (last && last.speaker.toLowerCase() === speaker.trim().toLowerCase()) last.text += ` ${cleaned}`;
    else stretches.push({ speaker: speaker.trim(), text: cleaned });
  }
  return stretches.map((s) => s.text).join("\n|\n");
}

function outputHolds(rawOutput: string, text: string): boolean {
  if (plain(rawOutput).includes(text)) return true;
  const stretches = speakerStretches(rawOutput);
  return !!stretches && stretches.includes(text);
}

/**
 * The successful read from a connected service, or by the app for the writer,
 * whose result holds every one of `texts`. A service's JSON and a transcript's
 * line breaks don't matter. A call whose own arguments hold the text is
 * passed over: a tool that echoes what it was sent, such as one that creates a
 * ticket, proves only what the agent wrote.
 */
export function outsideReadHolding(items: TranscriptItem[], texts: string[]): ToolItem | null {
  const wanted = texts.map(plain).filter(Boolean);
  if (!wanted.length) return null;
  for (const item of items) {
    if (item.type !== "tool" || !item.ok || !item.output || !isSourceRead(item.name)) continue;
    const sent = plain(JSON.stringify(item.input ?? null));
    if (wanted.every((text) => outputHolds(item.output!, text) && !sent.includes(text))) return item;
  }
  return null;
}

/**
 * The service or app read that vouches for an ExternalSource's identity (`title`,
 * and `url`/`key` when given). A lookup parameter like `key` or `url` may appear
 * in the read's arguments (`get_issue({ key })`, `web_fetch({ url })`) provided
 * the read returned the source's `title` without being sent it, and metadata may
 * also come from the writer's own Context Center attachment alongside `context_read`.
 */
export function sourceReadHolding(
  items: TranscriptItem[],
  source: Pick<ExternalSource, "title" | "key" | "url">,
): ToolItem | null {
  const title = plain(source.title);
  if (!title) return null;
  const key = source.key ? plain(source.key) : null;
  const url = source.url ? plain(source.url) : null;
  const reads = items.filter(
    (item): item is ToolItem => item.type === "tool" && !!item.ok && !!item.output && isSourceRead(item.name),
  );
  if (!reads.length) return null;
  // Briefs attached by the writer in Context Center are app-created, never model-authored.
  const attachedText = plain(
    items
      .flatMap((item) => (item.type === "user" && item.attached ? item.attached.map((a) => `${a.title} ${a.key ?? ""} ${a.brief}`) : []))
      .join(" "),
  );
  const contextRead = reads.find((item) => item.name === CONTEXT_READ) ?? null;
  const titleRead =
    outsideReadHolding(reads, [source.title]) ??
    (contextRead && attachedText.includes(title) ? contextRead : null);
  if (!titleRead) return null;
  if (key) {
    const keySeen = reads.some((item) => outputHolds(item.output!, key)) || (!!contextRead && attachedText.includes(key));
    if (!keySeen) return null;
  }
  if (url) {
    const urlFromRead =
      outsideReadHolding(reads, [source.url!]) !== null ||
      outputHolds(titleRead.output!, url) ||
      plain(JSON.stringify(titleRead.input ?? null)).includes(url) ||
      (!!contextRead && attachedText.includes(url));
    if (!urlFromRead) return null;
  }
  return titleRead;
}
