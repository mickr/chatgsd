"""Train the local encoder on what people marked, and score documents with it.
  venv/bin/python <repo>/evals/reading-lens/distil/weight_human.py split <all windows> <dev windows> <split.json>
  venv/bin/python <repo>/evals/reading-lens/distil/weight_human.py train <all windows> <split.json> <out prefix> [--context N] [--reader] [--brief <minutes folder>] [--epochs 3] [--start runs/A-2.pt] [--seed 0] [--no-final] [--folds N] [--extra <folder>...] [--speakers] [--encoder <name>] [--density] [--summary <minutes folder> | human:<AMI root>]
  venv/bin/python <repo>/evals/reading-lens/distil/weight_human.py score <out prefix> <folder> <scores.json> [--context N]
(from the data folder). Windows are what public_sets.py writes: {file, group, sentences, human}.

split  Fixes the three piles by project team (a meeting's name without its last letter), so a team's meetings
       never sit in two piles: `test` teams are held out of everything, the rest are dealt into four folds.
       Teams with a dev window never go to test.
train  Cross-fitting. Four copies each train on three folds and score the fourth, so every window outside the
       test teams is scored by a copy that never saw its team: <prefix>.oof.json. A fifth copy trains on all
       four folds and scores the test teams: <prefix>.test.json, and is saved as <prefix>.pt.
score  Loads <prefix>.pt and scores any folder of documents.
       --no-final skips the fifth copy, for trying an idea on dev before paying for the test copy, and
       --folds N trains only the first N of the four, scoring that share of the windows; --folds 0 trains
       only the fifth copy, for a design whose left-out scores already exist.
       --extra adds folders of marked documents from elsewhere to what every copy learns from.
--context N gives the encoder the N sentences before each one as a first segment, so it can tell an answer
from the question it answers. --reader puts a small recurrent layer over a document's sentence vectors, read in
both directions, so a sentence is scored knowing what stretch of the document it sits in; one training step is
then one whole document. --brief gives the encoder, as the first segment, the text of the remote minutes items
(minutes.mjs) that cite the sentence, so the local model judges what the remote model claims the line says.
--density (with --reader) also has the reader say what share of the document people marked, learned as a second
target, and adds that estimate to every sentence's score: the same sentence is marked far more often in a stretch
where much is marked than in one where little is.
--summary (with --reader) gives the model a summary of the document to weigh each sentence against: every sentence
attends over the summary's sentences, encoded by the same encoder, so the cost per sentence stays what it was. The
summary is the remote minutes' items (minutes.mjs), or with human:<AMI root> the summary a person wrote for the
meeting, which says how well the idea could work if the remote summary were as good as a person's.
--speakers writes who said each sentence before it, where the documents say (`speakers`), so turns are visible.
Scores are logits; a file maps each document to its sentences' scores."""
import argparse, json, random, sys
from pathlib import Path
import numpy as np, torch
from torch import nn
from sklearn.metrics import average_precision_score
from transformers import AutoModel, AutoTokenizer

BASE, FOLDS, TEST_TEAMS, TEST_MEETINGS_PER_TEAM, SEED = "BAAI/bge-small-en-v1.5", 4, 8, 2, 0
BATCH, MARKS_PER_DOCUMENT, READER_WIDTH, PAIRED_WORDS, MAX_SUMMARY = 32, 3, 128, 60, 40

def documents(folder):
    return [json.loads(path.read_text()) for path in sorted(Path(folder).glob("*.json"))]

team = lambda doc: doc["group"][:-1]

