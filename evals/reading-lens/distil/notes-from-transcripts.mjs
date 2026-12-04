// Writes meeting notes from transcripts, in the layout of real notes, as training text.
// `node notes-from-transcripts.mjs <transcripts folder> <style examples folder> <out folder>`
// A transcript is a Markdown file whose turns follow a "## Transcript" heading. Long ones are cut
// into parts; each part gets two notes, each shown a different real note as its style example.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [transcripts, examples, out] = process.argv.slice(2);
if (!out) throw new Error("Usage: node notes-from-transcripts.mjs <transcripts> <style examples> <out>");
mkdirSync(out, { recursive: true });
const SESSION = join(homedir(), "Library/Application Support/ai.chatgsd.desktop/agent/engineroom/state.json");
const stored = JSON.parse(readFileSync(SESSION, "utf8"));
const server = (stored.server_url ?? "https://engineroom.sh").replace(/\/$/, "");
const MODELS = [undefined, "glm-5p3-fast", "kimi-k3-fast"];
const PART_CHARS = 24000, MIN_PART_CHARS = 3000, NOTES_PER_PART = 2, MIN_NOTE_LINES = 12, EXAMPLE_CHARS = 3500;
const SYSTEM = 'You are a meeting notetaker. Answer only with JSON: {"note": "<the whole note, in Markdown>"}';

const styles = readdirSync(examples).filter((name) => name.endsWith(".md")).sort().map((name) => readFileSync(join(examples, name), "utf8").slice(0, EXAMPLE_CHARS));

/** Cuts a transcript at turn boundaries into parts of about PART_CHARS. */
function partsOf(transcript) {
  const parts = [];
  let open = "";
  for (const turn of transcript.split(/\n(?=\*\*|\[)/)) {
    if (open.length + turn.length > PART_CHARS && open.length >= MIN_PART_CHARS) { parts.push(open); open = ""; }
    open += `${turn}\n`;
  }
  if (open.length >= MIN_PART_CHARS) parts.push(open);
  else if (parts.length) parts[parts.length - 1] += open;
  return parts;
}

async function complete(prompt, model) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(`${server}/api/v1/chatgsd/agent/complete`, {
      method: "POST",
      headers: { authorization: `Bearer ${stored.session.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ system: SYSTEM, messages: [{ role: "user", content: prompt }], stream: false, ...(model ? { model } : {}) }),
    });
    if (response.ok) {
      let note;
      try { note = JSON.parse(((await response.json()).content ?? "").match(/\{[\s\S]*\}/)?.[0] ?? "{}").note; } catch { note = undefined; }
      if (typeof note === "string" && note.split("\n").length >= MIN_NOTE_LINES) return note;
      continue;
    }
    if (response.status !== 429) throw new Error(`Gateway answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    await new Promise((done) => setTimeout(done, (Number(response.headers.get("retry-after")) || 5) * 1000));
  }
  throw new Error("No usable note after five tries.");
}

const jobs = [];
readdirSync(transcripts).filter((name) => name.endsWith(".md")).sort().forEach((name, fileIndex) => {
  const transcript = readFileSync(join(transcripts, name), "utf8").split(/^## Transcript\s*$/m)[1] ?? "";
  partsOf(transcript).forEach((part, partIndex) => {
    for (let copy = 0; copy < NOTES_PER_PART; copy++) {
      const n = jobs.length;
      jobs.push({ path: join(out, `t${String(fileIndex).padStart(2, "0")}-p${partIndex}-${copy}.md`), part, style: styles[(n * 7 + 3) % styles.length], model: MODELS[n % MODELS.length] });
    }
  });
});
process.stderr.write(`${jobs.length} notes to write\n`);

async function worker() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    if (existsSync(job.path)) continue;
    const prompt = `Here is a real note from another meeting. Copy its layout and manner only: the headings, the nesting, how terse the bullets are, how action items are written. None of its content.\n\n<example>\n${job.style}\n</example>\n\nNow write the notes for this meeting from its transcript, in that layout and manner. Keep to what was said: the facts, the views people gave, what was decided, what is still open, and who will do what.\n\n<transcript>\n${job.part}\n</transcript>`;
    try { writeFileSync(job.path, await complete(prompt, job.model)); process.stderr.write("."); }
    catch (error) { process.stderr.write(`\n${job.path}: ${error.message}\n`); }
  }
}
await Promise.all([worker(), worker()]);
