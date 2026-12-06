"""Blend the local model's score with the remote roles runs, and say how often the marks it draws are people's.
  venv/bin/python -I <repo>/evals/reading-lens/distil/weight_blend.py <dev windows> <dev roles> <local .oof.json> [--minutes <dev minutes>] [--features local,runs3;...]
  ... --test <variant> <test windows> <test roles> <local .test.json> [<test minutes>]     reads the test, once, for one variant
  ... --confirm <variants;...> <test windows> <test roles> <local .test.json>   reads the test at a fixed three marks a window,
                                                                                for a design that has no cut-off: what it scores, not whether it passes
(from the data folder). The target: of the sentences drawn, the share people marked, at three marks a window or more.

A variant is a list of features, each sentence's:
  local    the local model's score            near    the mean local score of the two sentences either side
  runs1    whether the first remote run drew it, and the role it gave
  runs3    the share of three remote runs that drew it, and the share that gave each role
  words    its length
  minutes  whether the remote minutes (minutes.mjs) cite it, by how many items, of which kinds, and the share
           of the two lines either side that are cited
A logistic regression weighs them. On dev every meeting is scored by a blend fitted on the other meetings, so the
dev numbers are not the blend marking its own homework. The cut-off is the dev score at the largest number of marks
a window that still keeps 92% of them people's, two points of margin for the test; a variant that cannot hold that at
3.5 marks a window has no cut-off and is not ready to be tested."""
import json, sys
from collections import defaultdict
from pathlib import Path
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

ROLES = ("main", "cornerstone", "key_fact", "supporting")
DRAWN = ROLES[:3]
ITEM_KINDS = ("abstract", "decision", "action", "problem")
FLOOR, DEV_FLOOR, TARGET, DEV_TARGET, RESAMPLES, SEED = 3.0, 3.5, 0.90, 0.92, 2000, 0
VARIANTS = ["local", "runs1", "runs3", "local,words", "local,near,words", "local,runs1,words", "local,runs3,words", "local,near,runs1,words", "local,near,runs3,words"]

def cited(folder, name, count):
    """Per line: cited at all, how many items cite it, and whether an item of each kind does."""
    rows = np.zeros((count, 2 + len(ITEM_KINDS)))
    for item in json.loads((Path(folder) / name).read_text())["items"]:
        for line in set(item["lines"]):
            rows[line - 1, 0] = 1; rows[line - 1, 1] += 1
            if item["kind"] in ITEM_KINDS: rows[line - 1, 2 + ITEM_KINDS.index(item["kind"])] = 1
    padded = np.pad(rows[:, 0], 2, mode="edge")
    return np.hstack([rows, ((padded[:-4] + padded[1:-3] + padded[3:-1] + padded[4:]) / 4)[:, None]])

def load(windows, roles, local, minutes=None):
    scores = json.loads(Path(local).read_text()); docs = []
    for path in sorted(Path(windows).glob("*.json")):
        doc, answered = json.loads(path.read_text()), json.loads((Path(roles) / path.name).read_text())
        assert answered["sentences"] == doc["sentences"], path.name
        runs = answered["roleRuns"][:3]; own = np.array(scores[doc["file"]])
        padded = np.pad(own, 2, mode="edge")
        near = (padded[:-4] + padded[1:-3] + padded[3:-1] + padded[4:]) / 4
        role_share = lambda count: [[np.mean([run[i] == role for run in runs[:count]]) for role in ROLES] for i in range(len(own))]
        drawn_share = lambda count: [[np.mean([run[i] in DRAWN for run in runs[:count]])] for i in range(len(own))]
        human = np.array(doc["human"])
        docs.append({"group": doc["group"], "marked": human, "near": np.pad(human, 1)[:-2] | human | np.pad(human, 1)[2:], "features": {
            "local": own[:, None], "near": near[:, None], "words": np.log1p([[len(s.split())] for s in doc["sentences"]]),
            "runs1": np.hstack([drawn_share(1), role_share(1)]), "runs3": np.hstack([drawn_share(3), role_share(3)]),
            **({"minutes": cited(minutes, path.name, len(own))} if minutes else {})}})
    return docs

matrix = lambda docs, variant: np.vstack([np.hstack([doc["features"][name] for name in variant.split(",")]) for doc in docs])
marks = lambda docs: np.concatenate([doc["marked"] for doc in docs])
near_marks = lambda docs: np.concatenate([doc["near"] for doc in docs])   # the looser reading: on a marked line or beside one
blend = lambda: make_pipeline(StandardScaler(), LogisticRegression(C=1.0, max_iter=1000))

def left_out_scores(docs, variant):
    groups = np.concatenate([[doc["group"]] * len(doc["marked"]) for doc in docs]); x, y = matrix(docs, variant), marks(docs)
    out = np.zeros(len(y))
    for group in np.unique(groups):
        out[groups == group] = blend().fit(x[groups != group], y[groups != group]).predict_proba(x[groups == group])[:, 1]
    return out

def at_budget(scores, marked, windows, per_window):
    top = np.argsort(-scores)[:round(per_window * windows)]
    return marked[top].mean(), scores[top[-1]]

def widest(scores, marked, windows, target):
    """The most marks a window that still keeps `target` of them people's, and the score at that cut."""
    order = np.argsort(-scores); right = np.cumsum(marked[order]) / np.arange(1, len(order) + 1)
    holds = np.where(right[30:] >= target)[0]                 # the first few dozen marks are too few to judge
    return ((holds[-1] + 31) / windows, scores[order[holds[-1] + 30]]) if len(holds) else (0.0, None)

