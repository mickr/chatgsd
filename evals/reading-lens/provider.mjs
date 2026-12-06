// Promptfoo provider for the reading lens. It runs one note through the same
// prompt, sentence splitter and request shape as the app, on one model, once.
// Promptfoo's --repeat gives the three runs the app votes over.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sentencesIn } from "../../src/lib/agent/lens/blocks.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../..");
// LENS_PROMPTS_DIR points at another copy of the prompts, to compare two versions.
const PROMPTS = process.env.LENS_PROMPTS_DIR ?? join(REPO, "src-tauri/src/agent/lens_prompts");
const CORPUS = join(REPO, "docs/prototypes/reading-lens/corpus");
const SESSION = join(homedir(), "Library/Application Support/ai.chatgsd.desktop/agent/engineroom/state.json");
const BATCH_SENTENCES = 12;
const CONTEXT_SENTENCES = 4;
const MAX_SENTENCE_CHARS = 600;
const MAX_WAIT_SECONDS = 120;
const PROMPT_FILES = { general: "labels.txt", research: "research.txt", roles: "roles.txt", notes: "roles_notes.txt" };
const LABELS = {
  general: ["claim", "support", "assumption", "hedge", "commitment", "recommendation", "question", "padding"],
  research: ["reported", "concluded", "assumption", "hedge", "commitment", "recommendation", "question", "padding"],
};
const ROLES = ["main", "cornerstone", "key_fact", "supporting"];
const LIST_LINE = /^\s*([-*+]|\d+[.)])\s+/;
const NOTES_LIST_SHARE = 0.5;

