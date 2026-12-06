"""Fine-tune the encoder itself to say which sentences carry a note.
  venv/bin/python <repo>/evals/reading-lens/distil/weight_tune.py --train roles-real roles-synth --dev roles-tuning [--feedback <feedback.jsonl>] [--reader] [--start runs/A-2.pt] [--save weight/tuned]   (from the data folder)
weight.py trains small models on sentence vectors that never change. Here the vectors change too: the
loss flows back into the encoder, so it can learn to notice whatever makes a sentence carry weight.
  without --reader   each sentence is scored from its own vector and its place in the note
  with --reader      a small transformer reads the note's sentence vectors together before scoring,
                     and the encoder is trained through it
One step is one whole note. Scores are against the roles vote, as in weight.py.
--feedback adds the writer's thumbs on single lines, which the app keeps in {APP_DATA}/agent/lens/feedback.jsonl
(feedback_file.py reads it). The lines of one note with a thumb are one more step: each keeps the place it had in
its own note, and its target is the thumb, where a labelled note's targets are the teacher's. Not with --reader,
which has to see the whole note and the file holds only the lines that were rated.
--score <folder>... loads a saved model and writes its scores for other notes, for weight_marks.py to read."""
import argparse, glob, json, random, sys
from pathlib import Path
import numpy as np, torch
from torch import nn
from sklearn.metrics import average_precision_score
from transformers import AutoModel, AutoTokenizer

sys.path.insert(0, str(Path(__file__).resolve().parent))   # the scripts here run by path, often with -I
from feedback_file import line_verdicts, read

BASE, MAX_TOKENS, DRAWN = "BAAI/bge-small-en-v1.5", 96, {"main", "cornerstone", "key_fact"}
p = argparse.ArgumentParser()
p.add_argument("--train", nargs="+", required=True); p.add_argument("--dev", nargs="+", required=True)
p.add_argument("--reader", action="store_true"); p.add_argument("--start", default="base")
p.add_argument("--feedback", default="", help="the app's feedback.jsonl: the writer's thumbs on single lines join the training notes")
p.add_argument("--epochs", type=int, default=4); p.add_argument("--lr", type=float, default=2e-5)
p.add_argument("--seed", type=int, default=0); p.add_argument("--save", default="")
p.add_argument("--score", nargs="*", default=[], help="skip training: load <save>.pt and write its scores for these folders to <save>.<folder>.npy")
args = p.parse_args()
if args.feedback and args.reader: p.error("--feedback holds single lines, and --reader has to see whole notes.")
random.seed(args.seed); torch.manual_seed(args.seed)
device = "mps" if torch.backends.mps.is_available() else "cpu"
tokenizer = AutoTokenizer.from_pretrained(BASE)

def load(folders):
    notes = []
    for folder in folders:
        for path in sorted(glob.glob(f"{folder}/*.json")):
            note = json.load(open(path))
            drawn = np.array([[role in DRAWN for role in run] for run in note["roleRuns"]], dtype=np.float32)
            notes.append({"sentences": note["sentences"], "soft": torch.tensor(drawn.mean(0)), "vote": drawn[:3].sum(0) >= 2})
    return notes

def load_feedback(path):
    """The writer's thumbs as notes of their rated lines only: `place` is where each line stood in its own note, and the target is the thumb."""
    notes = {}
    for row in line_verdicts(read(path)): notes.setdefault(row["note"], []).append(row)
    return [{"sentences": [row["sentence"] for row in rows], "soft": torch.tensor([float(row["wanted"]) for row in rows]),
             "place": torch.tensor([row["place"] / max(row["size"] - 1, 1) for row in rows], dtype=torch.float32)} for rows in notes.values()]

