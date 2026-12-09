"""Fine-tunes a small encoder to label note sentences, by distillation from the three-run vote.

  cd ~/.local/share/chatgsd-evals            # the data folder: silver-*/, data.jsonl
  venv/bin/python <repo>/evals/reading-lens/distil/train.py --model BAAI/bge-small-en-v1.5 --epochs 6
  ... train.py --probe                          # linear probe: encoder frozen
  ... train.py --silver silver-real:3 silver-synth --save runs/a      # weights and probabilities for ensemble.py
  ... train.py --final                          # the chosen setting, with the held-out score
  ... train.py --feedback <APP_DATA>/agent/lens/feedback.jsonl   # lines the writer labelled in the app, as hand corrections

Three piles of data, each with one job:
  train  teacher-labelled sentences (silver/*.json). The model learns from these.
  dev    the 337 hand-keyed tuning sentences. Used to pick the epoch and compare settings.
  test   the 326 hand-keyed held-out sentences. Printed as one number, at the end.
"""
import argparse, glob, json, math, random, time
import numpy as np, torch, torch.nn as nn
from transformers import AutoModel, AutoTokenizer

LABELS = ["support", "recommendation", "claim", "commitment", "assumption", "hedge", "question", "padding", "-"]
INDEX = {label: i for i, label in enumerate(LABELS)}
ORDINARY = ["recommendation", "support", "claim", "commitment"]

p = argparse.ArgumentParser()
p.add_argument("--model", default="BAAI/bge-small-en-v1.5")
p.add_argument("--silver", nargs="+", default=["silver-real"], help="folders of teacher-labelled notes; folder:2 counts each sentence twice as much")
p.add_argument("--epochs", type=int, default=4)
p.add_argument("--lr", type=float, default=3e-5)
p.add_argument("--batch", type=int, default=32)
p.add_argument("--context", type=int, default=0, help="preceding sentences shown to the model beside the sentence")
p.add_argument("--probe", action="store_true", help="freeze the encoder and train only the classifier layer")
p.add_argument("--limit", type=int, default=0, help="train on only this many sentences (for a learning curve)")
p.add_argument("--seed", type=int, default=0)
p.add_argument("--final", action="store_true", help="also print the held-out score. Use once, on the setting dev chose.")
p.add_argument("--feedback", default="", help="the app's feedback.jsonl: lines the writer labelled join training as hand corrections")
p.add_argument("--feedback-weight", type=float, default=5, help="how much one writer label counts against one teacher-labelled sentence")
p.add_argument("--save", default="", help="prefix: writes <prefix>.pt (weights) and the dev and held-out probabilities for ensemble.py")
args = p.parse_args()
random.seed(args.seed); np.random.seed(args.seed); torch.manual_seed(args.seed)
device = "mps" if torch.backends.mps.is_available() else "cpu"

# ---- Data -----------------------------------------------------------------------------------

def soft_target(runs):
    """Three teacher answers become a probability over labels. Runs that gave nothing are dropped
    when another run gave a label, the same judgement the app's vote makes."""
    given = [r for r in runs if r and r != "-"] or ["-"]
    target = np.zeros(len(LABELS), dtype=np.float32)
    for label in given:
        if label in INDEX: target[INDEX[label]] += 1 / len(given)
    return target if target.sum() > 0 else None

def silver_rows(folders):
    rows, seen = [], set()
    for spec in folders:
        folder, _, weight = spec.partition(":")
        for path in sorted(glob.glob(f"{folder}/*.json")):
            note = json.load(open(path))
            for i, text in enumerate(note["sentences"]):
                target = soft_target([run[i] for run in note["labelRuns"]])
                if target is None or text in seen: continue   # the same sentence twice teaches nothing new
                seen.add(text)
                rows.append({"text": text, "context": note["sentences"][max(0, i - 4):i], "target": target, "weight": float(weight or 1)})
    return rows

gold = [json.loads(line) for line in open("data.jsonl")]
dev = [r for r in gold if r["set"] == "tuning"]
test = [r for r in gold if r["set"] == "holdout"]
train = silver_rows(args.silver)
if args.feedback:
    import sys; from pathlib import Path
    sys.path.insert(0, str(Path(__file__).parent)); from feedback_file import line_labels, read
    # A writer's meaning label replaces the teacher's soft target for that sentence. Role labels train the roles filter, and
    # the research labels (reported, concluded) are outside this model.
    corrected = {row["sentence"]: row["label"] for row in line_labels(read(args.feedback), "meaning") if row["label"] in INDEX}
    train = [r for r in train if r["text"] not in corrected]
    for text, label in corrected.items():
        target = np.zeros(len(LABELS), dtype=np.float32); target[INDEX[label]] = 1
        train.append({"text": text, "context": [], "target": target, "weight": args.feedback_weight})
    print(f"feedback: {len(corrected)} sentences the writer labelled, each weighted {args.feedback_weight:g}")
held_texts = {r["text"] for r in gold}
train = [r for r in train if r["text"] not in held_texts]      # nothing from the scored notes leaks into training
random.shuffle(train)
if args.limit: train = train[: args.limit]
print(f"train {len(train)} sentences, dev {len(dev)}, test {len(test)}; device {device}")

