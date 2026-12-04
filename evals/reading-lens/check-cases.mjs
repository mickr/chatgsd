// Checks every `has` fragment in promptfooconfig.yaml picks exactly one sentence. No model calls.
import { readFileSync } from "node:fs";
import { sentencesOf } from "./provider.mjs";
const config = readFileSync(new URL("promptfooconfig.yaml", import.meta.url), "utf8");
let doc = null, bad = 0, rows = 0;
for (const line of config.split("\n")) {
  const named = line.match(/^\s+doc: (\S+)/);
  if (named) doc = sentencesOf(readFileSync(new URL(`../../docs/prototypes/reading-lens/corpus/${named[1]}`, import.meta.url), "utf8"));
  const row = line.match(/has: "([^"]+)"/);
  if (!row) continue;
  rows++;
  const hits = doc.filter((sentence) => sentence.includes(row[1])).length;
  if (hits !== 1) { bad++; console.log(`${hits} sentences hold: ${row[1]}`); }
}
console.log(`${rows} rows checked, ${bad} wrong`);
process.exit(bad ? 1 : 0);
