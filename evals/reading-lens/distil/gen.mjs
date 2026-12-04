// Writes varied synthetic notes for distillation: unlabelled text the three-run vote will label.
// `node gen.mjs <count> [start]`, run from the data folder -> synth/NNNN.md. A rerun skips notes already written.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSION = join(homedir(), "Library/Application Support/ai.chatgsd.desktop/agent/engineroom/state.json");
const stored = JSON.parse(readFileSync(SESSION, "utf8"));
const server = (stored.server_url ?? "https://engineroom.sh").replace(/\/$/, "");
const MODELS = [undefined, "glm-5p3-fast", "kimi-k3-fast"];

const KINDS = [
  "an AI notetaker's summary of a client call: short headings, nested bullets, then action items with the owner's name in brackets after each task",
  "an AI notetaker's summary of an internal team meeting: headings such as overview, decisions, next steps; terse bullet fragments",
  "hand-typed meeting minutes: who said what in clipped fragments, decisions, 'Name to do thing' action lines",
  "a weekly status update for a project: progress, numbers, blockers, what is planned",
  "notes from a one-to-one between a manager and a report",
  "a project kickoff note: scope, constraints, open questions, who owns what",
  "a decision record: the options, the evidence for each, what was chosen and why",
  "an incident review: timeline, cause, what will change",
  "a sales discovery call summary: the prospect's situation, budget, objections, follow-ups",
  "a retrospective: what went well, what did not, what to try next",
  "a product planning note: priorities, trade-offs, bets and their risks",
  "a research reading note: what several sources found, and what the writer concludes",
  "a short strategy memo in full paragraphs arguing for one course of action",
  "a design review note: feedback on a proposal, concerns, requested changes",
  "a hiring debrief: evidence from interviews, concerns, a recommendation",
  "a personal planning note: errands, deadlines, things to decide, reminders",
  "a founder's rough thinking-out-loud note: half-formed judgements, guesses, questions to self",
  "a consultant's engagement notes: findings so far, recommendations, client commitments",
  "lecture or course notes: definitions, facts, the lecturer's opinions",
  "a vendor comparison: prices, limits, impressions, a leaning",
];
const FIELDS = [
  "a furniture retailer's online shop", "a small accounting practice", "a mobile banking app", "a regional logistics company", "a dental clinic group",
  "a university admissions office", "a restaurant opening a second site", "a construction firm tendering for a school build", "a charity's fundraising team", "a law firm's document automation project",
  "a games studio shipping an update", "a hardware start-up building a sensor", "a marketing agency onboarding a client", "a city council's parking permit system", "a property management company",
  "a podcast production team", "a house renovation", "a family moving abroad", "a wedding being planned", "a marathon training plan",
  "a data platform migration", "an AI consultancy scoping an automation engagement", "a customer support team changing tools", "a subscription software company's pricing change", "a hospital's rota system",
  "a farm cooperative", "a bike shop's e-commerce relaunch", "a publisher's editorial calendar", "a solar installer's sales pipeline", "a school timetable overhaul",
];
const SHAPES = [
  "Nearly every line is a short fragment, not a full sentence.",
  "Mix bullet fragments with a few full sentences.",
  "Mostly full sentences in short paragraphs, with one list.",
  "Bullets nested two levels deep under three or four headings.",
];

async function complete(prompt, model) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(`${server}/api/v1/chatgsd/agent/complete`, {
      method: "POST",
      headers: { authorization: `Bearer ${stored.session.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ system: 'You write realistic working notes. Answer only with JSON: {"note": "<the whole note, in Markdown>"}', messages: [{ role: "user", content: prompt }], stream: false, ...(model ? { model } : {}) }),
    });
    if (response.ok) {
      // The gateway answers in JSON mode, so the note comes back as one string field.
      const note = JSON.parse(((await response.json()).content ?? "").match(/\{[\s\S]*\}/)?.[0] ?? "{}").note;
      if (typeof note === "string" && note.split("\n").length >= 12) return note;
      continue;
    }
    if (response.status !== 429) throw new Error(`Gateway answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    await new Promise((done) => setTimeout(done, (Number(response.headers.get("retry-after")) || 5) * 1000));
  }
  throw new Error("No usable note after five tries.");
}

const [count, start = 0] = process.argv.slice(2).map(Number);
mkdirSync("synth", { recursive: true });
const jobs = [];
for (let n = start; n < start + count; n++) jobs.push(n);
async function worker() {
  for (let n = jobs.shift(); n !== undefined; n = jobs.shift()) {
    const path = `synth/${String(n).padStart(4, "0")}.md`;
    if (existsSync(path)) continue;
    const kind = KINDS[n % KINDS.length], field = FIELDS[(n * 7 + Math.floor(n / KINDS.length)) % FIELDS.length], shape = SHAPES[(n * 3 + Math.floor(n / 4)) % SHAPES.length];
    const prompt = `Write ${kind}, about ${field}. ${shape} 30 to 45 lines. Invent specific names, dates, figures and details so it reads like a real document someone kept, not a template. Let it hold what real notes hold: plain facts, things people said, judgements, things taken for granted, uncertain guesses, decisions, tasks with and without a named owner, open questions, and now and then a line that says nothing much. Do not label or explain any of it.`;
    try { writeFileSync(path, await complete(prompt, MODELS[n % MODELS.length])); process.stderr.write("."); }
    catch (error) { process.stderr.write(`\n${n}: ${error.message}\n`); }
  }
}
await Promise.all([worker(), worker()]);