def interval(docs, scores, measure):
    return interval_of(docs, scores, marks(docs), measure)

def interval_of(docs, scores, marked, measure):
    by_group, start = defaultdict(list), 0
    for doc in docs: by_group[doc["group"]].append((start, start + len(doc["marked"]))); start += len(doc["marked"])
    names, rng, values = sorted(by_group), np.random.default_rng(SEED), []
    for _ in range(RESAMPLES):
        index = np.concatenate([np.arange(a, b) for name in rng.choice(names, len(names)) for a, b in by_group[name]])
        values.append(measure(scores[index], marked[index]))
    return np.percentile(values, [2.5, 97.5])

arguments = [a for a in sys.argv[1:]]
option = lambda name: arguments[arguments.index(name) + 1] if name in arguments else None
test = arguments[arguments.index("--test") + 1:] if "--test" in arguments else None
dev_minutes = option("--minutes")
variants = option("--features").split(";") if option("--features") else VARIANTS + (["minutes", "local,minutes,words", "local,runs3,minutes,words"] if dev_minutes else [])
dev = load(*arguments[:3], dev_minutes); windows = len(dev); y = marks(dev)
print(f"dev: {windows} windows in {len({d['group'] for d in dev})} meetings, {len(y)} sentences, people marked {y.mean():.1%}")
loose = near_marks(dev)
print(f"{'features':<28} {'AP':>5}  {'right at 3 a window':>22}  {'on or beside, at 3':>22}  {'marks a window at 90% right':>28}  {'plain accuracy':>14}")
cuts = {}
for variant in variants:
    scores = left_out_scores(dev, variant)
    right, _ = at_budget(scores, y, windows, FLOOR); low, high = interval(dev, scores, lambda s, m: at_budget(s, m, windows, FLOOR)[0])
    reach, _ = widest(scores, y, windows, TARGET); safe, cut = widest(scores, y, windows, DEV_TARGET)
    cuts[variant] = cut if safe >= DEV_FLOOR else None
    beside = at_budget(scores, loose, windows, FLOOR)[0]; beside_low, beside_high = interval_of(dev, scores, loose, lambda s, m: at_budget(s, m, windows, FLOOR)[0])
    print(f"{variant:<28} {average_precision_score(y, scores):>5.3f}  {right:>8.1%} [{low:.1%}, {high:.1%}]  {beside:>8.1%} [{beside_low:.1%}, {beside_high:.1%}]  {reach:>28.1f}  {((scores > 0.5) == y).mean():>14.1%}   {'ready, cut ' + format(cut, '.3f') + ' at ' + format(safe, '.1f') + ' a window' if cuts[variant] else 'not ready'}")

if "--confirm" in arguments:
    chosen, held = option("--confirm").split(";"), load(*arguments[arguments.index("--confirm") + 2:][:3])
    marked, count, near = marks(held), len(held), near_marks(held)
    print(f"\ntest at {FLOOR:.0f} marks a window: {count} windows in {len({d['group'] for d in held})} meetings, {len(marked)} sentences, people marked {marked.mean():.1%}; {near.mean():.1%} of lines are on or next to a marked one")
    for variant in chosen:
        scores = blend().fit(matrix(dev, variant), y).predict_proba(matrix(held, variant))[:, 1]
        low, high = interval(held, scores, lambda s, m: at_budget(s, m, count, FLOOR)[0])
        beside_low, beside_high = interval_of(held, scores, near, lambda s, m: at_budget(s, m, count, FLOOR)[0])
        print(f"  {variant:<24} on a marked line {at_budget(scores, marked, count, FLOOR)[0]:.1%} [{low:.1%}, {high:.1%}]; on or beside one {at_budget(scores, near, count, FLOOR)[0]:.1%} [{beside_low:.1%}, {beside_high:.1%}]; at 1 a window {at_budget(scores, marked, count, 1)[0]:.1%} and {at_budget(scores, near, count, 1)[0]:.1%}; plain accuracy {((scores > 0.5) == marked).mean():.1%} (marking nothing {1 - marked.mean():.1%})")

if test:
    variant, held = test[0], load(*test[1:5])
    if cuts.get(variant) is None: sys.exit(f"{variant} has no cut-off on dev, so the test stays unread.")
    scores = blend().fit(matrix(dev, variant), y).predict_proba(matrix(held, variant))[:, 1]; marked = marks(held)
    drawn = scores >= cuts[variant]; measure = lambda s, m: m[s >= cuts[variant]].mean() if (s >= cuts[variant]).any() else 0.0
    low, high = interval(held, scores, measure)
    print(f"\ntest, {variant}, cut {cuts[variant]:.3f}: {len(held)} windows in {len({d['group'] for d in held})} meetings, {len(marked)} sentences, people marked {marked.mean():.1%}")
    print(f"  draws {drawn.sum()} sentences, {drawn.sum() / len(held):.1f} a window; people marked {marked[drawn].mean():.1%} of them [{low:.1%}, {high:.1%}]")
    print(f"  windows with no mark: {sum(1 for d, a in zip(held, np.cumsum([0] + [len(d['marked']) for d in held])[:-1]) if not drawn[a:a + len(d['marked'])].any())} of {len(held)}; plain accuracy at 0.5: {((scores > 0.5) == marked).mean():.1%} (marking nothing {1 - marked.mean():.1%})")
    print(f"  target {'met' if marked[drawn].mean() >= TARGET and drawn.sum() / len(held) >= FLOOR else 'not met'}: {TARGET:.0%} right at {FLOOR:.0f} a window or more")
