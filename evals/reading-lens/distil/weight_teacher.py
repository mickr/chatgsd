"""How consistent is the roles teacher about which sentences carry a note?
  venv/bin/python <repo>/evals/reading-lens/distil/weight_teacher.py <folder of roles .json>...   (from the data folder)
A sentence is "drawn" by a run when the run gave it main, cornerstone or key_fact, and by the vote under the
app's rule (two of three runs gave it a drawn role). Prints totals only."""
import glob, itertools, json, sys
import numpy as np

DRAWN = {"main", "cornerstone", "key_fact"}

def notes(folders):
    for folder in folders:
        for path in sorted(glob.glob(f"{folder}/*.json")):
            note = json.load(open(path))
            yield note, np.array([[role in DRAWN for role in run] for run in note["roleRuns"]])   # runs x sentences

def kappa(a, b):
    """Agreement above what two raters with these marking rates would reach by chance."""
    observed = (a == b).mean()
    chance = a.mean() * b.mean() + (1 - a.mean()) * (1 - b.mean())
    return (observed - chance) / (1 - chance)

def overlap(found, wanted):
    hit = (found & wanted).sum()
    precision, recall = hit / max(found.sum(), 1), hit / max(wanted.sum(), 1)
    return precision, recall, 2 * precision * recall / max(precision + recall, 1e-9)

for folder in sys.argv[1:]:
    runs = [drawn for _, drawn in notes([folder])]
    if not runs: continue
    flat = np.concatenate(runs, axis=1)                       # runs x all sentences
    votes = flat[:3].sum(0)
    vote = votes >= 2
    print(f"{folder}: {len(runs)} notes, {flat.shape[1]} sentences, {flat.shape[0]} runs each")
    print(f"  one run draws {flat.mean():.1%} of sentences; the vote draws {vote.mean():.1%} ({vote.sum() / len(runs):.1f} a note)")
    print(f"  of sentences any of three runs drew: all three {np.mean(votes[votes > 0] == 3):.0%}, two {np.mean(votes[votes > 0] == 2):.0%}, one {np.mean(votes[votes > 0] == 1):.0%}")
    pairs = list(itertools.combinations(range(flat.shape[0]), 2))
    print(f"  two runs against each other: kappa {np.mean([kappa(flat[a], flat[b]) for a, b in pairs]):.2f}, F1 {np.mean([overlap(flat[a], flat[b])[2] for a, b in pairs]):.2f}")
    for fresh in range(3, flat.shape[0]):                      # runs the vote never saw
        p, r, f = overlap(flat[fresh], vote)
        print(f"  a fresh run against the vote of the first three: precision {p:.2f}, recall {r:.2f}, F1 {f:.2f}")
