// Scores one run against what the note's author says each sentence is.
// `expect` is a list of { has, is } rows: `has` is a fragment that picks the
// sentence, `is` the label or role it should carry (a list means any of them,
// "-" means none). `need` on a row makes the whole run fail when it is missed.
import { keeps } from "./filter.mjs";
import { isListNote, noteFor, readerName } from "./provider.mjs";

function marksByLine(output) {
  return output.split("\n").map((line) => {
    const match = line.match(/^\[([^\]]+)\] (.*)$/);
    return match ? { mark: match[1], text: match[2] } : null;
  }).filter(Boolean);
}

// The app shows at most two main points and the gutter is only useful when
// most sentences carry nothing, so a run that marks freely loses points.
const MAX_MAIN = 2;
const MAX_MARKED_SHARE = 0.4;
const DRAWN_ROLES = new Set(["main", "cornerstone", "key_fact"]);

function restraint(lines) {
  const mains = lines.filter((line) => line.mark === "main").length;
  const share = lines.length ? lines.filter((line) => DRAWN_ROLES.has(line.mark)).length / lines.length : 0;
  const part = (pass, text) => ({ pass, score: pass ? 1 : 0, need: false, reason: `${pass ? "ok  " : "MISS"} ${text}` });
  return [
    part(mains >= 1 && mains <= MAX_MAIN, `one or two main points ← got ${mains}`),
    part(share <= MAX_MARKED_SHARE, `at most ${MAX_MARKED_SHARE * 100}% of sentences marked ← got ${Math.round(share * 100)}%`),
  ];
}

/**
 * What the app draws of a roles run on a note from a meeting: a drawn role the
 * filter turns down draws nothing. Other notes and tasks are drawn as marked.
 */
function drawn(lines, vars) {
  if (vars.task !== "roles" || !isListNote(noteFor(vars.doc))) return lines;
  const reader = readerName();
  return lines.map((line, place) =>
    DRAWN_ROLES.has(line.mark) && !keeps(line.text, place, lines.length, reader) ? { ...line, mark: "-" } : line,
  );
}

export default function grade(output, context) {
  const lines = drawn(marksByLine(String(output)), context.vars);
  const expected = context.vars.expect ?? [];
  const components = expected.map(({ has, is, need }) => {
    const wanted = Array.isArray(is) ? is : [is];
    const hits = lines.filter((line) => line.text.includes(has));
    const got = hits.map((line) => line.mark);
    const pass = hits.length > 0 && got.some((mark) => wanted.includes(mark));
    return {
      pass,
      score: pass ? 1 : 0,
      need: !!need,
      reason: `${pass ? "ok  " : "MISS"} ${wanted.join(" or ")} ← got ${got.join(", ") || "no such sentence"}: "${has}"`,
    };
  });
  if (context.vars.task === "roles") components.push(...restraint(lines));
  const right = components.filter((part) => part.pass).length;
  const score = components.length ? right / components.length : 1;
  const brokeNeed = components.some((part) => part.need && !part.pass);
  const threshold = context.vars.pass_at ?? 0.8;
  return {
    pass: !brokeNeed && score >= threshold,
    score,
    reason: `${right} of ${components.length} as expected\n${components.map((part) => part.reason).join("\n")}`,
  };
}
