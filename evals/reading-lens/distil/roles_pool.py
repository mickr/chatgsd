"""A second sheet for the writer: the lines several roles prompts draw that the writer has not ticked, to accept or leave.
  venv/bin/python <repo>/evals/reading-lens/distil/roles_pool.py <ticked sheet> <untouched copy with the ids> <out sheet> <out key> <prompt>=<roles folder>[+<roles folder>...] ...   (from the data folder)
Ticking a few lines a note from scratch says which lines the writer wants most, and nothing about the rest. Pooling
asks about the rest: every line any of the prompts draws (two of its first three runs), with a few lines none of them
draws as a control, in the note's own order and with no sign of where each came from. The sheet has no hidden ids,
since an editor may drop them; the key maps each box, in order, to its note, sentence and the prompts that drew it.
Prints counts only, so a held-out note's lines are never shown here.
  venv/bin/python <repo>/evals/reading-lens/distil/roles_pool.py score <the sheet, ticked> <key> [<roles folder of the notes to count>]
Per prompt, of the lines it draws, the share the writer ticked the first time or accepted on this sheet, with an
interval from resampling notes, and the share of the control lines accepted, which is what marking at random would score."""
import json, re, sys
from pathlib import Path
import numpy as np

UNDRAWN = {None, "supporting"}
VOTE_RUNS, VOTE_NEEDS, CONTROLS, SEED = 3, 2, 2, 0
BOX, ID = re.compile(r"^\s*[-*+] \[(.)\]"), re.compile(r"<!-- (.+)#(\d+) -->")
HEADING = re.compile(r"^## (.+)$")

def score(accepted, key_path, folder=None):
    key = json.loads(Path(key_path).read_text())
    keep = {json.loads(path.read_text())["file"] for path in Path(folder).glob("*.json")} if folder else None
    boxes = [bool(box[1].strip()) for line in Path(accepted).read_text().splitlines() if (box := BOX.match(line))]
    if len(boxes) != len(key["asked"]): sys.exit(f"{accepted} has {len(boxes)} boxes and the key {len(key['asked'])}: a line was added or removed.")
    rows = [(row, True) for row in key["ticked"]] + list(zip(key["asked"], boxes))
    rows = [(row, good) for row, good in rows if keep is None or row["file"] in keep]
    files = sorted({row["file"] for row, _ in rows})
    picks = np.random.default_rng(SEED).integers(0, len(files), (RESAMPLES, len(files)))
    def share(wanted):
        table = np.array([[sum(good for row, good in rows if row["file"] == file and wanted(row)), sum(1 for row, _ in rows if row["file"] == file and wanted(row))] for file in files])
        low, high = np.percentile([(lambda total: total[0] / max(total[1], 1))(table[pick].sum(0)) for pick in picks], [2.5, 97.5])
        return f"{table[:, 0].sum() / max(table[:, 1].sum(), 1):.0%} [{low:.0%}, {high:.0%}] of {table[:, 1].sum()}"
    print(f"{len(files)} notes, {sum(boxes)} of the sheet's {len(boxes)} lines accepted in all")
    for name in sorted({name for row, _ in rows for name in row["drawn_by"]}): print(f"  {name:12} lines drawn that the writer wants: {share(lambda row: name in row['drawn_by'])}")
    print(f"  {'controls':12} lines no prompt drew, accepted: {share(lambda row: not row['drawn_by'])}")

RESAMPLES = 2000
if sys.argv[1] == "score": sys.exit(score(*sys.argv[2:]))
sheet, ids, out, key_path, *prompts = sys.argv[1:]
ticked, order, heading = set(), {}, None
for filled, named in zip(Path(sheet).read_text().splitlines(), Path(ids).read_text().splitlines()):
    heading = (HEADING.match(named) or [None, heading])[1]
    if not (name := ID.search(named)): continue
    order.setdefault(name[1], heading)
    if BOX.match(filled)[1].strip(): ticked.add((name[1], int(name[2])))

drawn, sentences = {}, {}
for prompt in prompts:
    name, folders = prompt.split("=")
    for path in (path for folder in folders.split("+") for path in Path(folder).glob("*.json")):
        note = json.loads(path.read_text()); sentences[note["file"]] = note["sentences"]
        votes = np.array([[role not in UNDRAWN for role in run] for run in note["roleRuns"][:VOTE_RUNS]]).sum(0) >= VOTE_NEEDS
        for place in np.flatnonzero(votes): drawn.setdefault((note["file"], int(place)), []).append(name)

random, lines, key = np.random.default_rng(SEED), ["# Which of these would you want the lens to mark?", "",
    "These are lines from the same notes that you did not tick the first time. Tick each one you would be glad to see marked in its note. There is no limit, and none is an answer too.", ""], []
for file, heading in order.items():
    asked = {place: names for (name, place), names in drawn.items() if name == file and (file, place) not in ticked}
    spare = [place for place in range(len(sentences[file])) if place not in asked and (file, place) not in ticked]
    for place in random.choice(spare, min(CONTROLS, len(spare)), replace=False): asked[int(place)] = []
    lines += [f"## {heading}", ""]
    for place in sorted(asked):
        lines.append(f"- [ ] {sentences[file][place]}"); key.append({"file": file, "sentence": place, "drawn_by": asked[place]})
    lines.append("")
already = [{"file": file, "sentence": place, "drawn_by": names} for (file, place), names in drawn.items() if (file, place) in ticked]
Path(out).write_text("\n".join(lines)); Path(key_path).write_text(json.dumps({"asked": key, "ticked": already}))
print(f"{len(order)} notes, {len(key)} lines to judge, {sum(not row['drawn_by'] for row in key)} of them controls; already ticked and left out: {sum(place in ticked for place in drawn)}")
for prompt in prompts:
    name = prompt.split("=")[0]
    print(f"  {name}: draws {sum(name in names for names in drawn.values())}, of which {sum(name in names for place, names in drawn.items() if place in ticked)} already ticked")
