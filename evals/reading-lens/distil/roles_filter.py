"""Of the lines the roles vote draws, can a small model trained on the writer's verdicts keep the ones they want?
  venv/bin/python <repo>/evals/reading-lens/distil/roles_filter.py <ticked sheet> <ids copy> <accept sheet, ticked> <its key> <reader's name> tune <roles folder> [--feedback <feedback.jsonl>]   (from the data folder)
  venv/bin/python <repo>/evals/reading-lens/distil/roles_filter.py <the same five> read <roles folder to train on> <roles folder to read>
  venv/bin/python <repo>/evals/reading-lens/distil/roles_filter.py <the same five> export <roles folder> <repo>/src-tauri/src/agent/lens_filter.json [--feedback <feedback.jsonl>]
  venv/bin/python <repo>/evals/reading-lens/distil/roles_filter.py feedback <feedback.jsonl>
The verdicts are the two sheets roles_ticks.py reads: a line is wanted when the writer ticked or accepted it, turned
down when they were asked about it and left it. --feedback adds the writer's thumbs on single lines, which the app
keeps in {APP_DATA}/agent/lens/feedback.jsonl (feedback_file.py reads it). Each note in that file joins the folder's
notes as one more note. A thumb on a note's marks as a whole is a score, reported by `feedback`, and trains nothing:
roles_thumbs.py measures what it would teach.
The model is a logistic regression on eight things code can see in a line without reading it (FEATURES, below). It
never draws a line; it only drops lines the vote drew. The app computes the same eight in
src-tauri/src/agent/lens_filter.rs, and the exported file carries lines written for the purpose, with the numbers this
script gets for them, so a test there fails when the two drift apart.
  tune      each note is filtered by a model trained on the other notes, for a few settings. Pick the setting here.
  read      trains on every judged line of the first folder and filters the second, once, with an interval from
            resampling its notes and the gap to the vote alone. For held-out notes: fix STRENGTH and KEEP_AT first.
  export    trains on every judged line and writes the weights the app ships. Run tune first: its numbers are the
            estimate of what the exported weights score, since export has no note left to test on.
  feedback  what the app's own marks scored with the writer, line by line and note by note, per version of the
            weights that drew them.
Folders hold five runs a note, scored over every three as roles_ticks.py does. Totals only."""
import json, re, sys, warnings
from datetime import date
from itertools import combinations
from pathlib import Path
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

sys.path.insert(0, str(Path(__file__).resolve().parent))   # the scripts here run by path, often with -I
from feedback_file import line_verdicts, marks_thumbs, read

warnings.filterwarnings("ignore")
UNDRAWN = {None, "supporting"}
VOTE_RUNS, RESAMPLES, SEED = 3, 2000, 0
STRENGTH, KEEP_AT = 0.3, 0.6
BOX, ID = re.compile(r"^\s*[-*+] \[(.)\]"), re.compile(r"<!-- (.+)#(\d+) -->")
OTHERS_TASK = re.compile(r"\b[A-Z][a-z]+ (to|will|is going to|owns)\b")
ENDS_ON_NAME = re.compile(r"\([^)]*[A-Z][a-z]+[^)]*\)\s*$")
LABEL = re.compile(r"^[A-Z][\w ]{2,25}:")
FIGURE = re.compile(r"\d")
# The order is the contract with the app: lens_filter.rs names the same eight in the same order.
FEATURES = ["place", "words", "names_reader", "others_task", "ends_on_name", "label", "figure", "question"]
# Written for this file, so the exported weights carry no line of anyone's notes. The reader is PARITY_READER.
PARITY_READER = "Sam Okafor"
PARITY = [
    "Decision: we ship the importer behind a flag on 3 March.",
    "Sam to send the revised quote by Friday.",
    "Ana will draft the migration plan.",
    "Samantha to book the room for the offsite.",
    "The old importer reads one file at a time and holds the whole batch in memory.",
    "Next step: Sam's draft goes to legal before the 14th (Priya)",
    "Budget: 40k for the quarter, agreed.",
    "Who owns the rollout checklist?",
    "Blocker: no staging database until the vendor signs.  ",
    "Goal: every customer on the new plan by the end of June",
    "Follow up with the design team about the empty states (Ana, Tuesday)",
    "Ravi owns the on-call rota from next sprint.",
    "We talked about pricing for a while.",
    "Décision: on garde le fournisseur actuel.",
    "Deadline is ٣ weeks after sign-off.",
    "sam should not match a lower-case name.",
    "Open question: does Sam need to approve the copy?",
    "Action items",
    "Priya is going to rerun the numbers, then Sam will review them.",
    "Ship it.",
    "A very long label that runs well past the limit of characters: so it is not a label",
    "Risk: 2 of 5 pilots have not renewed (see the March report).",
    "Notes from the kickoff (draft)",
    "Lee to confirm the venue?",
]