if sys.argv[1] == "split":
    everything, dev, out = documents(sys.argv[2]), documents(sys.argv[3]), Path(sys.argv[4])
    rng, dev_teams = random.Random(SEED), {team(doc) for doc in dev}
    teams = sorted({team(doc) for doc in everything})
    test_teams = sorted(rng.sample([t for t in teams if t not in dev_teams], TEST_TEAMS))
    rest = [t for t in teams if t not in test_teams]; rng.shuffle(rest)
    meetings = lambda t: sorted({doc["group"] for doc in everything if team(doc) == t})
    picked = {t: sorted(rng.sample(meetings(t), TEST_MEETINGS_PER_TEAM)) for t in test_teams}
    out.write_text(json.dumps({"folds": {t: i % FOLDS for i, t in enumerate(rest)}, "test_teams": test_teams,
                               "test": sorted(m for chosen in picked.values() for m in chosen),          # the meetings the final number is read on
                               "reserve": sorted(m for t in test_teams for m in meetings(t) if m not in picked[t]),   # untouched, for a second read if one is needed
                               "dev": sorted({doc["group"] for doc in dev})}, indent=1))
    print(f"{len(teams)} teams: {len(test_teams)} held out for the test, {len(rest)} dealt into {FOLDS} folds")
    raise SystemExit

p = argparse.ArgumentParser()
p.add_argument("mode"); p.add_argument("a"); p.add_argument("b"); p.add_argument("c")
p.add_argument("--context", type=int, default=0); p.add_argument("--epochs", type=int, default=3)
p.add_argument("--lr", type=float, default=2e-5); p.add_argument("--start", default="base"); p.add_argument("--seed", type=int, default=0)
p.add_argument("--max-tokens", type=int, default=0); p.add_argument("--reader", action="store_true"); p.add_argument("--no-final", action="store_true")
p.add_argument("--brief", default=""); p.add_argument("--folds", type=int, default=FOLDS); p.add_argument("--extra", nargs="*", default=[])
p.add_argument("--speakers", action="store_true"); p.add_argument("--encoder", default=BASE); p.add_argument("--density", action="store_true"); p.add_argument("--summary", default="")
args = p.parse_args()
paired = bool(args.context or args.brief)
max_tokens = args.max_tokens or (192 if paired else 96)
device = "mps" if torch.backends.mps.is_available() else "cpu"
tokenizer = AutoTokenizer.from_pretrained(args.encoder)
if args.context: tokenizer.truncation_side = "left"   # when the pair is too long, lose the oldest context, never the sentence

def summary_of(doc):
    """The sentences of the document's summary: a person's for the whole meeting, or the remote minutes' items."""
    if args.summary.startswith("human:"):
        import xml.etree.ElementTree as ET
        root = ET.parse(Path(args.summary[6:]) / "abstractive" / f"{doc['group']}.abssumm.xml").getroot()
        return [f"{section.tag.rstrip('s')}: {' '.join((sentence.text or '').split())}" for section in root for sentence in section if (sentence.text or "").strip()]
    return [f"{item['kind']}: {item['text']}" for item in json.loads((Path(args.summary) / f"{doc['file']}.json").read_text())["items"]]

summaries = {}

def claims(doc):
    """Per sentence, what the remote minutes say it carries: the items citing it, as text."""
    said = [[] for _ in doc["sentences"]]
    for item in json.loads((Path(args.brief) / f"{doc['file']}.json").read_text())["items"]:
        for line in sorted(set(item["lines"])): said[line - 1].append(f"{item['kind']}: {item['text']}")
    return [" ".join(parts) for parts in said]

def rows(docs):
    """One row per sentence: (text before it, the sentence, its mark, its document)."""
    out = []
    for doc in docs:
        if args.summary: summaries[doc["file"]] = summary_of(doc)[:MAX_SUMMARY]
        said = claims(doc) if args.brief else [""] * len(doc["sentences"])
        who = doc.get("speakers") if args.speakers else None
        for i, sentence in enumerate(doc["sentences"]):
            if who: sentence = f"{who[i]}: {sentence}"
            before = " ".join(doc["sentences"][max(0, i - args.context):i])
            out.append((" | ".join(part for part in (said[i], before) if part), sentence, doc.get("human", [False] * len(doc["sentences"]))[i], doc["file"]))
    return out

