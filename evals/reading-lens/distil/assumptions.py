"""Fit the local-only assumption correction, or score it without any training data."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

import numpy as np
from safetensors.torch import load_file
from scipy.optimize import minimize
from scipy.sparse import csr_matrix
from scipy.special import expit, softmax
from tokenizers import Tokenizer
import torch
from transformers import BertConfig, BertModel

HERE = Path(__file__).resolve().parent
HEAD = HERE.parents[2] / "src-tauri/src/agent/lens_model/assumption.json"
BASE = "f00df966d4b810178e2d2aaa4ec61b46ac4dd78c1039aeaba0c079a2c7f62baa"
TOKENIZER = "1856c502772b55bb5c454079dbc67eeed25f88f6f13a8ee3368c6166cee07dc0"
SYNTHETIC = "04b63566fc7268320e44c0a855b881aeec719a2f3d4e6ba3a45f3263d7d2872b"


def examples(filename):
    return [line.split("\t", 1) for line in (HERE / filename).read_text().splitlines() if line]


class Encoder:
    def __init__(self, folder):
        path = folder / "model.safetensors"
        with path.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != BASE:
                raise ValueError("Expected the shipped reading lens v1 checkpoint")
        tokenizer = (folder / "tokenizer.json").read_bytes()
        if hashlib.sha256(tokenizer).hexdigest() != TOKENIZER:
            raise ValueError("The correction uses the v1 vocabulary")
        self.tokenizer = Tokenizer.from_buffer(tokenizer)
        config = BertConfig.from_json_file(folder / "config.json")
        config._attn_implementation = "eager"
        self.model = BertModel(config, add_pooling_layer=False)
        weights = load_file(path)
        self.weight = weights.pop("classifier.weight").float()
        self.bias = weights.pop("classifier.bias").float()
        self.model.load_state_dict(weights)
        self.model.eval()
        self.labels = json.loads((folder / "labels.json").read_text())["labels"]
        self.index = self.labels.index("assumption")

    def pieces(self, sentences):
        # Count each piece once. Repeating a word cannot amplify its weight.
        return [set(self.tokenizer.encode(s, add_special_tokens=False).ids) - {0} for s in sentences]

    @torch.inference_mode()
    def features(self, sentences):
        # Match the original mean pooling. Only the correction uses the first word piece.
        results = []
        order = sorted(range(len(sentences)), key=lambda i: len(sentences[i]))
        for start in range(0, len(order), 64):
            batch = self.tokenizer.encode_batch([sentences[i] for i in order[start:start + 64]])
            ids = torch.tensor([e.ids for e in batch])
            mask = torch.tensor([e.attention_mask for e in batch])
            hidden = self.model(input_ids=ids, attention_mask=mask).last_hidden_state
            m = mask.unsqueeze(-1)
            pooled = (hidden * m).sum(1) / m.sum(1)
            logits = pooled @ self.weight.T + self.bias
            results.append(torch.cat([logits, hidden[:, 1]], dim=1).numpy())
        features = np.concatenate(results)[np.argsort(order)].astype(np.float64)
        return features[:, :len(self.labels)], features[:, len(self.labels):]


def piece_matrix(rows, vocabulary):
    index = {token: i for i, token in enumerate(vocabulary)}
    coords = [(i, index[token]) for i, pieces in enumerate(rows) for token in pieces if token in index]
    return csr_matrix((np.ones(len(coords)), tuple(zip(*coords))), shape=(len(rows), len(index)))


def fit(model, folder, validate=False):
    # Preserve the old distribution on the previously generated synthetic notes.
    # Require their exact fingerprint so a folder of private notes cannot be substituted.
    notes = [json.loads(path.read_text()) for path in sorted(folder.glob("*.json"))]
    anchors = [s for note in notes for s in note["sentences"]]
    if hashlib.sha256("\0".join(anchors).encode()).hexdigest() != SYNTHETIC:
        raise ValueError("The original synthetic reading-lens corpus is required to refit")
    labels, sentences = zip(*examples("assumptions-train.tsv"))
    # Select the vocabulary only from the invented examples in this repository.
    pieces = model.pieces(sentences)
    frequency = Counter(token for row in pieces for token in row)
    vocabulary = sorted(token for token, count in frequency.items() if count >= 2)
    tokens = piece_matrix(model.pieces(anchors) + pieces, vocabulary)
    logits, x = [np.vstack(blocks) for blocks in zip(model.features(anchors), model.features(sentences))]
    p = softmax(logits, axis=1)[:, model.index]
    prior = np.log(p) - np.log1p(-p)
    target = np.r_[p[:len(anchors)], np.array(labels) == "assumption"]

    def train(keep):
        weight = np.r_[keep.astype(float), np.full(len(labels), 12.0)]

        def objective(w):
            dense, sparse = w[:x.shape[1]], w[x.shape[1]:]
            z = prior + x @ dense + tokens @ sparse
            residual = weight * (expit(z) - target)
            penalty = 5 * dense @ dense + 0.15 * sparse @ sparse
            gradient = np.r_[x.T @ residual + 10 * dense, tokens.T @ residual + 0.3 * sparse]
            return np.sum(weight * (np.logaddexp(0, z) - target * z)) + penalty, gradient

        result = minimize(objective, np.zeros(x.shape[1] + len(vocabulary)), jac=True,
                          method="L-BFGS-B", options={"ftol": 1e-9, "maxiter": 800})
        if not result.success:
            raise RuntimeError(result.message)
        return result.x[:x.shape[1]].astype(np.float32), result.x[x.shape[1]:].astype(np.float32)

    if validate:
        # Prior teacher votes are for comparison only. Hold out complete notes.
        fold = np.array([i % 5 for i, note in enumerate(notes) for _ in note["sentences"]])
        votes = np.array([sum(run[i] == "assumption" for run in note["labelRuns"])
                          for note in notes for i in range(len(note["sentences"]))])
        uncertain = softmax(logits[:len(anchors)], 1).max(1) < 0.8
        predicted = np.zeros(len(anchors))
        for i in range(5):
            dense, sparse = train(fold != i)
            rows = np.where(fold == i)[0]
            predicted[rows] = expit(prior[rows] + x[rows] @ dense + tokens[rows] @ sparse)
        added = (predicted >= 0.8) & uncertain
        print("Agreement with earlier synthetic votes on added marks", (added & (votes >= 2)).sum(), "/", added.sum())

    dense, sparse = train(np.ones(len(anchors), dtype=bool))
    return {"base_sha256": BASE, "tokenizer_sha256": TOKENIZER,
            "train_sha256": hashlib.sha256((HERE / "assumptions-train.tsv").read_bytes()).hexdigest(),
            "weight": dense.tolist(), "pieces": list(zip(vocabulary, sparse.tolist()))}


def evaluate(model, head, filename):
    labels, sentences = zip(*examples(filename))
    print(filename)
    logits, x = model.features(sentences)
    p = softmax(logits, 1)
    weights = dict(head["pieces"])
    shifts = [sum(weights.get(token, 0) for token in pieces) for pieces in model.pieces(sentences)]
    logits[:, model.index] += x @ np.asarray(head["weight"]) + shifts
    q = softmax(logits, 1)
    use = (p.max(1) < 0.8) & (q[:, model.index] >= 0.8)
    expected = np.array([model.labels.index(label) for label in labels])
    for name, scores in [("original", p), ("local", np.where(use[:, None], q, p))]:
        correct = scores.argmax(1) == expected
        solid = scores.max(1) >= 0.8
        assumptions = solid & (scores.argmax(1) == model.index)
        print(name, "top", correct.sum(), "/", len(scores), "solid", (correct & solid).sum(), "/", solid.sum(),
              "solid assumptions", (correct & assumptions).sum(), "/", assumptions.sum(),
              "out of", (expected == model.index).sum(), "assumptions")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, type=Path)
    parser.add_argument("--fit", type=Path, metavar="SILVER_SYNTH", help="Regenerate the bundled head")
    parser.add_argument("--validate", action="store_true", help="Also run five-fold validation while fitting")
    args = parser.parse_args()
    if args.validate and not args.fit:
        parser.error("--validate requires --fit")
    torch.set_num_threads(6)
    model = Encoder(args.model)
    if args.fit:
        HEAD.write_text(json.dumps(fit(model, args.fit, args.validate)) + "\n")
    head = json.loads(HEAD.read_text())
    if head["base_sha256"] != BASE or head["tokenizer_sha256"] != TOKENIZER:
        raise ValueError("Mismatched head")
    evaluate(model, head, "security-labels.tsv")
    if not args.fit:
        evaluate(model, head, "security-holdout.tsv")
        evaluate(model, head, "security-final.tsv")


if __name__ == "__main__":
    main()
