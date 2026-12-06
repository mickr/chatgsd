"""What would a thumb on a note's marks as a whole teach the filter, if it were turned into labels for its lines?
  venv/bin/python <repo>/evals/reading-lens/distil/roles_thumbs.py <ticked sheet> <ids copy> <accept sheet, ticked> <its key> <reader's name> <roles folder> [sheet notes] [app notes] [trials]   (from the data folder)
The app collects two kinds of thumb: on one line, and on everything drawn on a note. The second says nothing about
which line. This plays the second kind out on notes whose lines the writer has judged one by one, where the answer is known.
Each trial deals the notes three ways. Sheet notes train a filter on their line verdicts, as roles_filter.py does. On
app notes that filter draws what the app would (one three of runs, voted, filtered), and the writer gives one thumb:
up when every drawn line they judged is one they want, down otherwise. Test notes score the filter each rule ends up with.
  wanted   of the lines the retrained filter keeps on the test notes, the share the writer wants
  lines    how many it keeps a note
Read the two together: a rule that only makes the filter keep more, or fewer, has learned nothing about which.
The intervals are over the deals of the same notes, so they show how much the answer depends on the deal, not how it
would move with other notes. Totals only."""
import sys
from pathlib import Path
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

sys.path.insert(0, str(Path(__file__).resolve().parent))   # the scripts here run by path, often with -I
from roles_filter import KEEP_AT, STRENGTH, kept, load, sheet_verdicts

SEED, SHEET_NOTES, APP_NOTES, TRIALS = 0, 6, 6, 1000
ticks_path, ids_path, accepted_path, key_path, reader, folder, *sizes = sys.argv[1:]
sheet_notes, app_notes, trials = [int(given) for given in sizes] + [SHEET_NOTES, APP_NOTES, TRIALS][len(sizes):]
notes = load(folder, sheet_verdicts(ticks_path, ids_path, accepted_path, key_path), reader)
rng = np.random.default_rng(SEED)

def rows(features, labels, weight=1.0):
    return features, np.asarray(labels, float), np.full(len(features), weight)

def train(sources):
    lines, labels, weights = (np.concatenate(part) for part in zip(*sources))
    return make_pipeline(StandardScaler(), LogisticRegression(C=STRENGTH, max_iter=3000)).fit(lines, labels, logisticregression__sample_weight=weights)

def judged_lines(group):
    return [rows(features[~np.isnan(verdict)], verdict[~np.isnan(verdict)]) for features, verdict, _ in group]

def score(model, group):
    hit, judged, drawn = np.array([kept(note, 2, model, KEEP_AT) for note in group]).sum(0)
    return hit / max(judged, 1e-9), drawn / len(group)

# What an app note adds to the sheet notes' lines, by rule: (thumbs-up lines as wanted, weight of a thumbs-down line as unwanted).
RULES = {"sheet notes alone": (False, None), "thumbs-up lines count as wanted": (True, None),
         "and thumbs-down lines as unwanted, each 1/k": (True, "share"), "and thumbs-down lines as unwanted, each 0.5": (True, 0.5),
         "and thumbs-down lines as unwanted, each 1": (True, 1.0), "the line thumbs themselves (the ceiling)": (False, "lines")}
scores = {rule: [] for rule in RULES}
thumbs, shown_a_note, wanted_in_down = [], [], []

for _ in range(trials):
    dealt = [notes[at] for at in rng.permutation(len(notes))]
    sheet, app, test = dealt[:sheet_notes], dealt[sheet_notes:sheet_notes + app_notes], dealt[sheet_notes + app_notes:]
    base = judged_lines(sheet)
    if len({label for _, labels, _ in base for label in labels}) < 2: continue
    shipped = train(base); up, down, verdicts = [], [], []
    for features, verdict, counts in app:
        shown = (counts[rng.integers(len(counts))] >= 2) & (shipped.predict_proba(features)[:, 1] >= KEEP_AT)
        judged = shown & ~np.isnan(verdict)
        if not judged.any(): continue
        liked = bool((verdict[judged] == 1).all())
        thumbs.append(liked); shown_a_note.append(shown.sum()); verdicts.append(rows(features[judged], verdict[judged]))
        if liked: up.append(features[shown])
        else: down.append(features[shown]); wanted_in_down.append((verdict[judged] == 1).mean())
    for rule, (count_up, count_down) in RULES.items():
        added = [rows(lines, np.ones(len(lines))) for lines in up] if count_up else []
        if count_down == "lines": added += verdicts
        elif count_down is not None: added += [rows(lines, np.zeros(len(lines)), 1 / len(lines) if count_down == "share" else count_down) for lines in down]
        scores[rule].append(score(train(base + added), test))

print(f"{len(notes)} notes dealt {sheet_notes} sheet, {app_notes} app, {len(notes) - sheet_notes - app_notes} test, {len(scores['sheet notes alone'])} times")
print(f"thumbs: {np.mean(thumbs):.0%} up, {1 - np.mean(thumbs):.0%} down, on {np.mean(shown_a_note):.1f} lines drawn a note; of the judged lines in a thumbs-down note, {np.mean(wanted_in_down):.0%} were wanted")
alone = np.array(scores["sheet notes alone"])
for rule in RULES:
    table = np.array(scores[rule]); gap = table - alone; low, high = np.percentile(gap[:, 0], [2.5, 97.5]); fewer, more = np.percentile(gap[:, 1], [2.5, 97.5])
    print(f"  {rule:44} wanted {table[:, 0].mean():.1%}, {table[:, 1].mean():.2f} lines a note"
          + ("" if rule == "sheet notes alone" else f" | against sheet notes alone: wanted {gap[:, 0].mean():+.1%} [{low:+.1%}, {high:+.1%}], lines {gap[:, 1].mean():+.2f} [{fewer:+.2f}, {more:+.2f}], fewer in {np.mean(gap[:, 1] < 0):.0%} of the deals"))
