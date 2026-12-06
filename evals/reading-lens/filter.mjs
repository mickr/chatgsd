// The filter the app runs on a roles vote of a note from a meeting: a port of
// `keeps` in src-tauri/src/agent/lens_filter.rs, reading the same weights. The
// eight features are defined in distil/roles_filter.py and mirrored in Rust, so
// this third copy recomputes every parity line in the weights file the first
// time it is used and throws if any number differs, rather than drift quietly.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEIGHTS_FILE = join(dirname(fileURLToPath(import.meta.url)), "../../src-tauri/src/agent/lens_filter.json");
// The weights file's order: the contract with the script's FEATURES.
export const FEATURES = ["place", "words", "names_reader", "others_task", "ends_on_name", "label", "figure", "question"];
const TOLERANCE = 1e-9;

// The script runs Python's `re` and `str.split`. JavaScript's `\w`, `\b` and `\d`
// are ASCII only, and its `\s` takes U+FEFF but not U+0085 or the separators
// U+001C to U+001F, so every class is spelled out as lens_filter.rs spells it.
const WORD = /^[\p{L}\p{N}_]$/u;
const SPACES = /[\p{White_Space}\x1C-\x1F]+/u;
const TRAILING_SPACES = /[\p{White_Space}\x1C-\x1F]+$/u;
const OTHERS_TASK = /(?:^|[^\p{L}\p{N}_])[A-Z][a-z]+ (?:to|will|is going to|owns)(?:[^\p{L}\p{N}_]|$)/u;
const ENDS_ON_NAME = /\([^)]*[A-Z][a-z]+[^)]*\)[\p{White_Space}\x1C-\x1F]*$/u;
const LABEL = /^[A-Z][\p{L}\p{N}_ ]{2,25}:/u;
const FIGURE = /\p{Nd}/u;

const isWord = (character) => character !== undefined && WORD.test(character);
const words = (text) => text.split(SPACES).filter(Boolean);
const firstName = (reader) => words(reader)[0] ?? "";

/** Whether `name` occurs in `sentence` as `\b<name>\b` does in Python, trying every start. */
function names(sentence, name) {
  const characters = [...name];
  if (!characters.length) return false;
  const startsWord = isWord(characters[0]);
  const endsWord = isWord(characters.at(-1));
  let start = 0;
  let previous;
  for (const character of sentence) {
    if (sentence.startsWith(name, start)) {
      const next = sentence.codePointAt(start + name.length);
      const after = next === undefined ? undefined : String.fromCodePoint(next);
      if (isWord(previous) !== startsWord && endsWord !== isWord(after)) return true;
    }
    previous = character;
    start += character.length;
  }
  return false;
}

/** The eight features of one line, in FEATURES order. `reader` is the writer's name as their profile has it. */
export function features(sentence, place, size, reader) {
  const name = firstName(reader);
  const namesReader = name !== "" && names(sentence, name);
  const flag = (value) => (value ? 1 : 0);
  return [
    place / Math.max(size - 1, 1),
    Math.log(Math.max(words(sentence).length, 1)),
    flag(namesReader),
    flag(OTHERS_TASK.test(sentence) && !namesReader),
    flag(ENDS_ON_NAME.test(sentence)),
    flag(LABEL.test(sentence)),
    flag(FIGURE.test(sentence)),
    flag(sentence.replace(TRAILING_SPACES, "").endsWith("?")),
  ];
}

function probability(weights, values) {
  const score = weights.features.reduce(
    (total, feature, index) => total + (feature.weight * (values[index] - feature.mean)) / feature.scale,
    weights.intercept,
  );
  return 1 / (1 + Math.exp(-score));
}

const differs = (got, want) => !(Math.abs(got - want) <= TOLERANCE);

/**
 * The filter for `weights`, a parsed weights file, once every parity line in
 * it gets the script's features and probability here. Throws on the first that doesn't.
 */
export function filterFor(weights) {
  const names = weights.features.map((feature) => feature.name);
  if (names.join() !== FEATURES.join()) {
    throw new Error(`The weights list the features as ${names.join(", ")}, not filter.mjs's ${FEATURES.join(", ")}.`);
  }
  for (const line of weights.parity) {
    const seen = features(line.sentence, line.place, line.size, line.reader);
    seen.forEach((got, index) => {
      if (!differs(got, line.features[index])) return;
      throw new Error(`filter.mjs drifted from roles_filter.py: ${FEATURES[index]} of ${JSON.stringify(line.sentence)} is ${got}, the script has ${line.features[index]}.`);
    });
    const got = probability(weights, seen);
    if (differs(got, line.probability)) {
      throw new Error(`filter.mjs drifted from roles_filter.py: the probability of ${JSON.stringify(line.sentence)} is ${got}, the script has ${line.probability}.`);
    }
  }
  return (sentence, place, size, reader) => probability(weights, features(sentence, place, size, reader)) >= weights.keep_at;
}

let shipped = null;

/**
 * Whether the filter keeps a line the vote drew: the line at `place` of a
 * note's `size` sentences, for the writer named `reader` (empty when unnamed).
 */
export function keeps(sentence, place, size, reader) {
  shipped ??= filterFor(JSON.parse(readFileSync(WEIGHTS_FILE, "utf8")));
  return shipped(sentence, place, size, reader);
}
