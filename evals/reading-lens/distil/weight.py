"""Which sentences carry a note? A ladder of cheap models on saved sentence vectors, scored against the roles vote.
  venv/bin/python <repo>/evals/reading-lens/distil/weight.py weight/vec-ours --train roles-real [roles-synth] --dev roles-tuning [--test roles-holdout]   (from the data folder)
Vectors come from embed.py (every <prefix>-*.npz is read); the roles folders from roles.mjs.
Rungs, each seeing more of the note than the last:
  lead      the note's first sentences (no model)
  central   the sentences closest to the note's average vector (no training)
  alone     a small network on the sentence's own vector
  placed    the same, also given the note's average vector, the sentence's distance from it and its position
  reader    a small transformer that reads all the note's sentence vectors at once
Training copies the fraction of teacher runs that drew a sentence; scoring is against the app's 2-of-3 vote.
  AP        average precision: 1.0 if every drawn sentence is ranked above every undrawn one; a random ranking scores the drawn rate
  F1@budget F1 when each note gets as many marks as the teacher's rate would give it
  P@3       of the three top-ranked sentences in each note, the share the vote drew"""
import argparse, glob, json
import numpy as np, torch
from torch import nn
from sklearn.metrics import average_precision_score

DRAWN = {"main", "cornerstone", "key_fact"}
p = argparse.ArgumentParser()
p.add_argument("vectors"); p.add_argument("--train", nargs="+", required=True); p.add_argument("--dev", nargs="+", required=True)
p.add_argument("--test", nargs="*", default=[]); p.add_argument("--seeds", type=int, default=3); p.add_argument("--epochs", type=int, default=80)
p.add_argument("--limit", type=int, default=0, help="train on only this many notes, for a learning curve")
args = p.parse_args()

vectors = {}
for path in glob.glob(f"{args.vectors}-*.npz"): vectors.update(np.load(path))

def load(folders):
    notes = []
    for folder in folders:
        for path in sorted(glob.glob(f"{folder}/*.json")):
            note = json.load(open(path))
            drawn = np.array([[role in DRAWN for role in run] for run in note["roleRuns"]], dtype=np.float32)
            x = vectors[note["file"]]
            assert len(x) == drawn.shape[1], note["file"]
            notes.append({"x": torch.tensor(x), "soft": torch.tensor(drawn.mean(0)), "vote": drawn[:3].sum(0) >= 2})
    return notes

def features(x, kind):
    """What the model is shown for each sentence of one note."""
    if kind == "alone": return x
    n = len(x); mean = x.mean(0, keepdim=True).expand(n, -1)
    place = torch.arange(n).unsqueeze(1) / max(n - 1, 1)
    closeness = torch.cosine_similarity(x, mean, dim=1).unsqueeze(1)
    return torch.cat([x, mean, x - mean, closeness, place, 1 - place, torch.full((n, 1), min(n, 150) / 150)], dim=1)

class Reader(nn.Module):
    """Every sentence attends to every other sentence of its note before being scored."""
    def __init__(self, width):
        super().__init__()
        self.into = nn.Linear(width, 128)
        self.layers = nn.TransformerEncoder(nn.TransformerEncoderLayer(128, 4, 256, dropout=0.2, batch_first=True), 2)
        self.out = nn.Linear(128, 1)
    def forward(self, x): return self.out(self.layers(self.into(x).unsqueeze(0)).squeeze(0)).squeeze(-1)

def network(kind, width):
    if kind == "reader": return Reader(width)
    return nn.Sequential(nn.Linear(width, 128), nn.ReLU(), nn.Dropout(0.3), nn.Linear(128, 1), nn.Flatten(0))

def score(notes, ranker, rate):
    scores = [ranker(note) for note in notes]
    votes = np.concatenate([note["vote"] for note in notes])
    found, top3 = [], []
    for note, s in zip(notes, scores):
        order = np.argsort(-s); budget = max(1, round(rate * len(s)))
        marks = np.zeros(len(s), bool); marks[order[:budget]] = True
        found.append(marks); top3.append(note["vote"][order[:3]].mean())
    found = np.concatenate(found); hit = (found & votes).sum()
    precision, recall = hit / found.sum(), hit / votes.sum()
    return average_precision_score(votes, np.concatenate(scores)), 2 * precision * recall / max(precision + recall, 1e-9), float(np.mean(top3))

def trained(kind, train, dev, rate, seed):
    torch.manual_seed(seed)
    shown = "placed" if kind == "reader" else kind
    model = network(kind, features(train[0]["x"], shown).shape[1])
    optimiser = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=0.01)
    ranker = lambda note: torch.sigmoid(model(features(note["x"], shown))).detach().numpy()
    best, best_state = -1, None
    for epoch in range(args.epochs):
        model.train()
        for i in torch.randperm(len(train)).tolist():
            loss = nn.functional.binary_cross_entropy_with_logits(model(features(train[i]["x"], shown)), train[i]["soft"])
            optimiser.zero_grad(); loss.backward(); optimiser.step()
        model.eval()
        with torch.no_grad(): ap = score(dev, ranker, rate)[0]
        if ap > best: best, best_state = ap, {k: v.clone() for k, v in model.state_dict().items()}   # keep the epoch dev liked best
    model.load_state_dict(best_state); model.eval()
    return ranker

train, dev, test = load(args.train), load(args.dev), load(args.test)
if args.limit: train = train[: args.limit]
rate = float(np.concatenate([note["vote"] for note in train]).mean())
print(f"train {len(train)} notes / {sum(len(n['x']) for n in train)} sentences, vote draws {rate:.1%}; dev {len(dev)} notes; test {len(test)} notes")
lead = lambda note: -np.arange(len(note["x"]), dtype=float)
central = lambda note: torch.cosine_similarity(note["x"], note["x"].mean(0, keepdim=True), dim=1).numpy()
row = lambda name, cells: print(f"  {name:8} " + "   ".join(f"AP {a:.2f}  F1@budget {f:.2f}  P@3 {t:.2f}" for a, f, t in cells))
for name, ranker in (("lead", lead), ("central", central)):
    row(name, [score(split, ranker, rate) for split in (dev, test) if split])
for kind in ("alone", "placed", "reader"):
    rankers = [trained(kind, train, dev, rate, seed) for seed in range(args.seeds)]
    with torch.no_grad():
        row(kind, [tuple(np.mean([score(split, ranker, rate) for ranker in rankers], axis=0)) for split in (dev, test) if split])
