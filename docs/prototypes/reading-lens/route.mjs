#!/usr/bin/env node
// Can Jev pick the vocabulary for a document? One choice question on each document's opening.
//   node route.mjs <key file> <expected>=<file> ...
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

const OPENING_CHARS = 2000;
const RUNS = 3;
const KINDS = {
  research: "A report that mainly relays what outside sources say: studies, articles, product pages, filings or reviews, usually with citations or named sources.",
  general: "Anything else: an analysis of one's own code, data or product, a meeting or incident summary, a plan, a specification, documentation or notes.",
};
const [keyFile, ...targets] = process.argv.slice(2);
const key = (await readFile(keyFile, "utf8")).trim();
let right = 0, steady = 0;
for (const target of targets) {
  const [expected, file] = [target.slice(0, target.indexOf("=")), target.slice(target.indexOf("=") + 1)];
  const state = (await readFile(file, "utf8")).slice(0, OPENING_CHARS);
  const picks = [];
  for (let run = 0; run < RUNS; run++) {
    const response = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ state, model: "jev-1.14.0", questions: { kind: { type: "choice", instructions: "What kind of document this is the opening of.", criteria: KINDS } } }),
    });
    if (!response.ok) throw new Error(`Jev answered ${response.status}`);
    const { kind } = (await response.json()).answers;
    picks.push(`${kind.choice} ${kind.confidence.toFixed(2)}`);
  }
  const same = picks.every((pick) => pick.split(" ")[0] === picks[0].split(" ")[0]);
  const correct = same && picks[0].startsWith(expected);
  if (correct) right++;
  if (same) steady++;
  console.log(`${correct ? "ok  " : "MISS"} expected ${expected.padEnd(8)} got ${picks.join(" | ").padEnd(44)} ${basename(file)}`);
}
console.log(`\n${right} of ${targets.length} right, ${steady} the same on all ${RUNS} runs`);