class Weigher(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = AutoModel.from_pretrained(BASE, attn_implementation="eager", add_pooling_layer=False)
        if args.start != "base":
            state = torch.load(args.start, map_location="cpu")
            self.encoder.load_state_dict({k.removeprefix("encoder."): v for k, v in state.items() if k.startswith("encoder.")}, strict=False)
        width = self.encoder.config.hidden_size + 2
        self.reader = nn.TransformerEncoder(nn.TransformerEncoderLayer(width, 2, 512, dropout=0.1, batch_first=True), 2) if args.reader else None
        self.head = nn.Linear(width, 1)
    def forward(self, sentences, place=None):
        batch = tokenizer(sentences, padding=True, truncation=True, max_length=MAX_TOKENS, return_tensors="pt").to(device)
        hidden = self.encoder(**batch).last_hidden_state
        mask = batch["attention_mask"].unsqueeze(-1).to(hidden.dtype)
        pooled = (hidden * mask).sum(1) / mask.sum(1)
        place = (torch.arange(len(sentences)) / max(len(sentences) - 1, 1) if place is None else place).to(device).unsqueeze(1)
        rows = torch.cat([pooled, place, 1 - place], dim=1)
        if self.reader is not None: rows = self.reader(rows.unsqueeze(0)).squeeze(0)
        return self.head(rows).squeeze(-1)

def score(model, notes, rate):
    model.eval(); scores = []
    with torch.no_grad():
        for note in notes: scores.append(torch.sigmoid(model(note["sentences"])).float().cpu().numpy())
    votes = np.concatenate([note["vote"] for note in notes]); found, top3 = [], []
    for note, s in zip(notes, scores):
        order = np.argsort(-s); marks = np.zeros(len(s), bool); marks[order[: max(1, round(rate * len(s)))]] = True
        found.append(marks); top3.append(note["vote"][order[:3]].mean())
    found = np.concatenate(found); hit = (found & votes).sum(); precision, recall = hit / found.sum(), hit / votes.sum()
    return average_precision_score(votes, np.concatenate(scores)), 2 * precision * recall / max(precision + recall, 1e-9), float(np.mean(top3)), scores

train, dev = load(args.train), load(args.dev)
rate = float(np.concatenate([note["vote"] for note in train]).mean())
if args.feedback:
    rated = load_feedback(args.feedback); train += rated
    print(f"feedback: the writer's thumbs on {sum(len(note['sentences']) for note in rated)} lines of {len(rated)} notes")
model = Weigher().to(device)
if args.score:
    model.load_state_dict(torch.load(args.save + ".pt", map_location=device))
    for folder in args.score:
        np.save(f"{args.save}.{folder.strip('/').split('/')[-1]}.npy", np.concatenate(score(model, load([folder]), rate)[3]))
    raise SystemExit
new_parts = [q for name, q in model.named_parameters() if not name.startswith("encoder.")]
optimiser = torch.optim.AdamW([{"params": model.encoder.parameters(), "lr": args.lr}, {"params": new_parts, "lr": 1e-3}], weight_decay=0.01)
steps = args.epochs * len(train)
schedule = torch.optim.lr_scheduler.LambdaLR(optimiser, lambda step: min(1.0, (step + 1) / (0.1 * steps)) * max(0.0, 1 - step / steps))   # warm up, then decay to zero
print(f"train {len(train)} notes, dev {len(dev)}; reader {'on' if args.reader else 'off'}; start {args.start}; device {device}")
best = -1
for epoch in range(args.epochs):
    model.train(); random.shuffle(train); total = 0.0
    for note in train:
        loss = nn.functional.binary_cross_entropy_with_logits(model(note["sentences"], note.get("place")).float(), note["soft"].to(device))
        optimiser.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 1.0); optimiser.step(); schedule.step()
        total += loss.item()
    ap, f1, top3, scores = score(model, dev, rate)
    print(f"  epoch {epoch + 1}: train loss {total / len(train):.3f} | dev AP {ap:.2f}  F1@budget {f1:.2f}  P@3 {top3:.2f}", flush=True)
    if ap > best and args.save:
        best = ap
        torch.save({k: v.detach().cpu() for k, v in model.state_dict().items()}, args.save + ".pt")
        np.save(args.save + ".dev.npy", np.concatenate(scores))
