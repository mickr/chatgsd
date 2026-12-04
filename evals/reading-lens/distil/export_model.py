"""Package one trained student for the app.
  venv/bin/python <repo>/evals/reading-lens/distil/export_model.py runs/A-2.pt <out folder> <version> <corpus folder> [--solid 0.9] [--check]   (from the data folder)
Writes what the app's installer expects, and one archive of it:
  model.safetensors  the encoder under BERT's own tensor names and the linear head as classifier.*, in half precision,
                     with the public model's word table put back (see below)
  config.json        the encoder's shape
  tokenizer.json     the tokenizer with truncation and padding saved in it, so the app tokenizes exactly as training did
  labels.json        class order, token limit, and the confidence cut-offs the app uses when this model labels alone
  parity.json        sentences and the probabilities this model gives them, for checking another runtime against PyTorch
The parity sentences come from the corpus folder, which must hold nothing private: they travel with the model.

Why the word table is replaced: it has one row per word piece, and training only moves the rows of word pieces
that occur in the training notes. Subtracting the public model from a trained one therefore lists exactly the
words in those notes. Every other layer is moved by every sentence, so nothing per-word is left once the table
is the public one. --check says what the swap and the rounding cost on the keyed sentences."""
import gzip, hashlib, json, re, sys, tarfile
from pathlib import Path
import numpy as np, torch
from safetensors.torch import save_file
from transformers import AutoConfig, AutoModel, AutoTokenizer

BASE = "BAAI/bge-small-en-v1.5"
LABELS = ["support", "recommendation", "claim", "commitment", "assumption", "hedge", "question", "padding", "-"]
MAX_TOKENS = 96
# Confidence cut-offs for when the model labels alone, chosen on the tuning notes for the copy being exported.
DOTTED_AT = 0.5
SOLID_AT = float(sys.argv[sys.argv.index("--solid") + 1]) if "--solid" in sys.argv else 0.9
PARITY_SENTENCES = 40
EDGE_CASES = ["Ok.", "Why?", "Ship it on the 14th — 3× faster, café-tested ✅", "word " * 200]

weights_path, out, version, corpus = sys.argv[1], Path(sys.argv[2]), sys.argv[3], Path(sys.argv[4])
out.mkdir(parents=True, exist_ok=True)
state = torch.load(weights_path, map_location="cpu")

# Half precision halves the download. The reference numbers below are computed from the rounded weights,
# so another runtime that loads this file is compared against exactly what it was given.
WORD_TABLE = "encoder.embeddings.word_embeddings.weight"
state[WORD_TABLE] = AutoModel.from_pretrained(BASE).state_dict()[WORD_TABLE.removeprefix("encoder.")]
rounded = {k: v.half().float() for k, v in state.items() if v.is_floating_point()}
encoder_state = {k.removeprefix("encoder."): v for k, v in rounded.items() if k.startswith("encoder.") and ".pooler." not in k and not k.startswith("encoder.pooler.")}
tensors = {k: v.half() for k, v in encoder_state.items()}
tensors["classifier.weight"], tensors["classifier.bias"] = rounded["head.weight"].half(), rounded["head.bias"].half()
save_file(tensors, out / "model.safetensors")

AutoConfig.from_pretrained(BASE).to_json_file(out / "config.json")
tokenizer = AutoTokenizer.from_pretrained(BASE)
tokenizer.backend_tokenizer.enable_truncation(max_length=MAX_TOKENS)
tokenizer.backend_tokenizer.enable_padding(pad_id=tokenizer.pad_token_id, pad_token=tokenizer.pad_token)
tokenizer.backend_tokenizer.save(str(out / "tokenizer.json"))
(out / "labels.json").write_text(json.dumps({"version": version, "labels": LABELS, "max_tokens": MAX_TOKENS, "solid_at": SOLID_AT, "dotted_at": DOTTED_AT}, indent=2) + "\n")

encoder = AutoModel.from_pretrained(BASE, attn_implementation="eager", add_pooling_layer=False)
encoder.load_state_dict(encoder_state, strict=False)
encoder.eval()

@torch.no_grad()
def probabilities(texts, batch_size=16):
    rows = []
    for start in range(0, len(texts), batch_size):
        batch = tokenizer(texts[start:start + batch_size], padding=True, truncation=True, max_length=MAX_TOKENS, return_tensors="pt")
        hidden = encoder(**batch).last_hidden_state
        mask = batch["attention_mask"].unsqueeze(-1).to(hidden.dtype)
        pooled = (hidden * mask).sum(1) / mask.sum(1)
        rows.append(torch.softmax(pooled @ rounded["head.weight"].T + rounded["head.bias"], -1).numpy())
    return np.concatenate(rows)

lines = [line.strip() for path in sorted(corpus.glob("*.md")) for line in path.read_text().splitlines()]
sentences = [s.strip() for line in lines if line and not line.startswith(("#", "|", "```")) for s in re.split(r"(?<=[.?!])\s+", re.sub(r"^[-*\d.]+\s+", "", line)) if len(s.strip()) > 12]
step = max(1, len(sentences) // PARITY_SENTENCES)
parity = EDGE_CASES + sentences[::step][:PARITY_SENTENCES]
(out / "parity.json").write_text(json.dumps({"batch_size": 16, "rows": [{"text": t, "probabilities": [round(float(x), 6) for x in p]} for t, p in zip(parity, probabilities(parity))]}, indent=1) + "\n")

if "--check" in sys.argv:   # how far half precision moved the answers on the keyed sentences: totals only
    gold = [json.loads(line) for line in open("data.jsonl")]
    for split, name in (("dev", "tuning"), ("test", "holdout")):
        full = np.load(weights_path.removesuffix(".pt") + f".{split}.npy")
        half = probabilities([r["text"] for r in gold if r["set"] == name])
        np.save(out.parent / f"shipped.{split}.npy", half)   # score with ensemble.py, as any other copy
        print(f"{split}: largest probability change {np.abs(full - half).max():.4f}, top label changed on {(full.argmax(1) != half.argmax(1)).sum()} of {len(full)}")

FILES = ["model.safetensors", "config.json", "tokenizer.json", "labels.json", "parity.json"]
archive = out.parent / f"lens-labeller-{version}.tar.gz"
with open(archive, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as zipped, tarfile.open(fileobj=zipped, mode="w") as tar:
    for name in FILES:   # no timestamps or owners, so the same weights always give the same archive and checksum
        info = tar.gettarinfo(out / name, arcname=name)
        info.uid = info.gid = 0; info.uname = info.gname = ""; info.mtime = 0
        with open(out / name, "rb") as handle: tar.addfile(info, handle)
digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
for name in FILES: print(f"{digest(out / name)}  {(out / name).stat().st_size:>10}  {name}")
print(f"{digest(archive)}  {archive.stat().st_size:>10}  {archive.name}")
