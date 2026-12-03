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

// A part of a turn stays under this unless one segment alone is longer.
const TURN_CHARS = 480;

function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Turns from timed or untimed segments, each timed from the meeting's first word. */
export function turnsOf(segments: Entry[], recorder: string | null = null): Turn[] {
  const starts = segments.map(startOf);
  const first = starts.find((start): start is number => start !== null) ?? null;
  const turns: Turn[] = [];
  segments.forEach((segment, index) => {
    const speaker = speakerOf(segment, recorder);
    const text = textOf(segment);
    if (!speaker || !text) return;
    const last = turns[turns.length - 1];
    if (last?.speaker === speaker && last.text.length + text.length < TURN_CHARS) {
      last.text = `${last.text} ${text}`;
      return;
    }
    const start = starts[index];
    turns.push({
      speaker,
      at: start !== null && first !== null ? clock(start - first) : null,
      text,
      continued: last?.speaker === speaker,
    });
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
    return null;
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
