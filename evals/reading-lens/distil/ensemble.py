"""Averages the probabilities of several trained students and scores the average.
  venv/bin/python <repo>/evals/reading-lens/distil/ensemble.py runs/a runs/b runs/c [--final]   (from the data folder)
An ensemble is the cheapest accuracy there is: models trained from different random starts make
different mistakes, and averaging cancels some of them. The cost is running every member."""
import json, sys
import numpy as np
LABELS = ["support", "recommendation", "claim", "commitment", "assumption", "hedge", "question", "padding", "-"]
INDEX = {label: i for i, label in enumerate(LABELS)}
ORDINARY = ["recommendation", "support", "claim", "commitment"]
final = "--final" in sys.argv
prefixes = [a for a in sys.argv[1:] if not a.startswith("--")]
gold = [json.loads(line) for line in open("data.jsonl")]

def vote(runs):
    shared = [l for l in runs if l != "-" and runs.count(l) >= 2]
    return shared[0] if shared else next((l for l in ORDINARY if l in runs), "-")

def score(rows, probs):
    alone = np.mean([LABELS[p.argmax()] in r["accept"] for r, p in zip(rows, probs)])
    votes, settled = [], []
    for name in rows[0]["runs"]:
        v = s = 0
        for r, p in zip(rows, probs):
            runs = r["runs"][name]; kept = vote(runs); pick = kept
            if len(set(runs)) > 1:
                pick = max((l for l in set(runs) if l != "-"), key=lambda l: p[INDEX[l]], default="-")
            v += kept in r["accept"]; s += pick in r["accept"]
        votes.append(v / len(rows)); settled.append(s / len(rows))
    return f"alone {alone:.1%}, vote {np.mean(votes):.1%}, vote settled by student {np.mean(settled):.1%}"

for split, name in (("dev", "tuning"), ("test", "holdout")):
    if split == "test" and not final: continue
    rows = [r for r in gold if r["set"] == name]
    members = [np.load(f"{prefix}.{split}.npy") for prefix in prefixes]
    for prefix, probs in zip(prefixes, members):
        print(f"  {prefix}: {score(rows, probs)}")
    print(f"{split.upper()} ensemble of {len(members)}: {score(rows, np.mean(members, axis=0))}")
