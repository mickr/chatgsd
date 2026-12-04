"""How should the student and the three-run vote be combined? Scores a family of rules.
  venv/bin/python <repo>/evals/reading-lens/distil/combine.py runs/a runs/b runs/c [--final]   (from the data folder)
Each label scores (runs that gave it) + weight x (student's probability for it); the highest wins.
Weight 0 is the vote alone. A small weight only breaks ties. A large weight lets the student
overrule two runs that agree. Pick the weight on dev; --final prints the held-out notes too."""
import json, sys
import numpy as np
LABELS = ["support", "recommendation", "claim", "commitment", "assumption", "hedge", "question", "padding", "-"]
INDEX = {label: i for i, label in enumerate(LABELS)}
ORDINARY = ["recommendation", "support", "claim", "commitment"]
WEIGHTS = [0, 0.5, 1.0, 1.5, 2.0, 3.0, 99]
final = "--final" in sys.argv
prefixes = [a for a in sys.argv[1:] if not a.startswith("--")]
gold = [json.loads(line) for line in open("data.jsonl")]

def vote(runs):
    shared = [l for l in runs if l != "-" and runs.count(l) >= 2]
    return shared[0] if shared else next((l for l in ORDINARY if l in runs), "-")

def combined(runs, p, weight, anything):
    """`anything` lets the student propose a label no run gave."""
    if weight == 0: return vote(runs)
    given = [l for l in set(runs) if l != "-"]
    candidates = LABELS[:-1] if anything else (given or ["-"])
    return max(candidates, key=lambda l: runs.count(l) + weight * p[INDEX[l]])

for split, name in (("dev", "tuning"), ("test", "holdout")):
    if split == "test" and not final: continue
    rows = [r for r in gold if r["set"] == name]
    probs = np.mean([np.load(f"{prefix}.{split}.npy") for prefix in prefixes], axis=0)
    print(f"{split.upper()}  weight: " + "  ".join(f"{w:>5}" for w in WEIGHTS))
    for anything in (False, True):
        cells = []
        for weight in WEIGHTS:
            per_run = [np.mean([combined(r["runs"][run], p, weight, anything) in r["accept"] for r, p in zip(rows, probs)]) for run in rows[0]["runs"]]
            cells.append(f"{np.mean(per_run):5.1%}")
        print(f"  {'student may add a label' if anything else 'among the runs’ answers':24} " + "  ".join(cells))
