// Removes teacher labels whose note now splits into different sentences, so label.mjs redoes them.
// `node stale.mjs <folder of .md> <labels folder>`
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { sentencesOf } from "../provider.mjs";
const [folder, out] = process.argv.slice(2);
let kept = 0, removed = 0, missing = 0, sentences = 0;
for (const name of readdirSync(folder).filter((n) => n.endsWith(".md"))) {
  const now = sentencesOf(readFileSync(`${folder}/${name}`, "utf8")).slice(0, 150);
  const path = `${out}/${name.replace(/\.md$/, ".json")}`;
  if (!existsSync(path)) { missing++; sentences += now.length; continue; }
  if (JSON.stringify(JSON.parse(readFileSync(path, "utf8")).sentences) === JSON.stringify(now)) { kept++; continue; }
  unlinkSync(path); removed++; sentences += now.length;
}
console.log(`kept ${kept}, removed ${removed}, never labelled ${missing}; ${sentences} sentences to label`);