def first_name(reader):
    return reader.split()[0] if reader.split() else ""

def seen(sentence, place, size, reader):
    """The eight features of one line, in FEATURES order. `reader` is the writer's name as their profile has it."""
    name = first_name(reader)
    names_reader = bool(name) and bool(re.search(rf"\b{re.escape(name)}\b", sentence))
    return [place / max(size - 1, 1), np.log(max(len(sentence.split()), 1)), names_reader,
            bool(OTHERS_TASK.search(sentence)) and not names_reader, bool(ENDS_ON_NAME.search(sentence)),
            bool(LABEL.match(sentence)), bool(FIGURE.search(sentence)), sentence.rstrip().endswith("?")]

def boxes(path):
    return [(bool(box[1].strip()), ID.search(line)) for line in Path(path).read_text().splitlines() if (box := BOX.match(line))]

def sheet_verdicts(ticks_path, ids_path, accepted_path, key_path):
    ticked = {(name[1], int(name[2])) for (tick, _), (_, name) in zip(boxes(ticks_path), boxes(ids_path)) if tick}
    asked = json.loads(Path(key_path).read_text())["asked"]
    return {(row["file"], row["sentence"]): accepted for row, (accepted, _) in zip(asked, boxes(accepted_path))} | {line: True for line in ticked}

def load(folder, verdicts, reader):
    """Per note: each line's features, the writer's verdict on it (nan where unjudged), and per three runs how many of them drew it."""
    notes = []
    for path in sorted(Path(folder).glob("*.json")):
        note = json.loads(path.read_text()); sentences = note["sentences"]
        drawn = np.array([[role not in UNDRAWN for role in run] for run in note["roleRuns"]])
        counts = np.array([drawn[list(three)].sum(0) for three in combinations(range(len(drawn)), VOTE_RUNS)])
        verdict = np.array([verdicts.get((note["file"], place), np.nan) for place in range(len(sentences))], float)
        notes.append((np.array([seen(sentence, place, len(sentences), reader) for place, sentence in enumerate(sentences)], float), verdict, counts))
    return notes

def load_feedback(path, reader):
    """The feedback file's notes in load()'s shape. Only judged lines are in it, and the app asked once, so each note has one row of counts."""
    notes = {}
    for row in line_verdicts(read(path)): notes.setdefault(row["note"], []).append(row)
    return [(np.array([seen(row["sentence"], row["place"], row["size"], reader) for row in rows], float),
             np.array([float(row["wanted"]) for row in rows]),
             np.array([[row["lens"]["agreeing"] if row["lens"] and row["lens"]["voted"] else 0 for row in rows]])) for rows in notes.values()]

def fit(notes, strength):
    judged = [~np.isnan(verdict) for _, verdict, _ in notes]
    lines = np.vstack([features[keep] for (features, _, _), keep in zip(notes, judged)])
    return make_pipeline(StandardScaler(), LogisticRegression(C=strength, max_iter=3000)).fit(lines, np.concatenate([verdict[keep] for (_, verdict, _), keep in zip(notes, judged)]))

def kept(note, needs, model=None, keep_at=0.0):
    """Averaged over the note's threes of runs: (kept and wanted, kept and judged, kept)."""
    features, verdict, counts = note
    passes = model.predict_proba(features)[:, 1] >= keep_at if model else np.ones(len(verdict), bool)
    return np.mean([((verdict[keep] == 1).sum(), (~np.isnan(verdict[keep])).sum(), keep.sum()) for keep in (counts >= needs) & passes], 0)

def wanted(table):
    hit, judged, _ = table.sum(0)
    return hit / max(judged, 1e-9)

def line(label, table, base=None):
    _, judged, drawn = table.sum(0)
    text = f"  {label:36} wanted {wanted(table):.0%}, {drawn / len(table):.1f} lines a note, unjudged {1 - judged / max(drawn, 1e-9):.0%} of them"
    if base is None: return text
    picks = np.random.default_rng(SEED).integers(0, len(table), (RESAMPLES, len(table)))
    low, high = np.percentile([wanted(table[pick]) for pick in picks], [2.5, 97.5])
    gap_low, gap_high = np.percentile([wanted(table[pick]) - wanted(base[pick]) for pick in picks], [2.5, 97.5])
    return text + f" | [{low:.0%}, {high:.0%}], against the vote alone {wanted(table) - wanted(base):+.0%} [{gap_low:+.0%}, {gap_high:+.0%}]"

