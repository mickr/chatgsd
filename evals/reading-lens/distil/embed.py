"""Sentence vectors for every note in some folders, saved once so experiments on top of them take seconds.
  venv/bin/python <repo>/evals/reading-lens/distil/embed.py base|runs/A-2.pt <out.npz> <folder of note .json>...   (from the data folder)
Each note file holds {"sentences": [...]}; the output maps the note's file name to one row per sentence.
`base` is the public bge-small; a .pt is one of our trained label models, pooled exactly as the app pools it
(the mean of the token vectors), so whatever is built on these vectors could reuse the app's encoder pass."""
import glob, json, sys
import numpy as np, torch
from transformers import AutoModel, AutoTokenizer

BASE, MAX_TOKENS, BATCH = "BAAI/bge-small-en-v1.5", 96, 64
source, out, folders = sys.argv[1], sys.argv[2], sys.argv[3:]
device = "mps" if torch.backends.mps.is_available() else "cpu"
tokenizer = AutoTokenizer.from_pretrained(BASE)
encoder = AutoModel.from_pretrained(BASE, attn_implementation="eager", add_pooling_layer=False)
if source != "base":
    state = torch.load(source, map_location="cpu")
    encoder.load_state_dict({k.removeprefix("encoder."): v for k, v in state.items() if k.startswith("encoder.")}, strict=False)
encoder.to(device).eval()

@torch.no_grad()
def embed(texts):
    rows = []
    for start in range(0, len(texts), BATCH):
        batch = tokenizer(texts[start:start + BATCH], padding=True, truncation=True, max_length=MAX_TOKENS, return_tensors="pt").to(device)
        hidden = encoder(**batch).last_hidden_state
        mask = batch["attention_mask"].unsqueeze(-1).to(hidden.dtype)
        rows.append(((hidden * mask).sum(1) / mask.sum(1)).float().cpu().numpy())
    return np.concatenate(rows)

vectors = {}
for folder in folders:
    for path in sorted(glob.glob(f"{folder}/*.json")):
        note = json.load(open(path))
        vectors[note["file"]] = embed(note["sentences"])
np.savez_compressed(out, **vectors)
print(f"{len(vectors)} notes, {sum(len(v) for v in vectors.values())} sentences -> {out}")