class Weigher(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = AutoModel.from_pretrained(args.encoder, attn_implementation="eager", add_pooling_layer=False)
        if args.start != "base":
            state = torch.load(args.start, map_location="cpu")
            self.encoder.load_state_dict({k.removeprefix("encoder."): v for k, v in state.items() if k.startswith("encoder.")}, strict=False)
        width = self.encoder.config.hidden_size
        self.reader = nn.GRU(width, READER_WIDTH, batch_first=True, bidirectional=True) if args.reader else None
        self.attend = nn.MultiheadAttention(width, 4, batch_first=True) if args.summary else None
        self.head = nn.Linear(width + (2 * READER_WIDTH if args.reader else 0) + (width + 1 if args.summary else 0), 1)
        self.density = nn.Linear(2 * READER_WIDTH, 1) if args.density else None
        self.density_weight = nn.Parameter(torch.ones(1)) if args.density else None
        self.estimate = None                    # the last document's density logit, for the second loss
    def pooled(self, texts):
        encoded = tokenizer(texts, padding=True, truncation=True, max_length=96, return_tensors="pt").to(device)
        hidden = self.encoder(**encoded).last_hidden_state
        mask = encoded["attention_mask"].unsqueeze(-1).to(hidden.dtype)
        return (hidden * mask).sum(1) / mask.sum(1)
    def against_summary(self, lines, name):
        """For each line: what it finds in the summary, and how close its nearest summary sentence is."""
        if not summaries.get(name): return torch.zeros(len(lines), lines.shape[1] + 1, device=device)
        summary = self.pooled(summaries[name])
        found = self.attend(lines.unsqueeze(0), summary.unsqueeze(0), summary.unsqueeze(0))[0].squeeze(0)
        nearest = (nn.functional.normalize(lines, dim=1) @ nn.functional.normalize(summary, dim=1).T).max(1).values
        return torch.cat([found, nearest.unsqueeze(1)], dim=1)
    def forward(self, batch):
        before, sentences = [row[0] for row in batch], [row[1] for row in batch]
        if paired: sentences = [" ".join(sentence.split()[:PAIRED_WORDS]) for sentence in sentences]   # so only the first segment ever needs cutting
        encoded = tokenizer(before, sentences, padding=True, truncation="only_first", max_length=max_tokens, return_tensors="pt") if paired else tokenizer(sentences, padding=True, truncation=True, max_length=max_tokens, return_tensors="pt")
        encoded = encoded.to(device)
        hidden = self.encoder(**encoded).last_hidden_state
        mask = encoded["attention_mask"].unsqueeze(-1).to(hidden.dtype)
        if paired: mask = mask * encoded["token_type_ids"].unsqueeze(-1).to(hidden.dtype)   # pool over the sentence, which has read its context
        pooled = (hidden * mask).sum(1) / mask.sum(1).clamp(min=1)
        if self.reader is None: return self.head(pooled).squeeze(-1)
        read = self.reader(pooled.unsqueeze(0))[0].squeeze(0)                 # the batch is one document, in order
        parts = [pooled, read] + ([self.against_summary(pooled, batch[0][3])] if self.attend is not None else [])
        scores = self.head(torch.cat(parts, dim=1)).squeeze(-1)
        if self.density is None: return scores
        self.estimate = self.density(read.mean(0)).squeeze(-1)
        return scores + self.density_weight * self.estimate

def batches(data, size):
    """Index lists to run together: whole documents in order for the reader, otherwise `size` rows at a time."""
    if not args.reader: return [list(range(start, min(start + size, len(data)))) for start in range(0, len(data), size)]
    groups = {}
    for i, row in enumerate(data): groups.setdefault(row[3], []).append(i)
    return list(groups.values())

def predict(model, data):
    model.eval(); out = np.zeros(len(data), np.float32)
    order = list(range(len(data))) if args.reader else sorted(range(len(data)), key=lambda i: len(data[i][0]) + len(data[i][1]))
    with torch.no_grad():
        for group in batches(data, 128):
            index = [order[i] for i in group]
            out[index] = model([data[i] for i in index]).float().cpu().numpy()
    return out

def fit(train_rows, seed):
    random.seed(seed); torch.manual_seed(seed)
    model = Weigher().to(device)
    new_parts = [q for name, q in model.named_parameters() if not name.startswith("encoder.")]
    optimiser = torch.optim.AdamW([{"params": model.encoder.parameters(), "lr": args.lr}, {"params": new_parts, "lr": 1e-3}], weight_decay=0.01)
    if not args.reader: random.shuffle(train_rows)
    groups = [g for g in batches(train_rows, BATCH) if args.reader or len(g) == BATCH]
    steps = args.epochs * len(groups)
    schedule = torch.optim.lr_scheduler.LambdaLR(optimiser, lambda step: min(1.0, (step + 1) / (0.1 * steps)) * max(0.0, 1 - step / steps))
    for epoch in range(args.epochs):
        model.train(); random.shuffle(groups); total = 0.0
        for group in groups:
            batch = [train_rows[i] for i in group]
            target = torch.tensor([float(row[2]) for row in batch], device=device)
            loss = nn.functional.binary_cross_entropy_with_logits(model(batch).float(), target)
            if args.density: loss = loss + nn.functional.binary_cross_entropy_with_logits(model.estimate.float(), target.mean())
            optimiser.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 1.0); optimiser.step(); schedule.step()
            total += loss.item()
        print(f"    epoch {epoch + 1}: train loss {total / len(groups):.3f}", flush=True)
    return model

