/** One person's stretch of talk: consecutive segments by the same speaker, joined. */
export interface Turn {
  speaker: string;
  /** Time into the meeting, "4:40" or "1:02:15", when the segments are timed. */
  at: string | null;
  text: string;
  /** The same speaker carrying on: a long stretch is split so each part reads, and quotes, on its own. */
  continued: boolean;
}

/** A meeting as a service returned it, reduced to what a reader follows. */
export interface Transcript {
  summary: string | null;
  people: string[];
  turns: Turn[];
}

type Entry = Record<string, unknown>;
const isEntry = (value: unknown): value is Entry => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * Who spoke a segment. A recorder that only knows the audio source marks the
 * microphone, which is whoever recorded, and system audio, which is everyone
 * on the call; the recorder's name stands in for the first when it's known.
 */
function speakerOf(segment: Entry, recorder: string | null) {
  const nested = isEntry(segment.speaker) ? segment.speaker : {};
  const named = str(segment.speaker_name) ?? str(segment.speaker) ?? str(nested.name) ?? str(segment.name);
  if (named) return named;
  const source = str(segment.speaker_source) ?? str(nested.source) ?? str(segment.source);
  if (source === "microphone") return recorder ?? "Microphone";
  if (source === "system") return "Call audio";
  return null;
}
const textOf = (segment: Entry) => str(segment.text) ?? str(segment.content) ?? str(segment.words);
const startOf = (segment: Entry): number | null => {
  for (const value of [segment.start_time, segment.start, segment.timestamp, segment.offset]) {
    if (typeof value === "number") return value < 1e11 ? value * 1000 : value;
    const time = typeof value === "string" ? Date.parse(value) : NaN;
    if (!Number.isNaN(time)) return time;
  }
  return null;
};
// A list is a transcript when nearly every entry says who spoke and what.
const SEGMENT_SHARE = 0.8;
const isSegments = (value: unknown): value is Entry[] =>
  Array.isArray(value) && value.length > 0 &&
  value.filter((entry) => isEntry(entry) && speakerOf(entry, "") !== null && textOf(entry)).length >= value.length * SEGMENT_SHARE;

// A part of a turn stays under this unless one sentence alone is longer.
const TURN_CHARS = 480;

/** A long segment as parts of whole sentences, each under TURN_CHARS where the sentences allow. */
function sentencesUpTo(text: string): string[] {
  if (text.length < TURN_CHARS) return [text];
  const parts: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const last = parts.length - 1;
    if (last >= 0 && parts[last].length + sentence.length < TURN_CHARS) parts[last] = `${parts[last]} ${sentence}`;
    else parts.push(sentence);
  }
  return parts;
}

function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Turns from timed or untimed segments, each timed from the meeting's first word. */
export function turnsOf(segments: Entry[], recorder: string | null = null, origin?: number): Turn[] {
  const starts = segments.map(startOf);
  const first = origin ?? starts.find((start): start is number => start !== null) ?? null;
  const turns: Turn[] = [];
  segments.forEach((segment, index) => {
    const speaker = speakerOf(segment, recorder);
    const text = textOf(segment);
    if (!speaker || !text) return;
    const start = starts[index];
    const next = starts.slice(index + 1).find((later): later is number => later !== null) ?? null;
    let offset = 0;
    for (const part of sentencesUpTo(text)) {
      // A part of a long segment is timed by how far into it its words come, when the next segment's time says how long it ran.
      const time = start === null ? null : next !== null && next > start ? start + ((next - start) * offset) / text.length : start;
      offset += part.length + 1;
      const last = turns[turns.length - 1];
      if (last?.speaker === speaker && last.text.length + part.length < TURN_CHARS) last.text = `${last.text} ${part}`;
      else turns.push({ speaker, at: time !== null && first !== null ? clock(time - first) : null, text: part, continued: last?.speaker === speaker });
    }
  });
  return turns;
}

function find(value: unknown, depth: number, test: (value: unknown) => boolean): unknown {
  if (test(value)) return value;
  if (depth <= 0) return undefined;
  const children = Array.isArray(value) ? [] : isEntry(value) ? Object.values(value) : [];
  for (const child of children) {
    const found = find(child, depth - 1, test);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The transcript in a service's answer about a meeting, or null when it holds
 * none. Any service that lists who said what, in segments, reads the same way.
 */
export function readTranscript(output: string): Transcript | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return readMarkdownTranscript(output);
  }
  const segments = find(parsed, 3, isSegments) as Entry[] | undefined;
  if (!segments) return null;
  const holder = (find(parsed, 3, (value) => isEntry(value) && Object.values(value).includes(segments)) as Entry | undefined) ?? {};
  const summary = str(holder.summary_markdown) ?? str(holder.summary) ?? str(holder.provider_summary) ?? str(holder.generated_summary) ?? str(holder.notes);
  const listed = Array.isArray(holder.participants) ? holder.participants : Array.isArray(holder.attendees) ? holder.attendees : [];
  const turns = turnsOf(segments, str(holder.owner_name) ?? str(holder.recorded_by));
  const people = [...new Set([
    ...listed.map((person) => (isEntry(person) ? str(person.name) : str(person))).filter((name): name is string => !!name),
    ...turns.map((turn) => turn.speaker),
  ])];
  return { summary, people, turns };
}

/** Where `query` turns up in the talk: the indexes of the turns that mention every word of it. */
export function mentions(turns: Turn[], query: string): number[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return turns.flatMap((turn, index) => {
    const text = turn.text.toLowerCase();
    return words.every((word) => text.includes(word)) ? [index] : [];
  });
}

