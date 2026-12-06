"""If each note gets only a few marks, are they ones the teacher stands behind, or ones the writer ticked?
  venv/bin/python <repo>/evals/reading-lens/distil/weight_marks.py <roles folder>[+<roles folder>...] <scores>... [--neighbours 0.2] [--ticks <review sheet> [--ids <untouched copy>]]   (from the data folder)
Scores are a .npy from weight_tune.py --score, one number per sentence in the folders' file order, or a .json from
weight_human.py score, which maps each note to its sentences' scores; `a.json+b.json` is the average of several, an
ensemble. --neighbours w ranks a sentence by (1 - w) of its own score and w of the mean of its two neighbours'.
Each note gets its three top-ranked sentences. Of those, the share that are
  in the vote    drawn by two of the first three runs (what the app draws today)
  some run       drawn by at least one run: a defensible pick
  core           drawn by four runs in five, or all three where a note has three: the sentences the teacher picks every time
  ticked         with --ticks, ticked by the writer on the review sheet. Only notes with a tick count, since a note
                 left blank cannot be told from one not yet read. Each box carries its note and sentence in a hidden
                 comment; an editor may drop those when it saves, so --ids takes a copy of the sheet kept from before
                 and the boxes are matched in order.
Also prints the note's opening lines, its longest sentences and a random ranking for scale, and with --ticks the
teacher's own ranking (the share of runs that drew a sentence), which is the bar a local model has to reach.
Every entry after the first is compared with the first, note by note. Intervals come from resampling notes. Totals only."""
import json, re, sys
from pathlib import Path
import numpy as np

DRAWN = {"main", "cornerstone", "key_fact"}
MARKS, CORE_SHARE, VOTE_RUNS, RESAMPLES, SEED = 3, 0.8, 3, 2000, 0
BOX, ID = re.compile(r"^\s*[-*+] \[(.)\]"), re.compile(r"<!-- (.+)#(\d+) -->")
arguments = sys.argv[1:]

def option(name):
    if name not in arguments: return None
    at = arguments.index(name); value = arguments[at + 1]; del arguments[at:at + 2]
    return value

def boxes(path):
    """A sheet's checkboxes in order: whether each is ticked, and the note and sentence its hidden id names."""
    return [(bool(box[1].strip()), ID.search(line)) for line in Path(path).read_text().splitlines() if (box := BOX.match(line))]

weight, sheet, ids = float(option("--neighbours") or 0), option("--ticks"), option("--ids")
notes = [json.loads(path.read_text()) for folder in arguments[0].split("+") for path in sorted(Path(folder).glob("*.json"))]
drawn = [np.array([[role in DRAWN for role in run] for run in note["roleRuns"]]) for note in notes]   # runs x sentences
sizes = [runs.shape[1] for runs in drawn]
keys = {"in the vote": [runs[:VOTE_RUNS].sum(0) >= 2 for runs in drawn], "some run": [runs.any(0) for runs in drawn], "core": [runs.mean(0) >= CORE_SHARE for runs in drawn]}
if sheet:
    filled, named = boxes(sheet), boxes(ids or sheet)
    if len(filled) != len(named): sys.exit(f"{sheet} has {len(filled)} boxes and the copy with the ids {len(named)}: a line was added or removed, so the ticks cannot be placed.")
    if not all(name for _, name in named): sys.exit(f"{sheet} has lost its ids. Pass the copy kept from before it was edited as --ids.")
    ticked = {(name[1], int(name[2])) for (tick, _), (_, name) in zip(filled, named) if tick}
    keys["ticked"] = [np.array([(note["file"], place) in ticked for place in range(size)]) for note, size in zip(notes, sizes)]
    if not any(key.any() for key in keys["ticked"]): sys.exit(f"{sheet} has no ticks on these notes yet.")
headline = "ticked" if sheet else "in the vote"

def read(entry):
    members = []
    for name in entry.split("+"):
        if name.endswith(".npy"): members.append(np.split(np.load(name), np.cumsum(sizes)[:-1]))
        else: by_note = json.loads(Path(name).read_text()); members.append([np.array(by_note[note["file"]]) for note in notes])
    ranked = []
    for parts, size in zip(zip(*members), sizes):
        own = np.mean(parts, axis=0); padded = np.pad(own, 1, mode="edge")
        assert len(own) == size, f"{entry}: {len(own)} scores for a note of {size} sentences"
        ranked.append((1 - weight) * own + weight * (padded[:-2] + padded[2:]) / 2)
    return ranked

def right(ranked, key, marks=MARKS):
    """Per note the key says something about, the share of its top marks that the key holds."""
    return np.array([truth[np.argsort(-scores, kind="stable")[:marks]].mean() for scores, truth in zip(ranked, keys[key]) if key != "ticked" or truth.any()])

def found(ranked, marks):
    return np.mean([truth[np.argsort(-scores, kind="stable")[:marks]].sum() / truth.sum() for scores, truth in zip(ranked, keys["core"]) if truth.any()])

def interval(values):
    return np.percentile(np.random.default_rng(SEED).choice(values, (RESAMPLES, len(values))).mean(1), [2.5, 97.5])

def spread(values, signed=False):
    low, high = interval(values); form = "+.0%" if signed else ".0%"
    return f"{values.mean():{form}} [{low:{form}}, {high:{form}}]"

def report(name, ranked):
    line = f"  {name:22} top {MARKS}: in the vote {spread(right(ranked, 'in the vote'))}, some run {spread(right(ranked, 'some run'))}, core {right(ranked, 'core').mean():.0%}"
    line += f" | top 1 some run {right(ranked, 'some run', 1).mean():.0%} | core found by top 3 {found(ranked, 3):.0%}, by top 5 {found(ranked, 5):.0%}"
    if sheet: line += f" | ticked {spread(right(ranked, 'ticked'))}"
    print(line)

print(f"{arguments[0]}: {len(notes)} notes, {sum(sizes)} sentences, core {sum(int(key.sum()) for key in keys['core'])}, neighbours weigh {weight:.0%}")
if sheet: print(f"  {sheet}: {sum(int(key.sum()) for key in keys['ticked'])} ticks in {sum(bool(key.any()) for key in keys['ticked'])} of these notes")
entries = [(entry.split("/")[-1], read(entry)) for entry in arguments[1:]]
for name, ranked in entries: report(name, ranked)
if sheet: report("teacher's runs", [runs.mean(0) for runs in drawn])
report("opening lines", [-np.arange(size, dtype=float) for size in sizes])
report("longest sentences", [np.array([len(sentence.split()) for sentence in note["sentences"]], dtype=float) for note in notes])
report("random", np.split(np.random.default_rng(SEED).random(sum(sizes)), np.cumsum(sizes)[:-1]))
for name, ranked in entries[1:]:
    print(f"  {name} against {entries[0][0]}, {headline}: {spread(right(ranked, headline) - right(entries[0][1], headline), signed=True)}")
