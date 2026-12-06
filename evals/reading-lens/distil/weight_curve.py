"""How right are a model's marks as it draws more of them, and is one model better than another?
  venv/bin/python -I <repo>/evals/reading-lens/distil/weight_curve.py <windows folder>... -- <scores>... [--neighbours 0.2]   (from the data folder)
A scores file maps each document to its sentences' scores (weight_human.py); `a.json+b.json` is the average of
several, an ensemble. Each is scored on the documents it covers, at 1, 2, 3 and 5 marks a document on average, two ways:
  on       the share of its marks that fall on a sentence people marked
  beside   the share that fall on a marked sentence or the one before or after it. People mark in stretches and
           a transcript's lines are fragments, so a mark one line off still shows the reader the right place.
           This reading is far easier: the share of all sentences that are on or beside a mark is printed with it.
--neighbours w ranks a sentence by (1 - w) of its own score and w of the mean of its two neighbours', which
prefers sentences inside a stretch the model thinks matters. It trades `on` for `beside`, so both are shown.
Every scores entry after the first is compared with the first on the documents both cover, at 3 a document, with
intervals from resampling meetings."""
import json, sys
from collections import defaultdict
from pathlib import Path
import numpy as np

BUDGETS, COMPARE_AT, RESAMPLES, SEED = (1, 2, 3, 5), 3, 2000, 0
arguments = sys.argv[1:]
weight = float(arguments[arguments.index("--neighbours") + 1]) if "--neighbours" in arguments else 0.0
if "--neighbours" in arguments: del arguments[arguments.index("--neighbours"):arguments.index("--neighbours") + 2]
split_at = arguments.index("--")
windows = {doc["file"]: doc for folder in arguments[:split_at] for doc in (json.loads(path.read_text()) for path in sorted(Path(folder).glob("*.json")))}
entries = arguments[split_at + 1:]

def read(entry):
    members = [json.loads(Path(name).read_text()) for name in entry.split("+")]
    shared = set(members[0]).intersection(*members[1:]) & set(windows)
    out = {}
    for name in shared:
        own = np.mean([member[name] for member in members], axis=0); padded = np.pad(own, 1, mode="edge")
        out[name] = (1 - weight) * own + weight * (padded[:-2] + padded[2:]) / 2
    return out

def marked(name, beside):
    human = np.array(windows[name]["human"])
    return np.pad(human, 1)[:-2] | human | np.pad(human, 1)[2:] if beside else human

def right(names, scored, per_document, beside=False):
    truth = np.concatenate([marked(name, beside) for name in names]); values = np.concatenate([scored[name] for name in names])
    return truth[np.argsort(-values)[:round(per_document * len(names))]].mean()

def resampled(names, measure):
    by_group = defaultdict(list)
    for name in names: by_group[windows[name]["group"]].append(name)
    groups, rng = sorted(by_group), np.random.default_rng(SEED)
    return np.percentile([measure([name for group in rng.choice(groups, len(groups)) for name in by_group[group]]) for _ in range(RESAMPLES)], [2.5, 97.5])

scores = [read(entry) for entry in entries]
print(f"neighbours weigh {weight:.0%}")
for entry, scored in zip(entries, scores):
    names = sorted(scored)
    base = np.concatenate([marked(name, False) for name in names]).mean(), np.concatenate([marked(name, True) for name in names]).mean()
    print(f"{entry}: {len(names)} documents in {len({windows[n]['group'] for n in names})} meetings; people marked {base[0]:.1%} of sentences, {base[1]:.1%} are on or beside a mark")
    for label, beside in (("on", False), ("beside", True)):
        low, high = resampled(names, lambda sample: right(sample, scored, COMPARE_AT, beside))
        curve = "  ".join(f"{budget} a document {right(names, scored, budget, beside):.1%}" for budget in BUDGETS)
        print(f"  {label:<7} {curve}   [{low:.1%}, {high:.1%}] at {COMPARE_AT}")
    if scored is not scores[0]:
        both = sorted(set(names) & set(scores[0]))
        if not both: continue
        for label, beside in (("on", False), ("beside", True)):
            gain = lambda sample: right(sample, scored, COMPARE_AT, beside) - right(sample, scores[0], COMPARE_AT, beside)
            low, high = resampled(both, gain)
            print(f"  {label:<7} against {entries[0]} on {len(both)} shared documents: {gain(both):+.1%} [{low:+.1%}, {high:+.1%}]")