const SUMMARY_CHARS = 4000;
// Turns either side of a searched or quoted one, so what was said reads in context.
const AROUND = 3;
const line = (turn: Turn) => `${turn.at ? `[${turn.at}] ` : ""}${turn.speaker}: ${turn.text}`;

/**
 * The meeting as plain text for the agent, at most `max` characters: whole when
 * it fits, otherwise the summary and the stretches around what the writer
 * searched for and quoted, with every quoted turn kept word for word.
 */
export function transcriptText(transcript: Transcript, focus: { query?: string; quoted?: string[] }, max: number): string {
  const summary = transcript.summary ? `Summary:\n${transcript.summary.slice(0, SUMMARY_CHARS)}\n\n` : "";
  const lines = transcript.turns.map(line);
  const whole = `${summary}Transcript:\n${lines.join("\n")}`;
  if (whole.length <= max) return whole;
  const quoted = focus.quoted ?? [];
  const wanted = [
    ...transcript.turns.flatMap((turn, index) => (quoted.some((text) => turn.text.includes(text)) ? [index] : [])),
    ...mentions(transcript.turns, focus.query ?? ""),
  ];
  const keep = new Set<number>();
  for (const index of wanted.length ? wanted : [0])
    for (let at = Math.max(0, index - AROUND); at <= Math.min(lines.length - 1, index + AROUND); at++) keep.add(at);
  // Quoted turns go first, so a cap never drops the words the writer picked.
  const order = [...new Set([...wanted.filter((index) => quoted.length && quoted.some((text) => transcript.turns[index].text.includes(text))), ...[...keep].sort((a, b) => a - b)])];
  const chosen = new Set<number>();
  let used = summary.length + 40;
  for (const index of order) {
    if (used + lines[index].length + 1 > max) continue;
    chosen.add(index);
    used += lines[index].length + 1;
  }
  const shown = [...chosen].sort((a, b) => a - b);
  const parts = shown.map((index, at) => (at && index !== shown[at - 1] + 1 ? `…\n${lines[index]}` : lines[index]));
  return `${summary}Transcript, only the parts around what was searched for and quoted (${shown.length} of ${lines.length} turns):\n${parts.join("\n")}`;
}

// A time into the meeting: "4:40", "00:39" or "1:02:15".
const TIME = String.raw`\d{1,2}(?::\d{2}){1,2}`;
// "**Them** · 00:39" or "Ana — 4:40" on a line of its own, the words on the lines after it.
const HEADER = new RegExp(String.raw`^(?:#{1,6}\s+)?\*{0,2}([^*\n:]{1,60}?)\*{0,2}\s*[·•—–|-]\s*\[?(${TIME})\]?\s*$`);
// "[00:39] Ana: words", "Ana (00:39): words", "**Ana:** words" and the like, all on one line.
const INLINE = new RegExp(String.raw`^(?:\[?(${TIME})\]?\s+)?\*{0,2}([A-Za-z][^*:\n\[\]()]{0,40}?)\*{0,2}(?:\s*[\[(](${TIME})[\])])?\s*\*{0,2}:\*{0,2}\s+(.+)$`);
const MIN_TURNS = 3;
const seconds = (time: string) => time.split(":").reduce((total, part) => total * 60 + Number(part), 0);

/** The text under the first heading matching `name`, up to the next heading as large. */
function section(lines: string[], name: RegExp): { from: number; to: number } | null {
  const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && name.test(line.replace(/^#+\s*/, "")));
  if (start < 0) return null;
  const level = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((line, index) => index > start && new RegExp(`^#{1,${level}}\\s`).test(line));
  return { from: start + 1, to: end < 0 ? lines.length : end };
}

/**
 * A meeting written as Markdown, as recorders such as Hex save one: a summary
 * section and a transcript of speaker turns, each turn either a "**Name** ·
 * 00:39" line with the words below it or a "Name (00:39): words" line. Null
 * when the text holds fewer than three turns, or untimed ones without a
 * Transcript heading, so ordinary notes with a "Note: …" line aren't taken
 * for meetings.
 */
export function readMarkdownTranscript(markdown: string): Transcript | null {
  const lines = markdown.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  const heading = section(lines, /^transcript\b/i);
  const body = heading ? lines.slice(heading.from, heading.to) : lines;
  const segments: Entry[] = [];
  let open: Entry | null = null;
  let timed = 0;
  for (const raw of body) {
    const line = raw.trim();
    const header = HEADER.exec(line);
    if (header) {
      open = { speaker_name: header[1].trim(), start_time: seconds(header[2]), text: "" };
      segments.push(open);
      timed++;
      continue;
    }
    const inline = INLINE.exec(line);
    if (inline && !/^https?$/i.test(inline[2])) {
      const time = inline[1] ?? inline[3];
      open = null;
      segments.push({ speaker_name: inline[2].trim(), start_time: time ? seconds(time) : null, text: inline[4].trim() });
      if (time) timed++;
      continue;
    }
    if (open && line) open.text = `${open.text} ${line}`.trim();
  }
  const spoken = segments.filter((segment) => segment.text);
  if (spoken.length < MIN_TURNS || (timed < MIN_TURNS && !heading)) return null;
  const summaryAt = section(lines, /^(summary|notes|overview)\b/i);
  const summary = summaryAt
    ? lines.slice(summaryAt.from, summaryAt.to).filter((line) => !/^_.*_$/.test(line.trim())).join("\n").trim() || null
    : null;
  const turns = turnsOf(spoken, null, 0);
  return { summary, people: [...new Set(turns.map((turn) => turn.speaker))], turns };
}