tokenizer = AutoTokenizer.from_pretrained(args.model)
def encode(rows):
    texts = [r["text"] for r in rows]
    if not args.context:
        return tokenizer(texts, padding=True, truncation=True, max_length=96, return_tensors="pt")
    before = [" ".join(r["context"][-args.context:]) for r in rows]
    return tokenizer(texts, before, padding=True, truncation="only_second", max_length=192, return_tensors="pt")

# ---- Model: a pretrained encoder with one new layer on top ----------------------------------

class Classifier(nn.Module):
    def __init__(self):
        super().__init__()
        # "eager" attention: Apple's GPU backend lacks the fused attention kernel with dropout that training uses.
        self.encoder = AutoModel.from_pretrained(args.model, attn_implementation="eager")
        self.head = nn.Linear(self.encoder.config.hidden_size, len(LABELS))
        self.dropout = nn.Dropout(0.1)
    def forward(self, batch):
        hidden = self.encoder(**batch).last_hidden_state
        mask = batch["attention_mask"].unsqueeze(-1).to(hidden.dtype)
        pooled = (hidden * mask).sum(1) / mask.sum(1)            # mean of the token vectors = one vector per sentence
        return self.head(self.dropout(pooled))

model = Classifier().to(device)
if args.probe:
    for weight in model.encoder.parameters(): weight.requires_grad = False
params = [w for w in model.parameters() if w.requires_grad]
print(f"{sum(w.numel() for w in model.parameters()) / 1e6:.0f}M parameters, {sum(w.numel() for w in params) / 1e6:.2f}M being trained")

# ---- Scoring --------------------------------------------------------------------------------

@torch.no_grad()
def predict(rows):
    model.eval(); out = []
    for i in range(0, len(rows), 128):
        batch = {k: v.to(device) for k, v in encode(rows[i:i + 128]).items()}
        out.append(torch.softmax(model(batch).float(), -1).cpu().numpy())
    return np.concatenate(out)

def vote(runs):
    shared = [l for l in runs if l != "-" and runs.count(l) >= 2]
    return shared[0] if shared else next((l for l in ORDINARY if l in runs), "-")

def score(rows, probs):
    """alone: the student's own answer is one a reader would accept.
    vote: the gateway vote. settled: the vote, with the student choosing among the runs' answers on a split."""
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
    return alone, float(np.mean(votes)), float(np.mean(settled))

# ---- Training loop --------------------------------------------------------------------------

lr = 1e-3 if args.probe else args.lr                              # a fresh layer can take big steps; pretrained weights cannot
optimizer = torch.optim.AdamW(params, lr=lr, weight_decay=0.01)
steps = math.ceil(len(train) / args.batch) * args.epochs
warmup = int(0.1 * steps)
schedule = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda s: (s + 1) / warmup if s < warmup else max(0.0, (steps - s) / (steps - warmup)))

best = (-1, None, None)
started = time.time()
for epoch in range(args.epochs):
    model.train(); random.shuffle(train); total = 0.0
    for i in range(0, len(train), args.batch):
        rows = train[i:i + args.batch]
        batch = {k: v.to(device) for k, v in encode(rows).items()}
        target = torch.tensor(np.stack([r["target"] for r in rows]), device=device)
        # Cross-entropy against the teacher's distribution: the student is pushed toward
        # "two-thirds support, one-third claim" where the teacher split, not toward one hard answer.
        weight = torch.tensor([r["weight"] for r in rows], device=device)
        loss = (-(target * torch.log_softmax(model(batch).float(), -1)).sum(-1) * weight).sum() / weight.sum()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        optimizer.step(); schedule.step(); optimizer.zero_grad()
        total += loss.item() * len(rows)
    alone, v, settled = score(dev, predict(dev))
    print(f"epoch {epoch + 1}: train loss {total / len(train):.3f} | dev alone {alone:.1%}, vote {v:.1%}, vote settled by student {settled:.1%} | {time.time() - started:.0f}s")
    if alone > best[0]:
        best = (alone, epoch + 1, {k: w.detach().cpu().clone() for k, w in model.state_dict().items()})

model.load_state_dict(best[2])                                   # keep the epoch that did best on dev, not the last one
print(f"best epoch {best[1]} (dev alone {best[0]:.1%})")
if args.final:
    alone, v, settled = score(test, predict(test))
    print(f"TEST held-out: alone {alone:.1%}, vote {v:.1%}, vote settled by student {settled:.1%}")

model.to("cpu"); device = "cpu"; predict(dev[:1])
started = time.time()
for r in dev[:100]: predict([r])
print(f"speed on CPU: {(time.time() - started) * 10:.1f} ms per sentence, one at a time")
if args.save:
    torch.save(best[2], args.save + ".pt")
    device = "mps" if torch.backends.mps.is_available() else "cpu"; model.to(device)
    np.save(args.save + ".dev.npy", predict(dev)); np.save(args.save + ".test.npy", predict(test))