def by_document(data, scores):
    out = {}
    for (_, _, _, name), value in zip(data, scores): out.setdefault(name, []).append(round(float(value), 4))
    return out

def top_marks(data, scores):
    """Of the highest-scored sentences, three a document on average, the share people marked."""
    marked = np.array([row[2] for row in data]); count = MARKS_PER_DOCUMENT * len({row[3] for row in data})
    return marked[np.argsort(-scores)[:count]].mean()

if args.mode == "score":
    model = Weigher().to(device); model.load_state_dict(torch.load(args.a + ".pt", map_location=device))
    data = rows(documents(args.b))
    Path(args.c).write_text(json.dumps(by_document(data, predict(model, data))))
    raise SystemExit

everything, split, prefix = documents(args.a), json.loads(Path(args.b).read_text()), args.c
print(f"summary {args.summary or 'off'}, density {'on' if args.density else 'off'}, speakers {'on' if args.speakers else 'off'}, encoder {args.encoder}, extra {len(args.extra)}, context {args.context}, brief {'on' if args.brief else 'off'}, reader {'on' if args.reader else 'off'}, {max_tokens} tokens, start {args.start}, {args.epochs} epochs, device {device}")
inside = [doc for doc in everything if team(doc) in split["folds"]]
extra = [doc for folder in args.extra for doc in documents(folder)]
held_out, scored, marks = {}, [], []
for fold in range(args.folds):
    train_rows = rows([doc for doc in inside if split["folds"][team(doc)] != fold] + extra)
    left_out = rows([doc for doc in inside if split["folds"][team(doc)] == fold])
    print(f"  fold {fold + 1}: {len(train_rows)} sentences to learn from, {len(left_out)} to score", flush=True)
    scores = predict(fit(train_rows, args.seed), left_out)
    held_out.update(by_document(left_out, scores)); scored.append(scores); marks += left_out
if args.folds:
    scores = np.concatenate(scored); marked = np.array([row[2] for row in marks])
    Path(prefix + ".oof.json").write_text(json.dumps(held_out))
    print(f"left-out windows, {len(marks)} sentences: average precision {average_precision_score(marked, scores):.3f}; of the top {MARKS_PER_DOCUMENT} a window, people marked {top_marks(marks, scores):.1%}; plain accuracy {((scores > 0) == marked).mean():.1%} (marking nothing: {1 - marked.mean():.1%})")
if args.no_final: raise SystemExit
model = fit(rows(inside + extra), args.seed)
torch.save({k: v.detach().cpu() for k, v in model.state_dict().items()}, prefix + ".pt")
test_rows = rows([doc for doc in everything if team(doc) in split["test_teams"]])
Path(prefix + ".test.json").write_text(json.dumps(by_document(test_rows, predict(model, test_rows))))   # written, not scored: the test is read by weight_blend.py, once
print(f"saved {prefix}.pt and its scores for {len(test_rows)} test sentences")