function session() {
  const stored = JSON.parse(readFileSync(SESSION, "utf8"));
  if (!stored.session?.token) throw new Error("Sign in to Engine Room in ChatGSD first.");
  return { token: stored.session.token, server: (stored.server_url ?? "https://engineroom.sh").replace(/\/$/, "") };
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;

/**
 * Prose blocks of a Markdown note, as the editor holds them: each paragraph and
 * each list item is its own block, with no headings, code fences, tables or
 * emphasis marks.
 */
function blocksOf(markdown) {
  const blocks = [];
  for (const paragraph of markdown.split(/\n\s*\n/)) {
    // A heading line is dropped below, line by line: a list often follows one with no blank line between.
    if (/^\s*(```|\||<)/.test(paragraph)) continue;
    let open = null;
    for (const line of paragraph.split("\n")) {
      if (/^\s*#/.test(line)) { open = null; continue; }
      if (LIST_ITEM.test(line) || open === null) blocks.push((open = [line.replace(LIST_ITEM, "")]));
      else open.push(line);
    }
  }
  return blocks.map((lines) => lines.join(" ").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
}

export function sentencesOf(markdown) {
  return blocksOf(markdown).flatMap((block) => sentencesIn(block).map((sentence) => sentence.text));
}

const prepared = (sentence) => sentence.replace(/\s*\[\d+\]/g, "").trim().slice(0, MAX_SENTENCE_CHARS);
const numbered = (sentences) => sentences.map((s, i) => `${i + 1}. ${prepared(s)}`).join("\n");

// LENS_LOCAL_URL sends requests to an OpenAI-compatible server on this Mac
// (for example http://127.0.0.1:8001) with LENS_LOCAL_MODEL as the model.
const LOCAL_URL = process.env.LENS_LOCAL_URL;

async function completeLocally(system, user) {
  const response = await fetch(`${LOCAL_URL.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.LENS_LOCAL_MODEL,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      temperature: Number(process.env.LENS_LOCAL_TEMPERATURE ?? 0),
      max_tokens: 700,
      stream: false,
    }),
  });
  if (!response.ok) throw new Error(`Local server answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()).choices?.[0]?.message?.content ?? "";
}

async function complete(system, user, model) {
  if (LOCAL_URL) return completeLocally(system, user);
  const { token, server } = session();
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(`${server}/api/v1/chatgsd/agent/complete`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ system, messages: [{ role: "user", content: user }], stream: false, ...(model ? { model } : {}) }),
    });
    if (response.ok) return (await response.json()).content ?? "";
    const wait = Number(response.headers.get("retry-after")) || 2;
    const detail = (await response.text()).slice(0, 200);
    if (response.status !== 429 || wait > MAX_WAIT_SECONDS) throw new Error(`Gateway answered ${response.status}: ${detail}`);
    await new Promise((done) => setTimeout(done, wait * 1000));
  }
  throw new Error("Gateway kept answering 429.");
}

function rows(reply, key, allowed) {
  const object = reply.match(/\{[\s\S]*\}/);
  if (!object) return null;
  try {
    const parsed = JSON.parse(object[0])[key];
    if (!Array.isArray(parsed)) return null;
    const indexed = parsed.filter((row) => Number.isInteger(row?.n) && row.n >= 0);
    if (parsed.length && !indexed.length) return null;
    return indexed.filter((row) => allowed.includes(row[key === "roles" ? "role" : "label"]));
  } catch {
    return null;
  }
}

export async function labels(sentences, system, model, vocabulary = "general") {
  const allowed = LABELS[vocabulary];
  if (!allowed) throw new Error(`Unknown reading lens vocabulary: ${vocabulary}`);
  const found = new Array(sentences.length).fill(null);
  for (let start = 0; start < sentences.length; start += BATCH_SENTENCES) {
    const batch = sentences.slice(start, start + BATCH_SENTENCES);
    const context = sentences.slice(Math.max(0, start - CONTEXT_SENTENCES), start).map(prepared).join(" ");
    const user = `${context ? `Text just before, for context only:\n${context}\n\n` : ""}Label these sentences:\n${numbered(batch)}`;
    const parsed = rows(await complete(system, user, model), "labels", allowed);
    if (!parsed) throw new Error("The model's answer held no labels object.");
    for (const row of parsed) if (row.n >= 1 && row.n <= batch.length) found[start + row.n - 1] ??= row.label;
  }
  return found;
}

export async function roles(sentences, system, model) {
  const parsed = rows(await complete(system, `Document:\n${numbered(sentences)}`, model), "roles", ROLES);
  if (!parsed) throw new Error("The model's answer held no roles object.");
  const found = new Array(sentences.length).fill(null);
  for (const row of parsed) if (row.n >= 1 && row.n <= sentences.length) found[row.n - 1] ??= row.role;
  return found;
}

// Minutes of a document: short items, each citing the numbers of the lines that say it.
export async function minutes(sentences, system, model) {
  const object = (await complete(system, `Transcript:\n${numbered(sentences)}`, model)).match(/\{[\s\S]*\}/);
  const items = object ? JSON.parse(object[0]).items : null;
  if (!Array.isArray(items)) throw new Error("The model's answer held no items.");
  return items.map((item) => ({ kind: String(item.kind), text: String(item.text ?? ""), lines: (item.lines ?? []).filter((n) => Number.isInteger(n) && n >= 1 && n <= sentences.length) }));
}

export const promptFor = (name) => readFileSync(join(PROMPTS, PROMPT_FILES[name]), "utf8").trim();

/** The corpus note `doc` names. */
export const noteFor = (doc) => readFileSync(join(CORPUS, doc), "utf8");

/** The writer's name, which the app takes from their profile: LENS_READER, empty when unset. */
export const readerName = () => process.env.LENS_READER ?? "";

/** Whether a note is mostly list lines, which the app asks about as notes from a meeting and then filters. */
export function isListNote(markdown) {
  const lines = markdown.split(/\r?\n/).filter((line) => line.trim() && !/^\s*(#|---)/.test(line));
  return lines.filter((line) => LIST_LINE.test(line)).length >= lines.length * NOTES_LIST_SHARE;
}

// The roles prompt the app would ask a note with: its own for a note that is mostly list lines, told who the
// reader is, and the general one otherwise.
export function rolesPromptFor(markdown) {
  if (!isListNote(markdown)) return promptFor("roles");
  const name = readerName();
  const reader = name ? `The reader is ${name}, who wrote the document. A sentence that names them means the reader.` : "The reader wrote the document.";
  return promptFor("notes").replace("{reader}", reader);
}

export default class ReadingLensProvider {
  constructor(options) {
    this.providerId = options.id ?? "reading-lens";
    this.config = options.config ?? {};
  }

  id() {
    return this.providerId;
  }

  async callApi(_prompt, context) {
    const { task, doc, vocabulary = "general" } = context.vars;
    try {
      const markdown = noteFor(doc);
      const sentences = sentencesOf(markdown);
      const system = task === "roles" ? rolesPromptFor(markdown) : promptFor(vocabulary);
      const marks = task === "roles"
        ? await roles(sentences, system, this.config.model)
        : await labels(sentences, system, this.config.model, vocabulary);
      // One line per sentence, so the eval viewer reads like the note's gutter.
      return { output: sentences.map((s, i) => `[${marks[i] ?? "-"}] ${s}`).join("\n") };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
