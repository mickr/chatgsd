"""Does a roles prompt draw the lines the writer wants drawn?
  venv/bin/python <repo>/evals/reading-lens/distil/roles_ticks.py <ticked sheet> <untouched copy with the ids> [--accepted <accept sheet, ticked> <its key>] [--needs 3] <roles folder>[+<roles folder>...] ...   (from the data folder)
Each folder argument is one prompt's runs over the same notes, as roles.mjs writes them; `a+b` joins folders of
different notes. The app draws a sentence when two of three runs give it a role other than supporting; --needs 3 scores
drawing only what all three give one. A prompt with more than three runs is scored over every three of them, which averages out which runs happened to be asked, and the
range over those threes says how far one asking moves the score.
The first sheet is the writer's own pick of a few lines a note. Against it, per prompt:
  drawn      lines drawn a note
  ticked     of the lines drawn, the share the writer ticked, and of the ticks, the share drawn, and their F1
The second sheet (roles_pool.py) asks the writer about lines prompts drew that were not ticked. With --accepted a line
is wanted when it was ticked or accepted, turned down when it was asked about and left, and unjudged otherwise:
  wanted     of the drawn lines the writer has judged, the share wanted, with an interval from resampling notes
  unjudged   the share of the drawn lines nobody has asked the writer about. A prompt written after the sheet draws
             some; when the share is large the sheet needs another round before the number means much.
Every prompt after the first is compared with the first, note by note. Totals only."""
import json, re, sys
from itertools import combinations
from pathlib import Path
import numpy as np

UNDRAWN = {None, "supporting"}
VOTE_RUNS, RESAMPLES, SEED = 3, 2000, 0
BOX, ID = re.compile(r"^\s*[-*+] \[(.)\]"), re.compile(r"<!-- (.+)#(\d+) -->")
arguments = sys.argv[1:]
VOTE_NEEDS = int(arguments.pop(arguments.index("--needs") + 1)) if "--needs" in arguments else 2
if "--needs" in arguments: arguments.remove("--needs")

def boxes(path):
    return [(bool(box[1].strip()), ID.search(line)) for line in Path(path).read_text().splitlines() if (box := BOX.match(line))]

filled, named = boxes(arguments[0]), boxes(arguments[1])
if len(filled) != len(named) or not all(name for _, name in named): sys.exit("The ticked sheet and the copy with the ids do not line up box for box.")
ticked = {(name[1], int(name[2])) for (tick, _), (_, name) in zip(filled, named) if tick}
verdicts = None
if arguments[2] == "--accepted":
    answers, key = boxes(arguments[3]), json.loads(Path(arguments[4]).read_text())["asked"]
    if len(answers) != len(key): sys.exit(f"{arguments[3]} has {len(answers)} boxes and its key {len(key)}: a line was added or removed.")
    verdicts = {(row["file"], row["sentence"]): accepted for row, (accepted, _) in zip(key, answers)} | {line: True for line in ticked}
    del arguments[2:5]

def read(entry):
    """Per note with a tick: its ticks, the writer's verdict on each line (nan where unjudged), and per three runs the lines the vote draws."""
    notes = []
    for path in sorted(path for folder in entry.split("+") for path in Path(folder).glob("*.json")):
        note = json.loads(path.read_text()); places = range(len(note["sentences"]))
        truth = np.array([(note["file"], place) in ticked for place in places])
        if not truth.any(): continue
        verdict = np.array([float((verdicts or {}).get((note["file"], place), np.nan)) for place in places])
        drawn = np.array([[role not in UNDRAWN for role in run] for run in note["roleRuns"]])
        votes = np.array([drawn[list(three)].sum(0) >= VOTE_NEEDS for three in combinations(range(len(drawn)), VOTE_RUNS)])
        notes.append((note["file"], truth, verdict, votes))
    return notes

def counts(notes):
    """Notes x threes x (drawn and ticked, drawn, ticked, drawn and wanted, drawn and judged)."""
    return np.array([[(int((vote & truth).sum()), int(vote.sum()), int(truth.sum()), int((verdict[vote] == 1).sum()), int((~np.isnan(verdict[vote])).sum()))
                      for vote in votes] for _, truth, verdict, votes in notes])

def scores(table):
    """Over the notes in the table, per three: precision, recall and F1 against the ticks, and the wanted share of the judged draws."""
    hit, drawn, truth, wanted, judged = table.sum(0).T
    precision, recall = hit / np.maximum(drawn, 1), hit / truth
    return precision, recall, 2 * precision * recall / np.maximum(precision + recall, 1e-9), wanted / np.maximum(judged, 1)

def resampled(tables, measure):
    """Per resampling of the notes, each table's mean of the measure over its threes."""
    picks = np.random.default_rng(SEED).integers(0, len(tables[0]), (RESAMPLES, len(tables[0])))
    return np.array([[scores(table[pick])[measure].mean() for table in tables] for pick in picks])

def interval(values, signed=False):
    low, high = np.percentile(values, [2.5, 97.5])
    return f"[{low:+.0%}, {high:+.0%}]" if signed else f"[{low:.0%}, {high:.0%}]"

entries = [(entry.split("/")[-1], read(entry)) for entry in arguments[2:]]
if len({tuple(file for file, *_ in notes) for _, notes in entries}) != 1: sys.exit("The prompts were not run over the same notes.")
tables = [counts(notes) for _, notes in entries]
headline = 3 if verdicts else 2
spread = resampled(tables, headline)
print(f"{len(entries[0][1])} notes, {int(tables[0][:, 0, 2].sum())} ticks" + (f", {sum(verdicts.values())} lines wanted and {len(verdicts) - sum(verdicts.values())} turned down in all" if verdicts else ""))
for place, ((name, _), table) in enumerate(zip(entries, tables)):
    precision, recall, f1, wanted = scores(table)
    line = f"  {name:24} drawn {table[:, :, 1].mean():.1f} a note | ticked {precision.mean():.0%} of drawn, {recall.mean():.0%} of ticks, F1 {f1.mean():.2f}"
    if verdicts: line += f" | wanted {wanted.mean():.0%} {interval(spread[:, place])}, one asking moves it {wanted.min():.0%} to {wanted.max():.0%}, unjudged {1 - table[:, :, 4].sum() / table[:, :, 1].sum():.0%} of drawn"
    else: line += f" {interval(spread[:, place])}, one asking moves it {f1.min():.2f} to {f1.max():.2f}"
    print(line)
for place, (name, _) in enumerate(entries[1:], 1):
    gap = scores(tables[place])[headline].mean() - scores(tables[0])[headline].mean()
    print(f"  {name} against {entries[0][0]}, {'wanted' if verdicts else 'F1'}: {gap:+.0%} {interval(spread[:, place] - spread[:, 0], signed=True)}" if verdicts
          else f"  {name} against {entries[0][0]}, F1: {gap:+.2f}")