def report_feedback(path):
    entries = read(path); rows, thumbs = line_verdicts(entries), marks_thumbs(entries)
    print(f"{len(entries)} entries: a thumb on {len(rows)} lines of {len({row['note'] for row in rows})} notes, and on the marks of {len({thumb['note'] for thumb in thumbs})} notes")
    for version in sorted({entry.get("filter", "") for entry in rows + thumbs}):
        mine = [row for row in rows if row.get("filter", "") == version]
        marked = [row for row in mine if row["lens"] and row["lens"]["role"]]
        added = [row for row in mine if row["wanted"] and not (row["lens"] and row["lens"]["role"])]
        rated = [thumb["wanted"] for thumb in thumbs if thumb.get("filter", "") == version]
        print(f"  weights {version or 'unnamed'}: {sum(row['wanted'] for row in marked)} of the {len(marked)} marked lines with a thumb were wanted"
              + (f" ({np.mean([row['wanted'] for row in marked]):.0%})" if marked else "")
              + f" | {len(added)} lines the writer added, {sum(bool(row['lens'] and row['lens']['voted']) for row in added)} of them drawn by the vote and dropped by the filter"
              + f" | notes' marks rated right: {sum(rated)} of {len(rated)}")

def export(notes, out):
    model = fit(notes, STRENGTH); scaler, logistic = model[0], model[-1]
    judged = int(sum((~np.isnan(verdict)).sum() for _, verdict, _ in notes))
    cases = [(sentence, place, len(PARITY), PARITY_READER if place % 6 else "") for place, sentence in enumerate(PARITY)]
    rows = np.array([seen(*case) for case in cases], float)
    parity = [{"sentence": sentence, "place": place, "size": size, "reader": reader, "features": [float(value) for value in row], "probability": float(probability)}
              for (sentence, place, size, reader), row, probability in zip(cases, rows, model.predict_proba(rows)[:, 1])]
    Path(out).write_text(json.dumps({
        "version": f"{date.today().isoformat()}.{judged}", "trained_on": {"notes": len(notes), "lines": judged},
        "keep_at": KEEP_AT, "intercept": float(logistic.intercept_[0]),
        "features": [{"name": name, "mean": float(mean), "scale": float(scale), "weight": float(weight)}
                     for name, mean, scale, weight in zip(FEATURES, scaler.mean_, scaler.scale_, logistic.coef_[0])],
        "parity": parity}, indent=2, ensure_ascii=False) + "\n")
    print(f"{out}: trained on {judged} judged lines of {len(notes)} notes; keeps {sum(case['probability'] >= KEEP_AT for case in parity)} of the {len(parity)} parity lines")
    print("  weights: " + ", ".join(f"{name} {weight:+.2f}" for name, weight in sorted(zip(FEATURES, logistic.coef_[0]), key=lambda pair: -abs(pair[1]))))

def main():
    arguments = sys.argv[1:]
    feedback = arguments.pop(arguments.index("--feedback") + 1) if "--feedback" in arguments else None
    if feedback: arguments.remove("--feedback")
    if arguments[0] == "feedback": return report_feedback(arguments[1])
    ticks_path, ids_path, accepted_path, key_path, reader, mode, *rest = arguments
    verdicts = sheet_verdicts(ticks_path, ids_path, accepted_path, key_path)
    notes = load(rest[0], verdicts, reader) + (load_feedback(feedback, reader) if feedback else [])

    if mode == "tune":
        for needs in (2, 3): print(line(f"vote alone, {needs} of 3", np.array([kept(note, needs) for note in notes])))
        for strength in (0.1, 0.3, 1.0):
            models = [fit(notes[:held] + notes[held + 1:], strength) for held in range(len(notes))]
            for keep_at in (0.5, 0.6, 0.75):
                print(line(f"filter, strength {strength}, keep at {keep_at}", np.array([kept(note, 2, model, keep_at) for note, model in zip(notes, models)])))
    elif mode == "read":
        model, held_out = fit(notes, STRENGTH), load(rest[1], verdicts, reader)
        base = np.array([kept(note, 2) for note in held_out])
        print(line("vote alone, 2 of 3", base, base)); print(line("vote alone, 3 of 3", np.array([kept(note, 3) for note in held_out]), base))
        for needs in (2, 3): print(line(f"{needs} of 3, kept by the filter", np.array([kept(note, needs, model, KEEP_AT) for note in held_out]), base))
    elif mode == "export": export(notes, rest[1])
    else: sys.exit("The mode is tune, read, export or feedback.")

if __name__ == "__main__": main()
