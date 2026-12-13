"""Fit a small evidence head and evaluate pinned, local NLI checkpoints on invented examples."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from gates import LABELS

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

import numpy as np
from scipy.optimize import minimize
from scipy.special import logsumexp, softmax
import torch
from tokenizers import Tokenizer
from transformers import AutoModelForSequenceClassification

HERE = Path(__file__).resolve().parent
APP = HERE.parents[1] / "src-tauri/src/agent/evidence"
MODELS = {**json.loads((HERE / "models.json").read_text()), "large": json.loads((APP / "model.json").read_text())}
HASHES = {
    "final": "5426204e911bfcd149ab7c531e4eb2e29531e76ba7bbd6895cb4582522220fe7",
    "contrasts": "00f5f7e918a758d311c0476cd01c73caa3c5ef08e9ccc4814369daf7971365fd",
    "challenge": "16bb9f378a9b325c497f6e6c7b4817ec1c54cff71af8683f79915bac043c3854",
    "train": "a49d10695228a0e0dd5b7ea0f822703ec9e040aef0db380a510a3134ae56cc47",
    "tuning": "c8bc9658f6104ac818913d6a5c7cc66324b1d9fbd12e3a05dbf15422dc2cb1f9",
    "holdout": "3b6d214073bf43d1c4f62f856d9f61e076a6e771f1da0f80c7c1dd087cfb29ea",
}
TRAINING = {key: HASHES[key] for key in ("train", "contrasts")}
AGENT_HASHES = json.loads((HERE / "agent-splits.json").read_text())
AGENT_TRAINING = {**TRAINING, "agent-train": AGENT_HASHES["agent-train"]}
SUPPORT_MIN = 0.95
CONFLICT_MIN = 0.50


def examples(split):
    expected = {**HASHES, **AGENT_HASHES}[split]
    data = (HERE / f"{split}.jsonl").read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"{split} differs from the frozen split")
    return [json.loads(line) for line in data.splitlines()]


def check_files(folder, manifest, fetch):
    def verify(path, spec):
        with path.open("rb") as file:
            if path.stat().st_size != spec["bytes"] or hashlib.file_digest(file, "sha256").hexdigest() != spec["sha256"]:
                raise ValueError(f"Checksum mismatch in {path}")

    for name, spec in manifest["files"].items():
        path = folder / name
        if fetch and not path.exists():
            folder.mkdir(parents=True, exist_ok=True)
            url = f"https://huggingface.co/{manifest['repository']}/resolve/{manifest['revision']}/{name}"
            tmp = folder / (name + ".part")
            try:
                subprocess.run(["curl", "--proto", "=https", "-fsSL", "--retry", "2",
                                "-o", str(tmp), url], check=True)
                verify(tmp, spec)
                tmp.replace(path)
            finally:
                tmp.unlink(missing_ok=True)
        else:
            verify(path, spec)


class Local:
    def __init__(self, folder):
        self.model = AutoModelForSequenceClassification.from_pretrained(
            folder, local_files_only=True, use_safetensors=True, attn_implementation="eager"
        ).float().eval()
        labels = [self.model.config.id2label[i].lower() for i in range(3)]
        self.order = [labels.index(name) for name in ("entailment", "neutral", "contradiction")]
        self.tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
        self.tokenizer.no_truncation()
        self.tokenizer.enable_padding(pad_id=self.model.config.pad_token_id)

    def encode(self, rows, features=False):
        return self.encode_pairs(example_pairs(rows), features)

    @torch.inference_mode()
    def encode_pairs(self, pairs, features):
        outputs, hidden = [], []
        for i in range(0, len(pairs), 8):
            batch = self.tokenizer.encode_batch(pairs[i:i + 8])
            if max(len(item.ids) for item in batch) > 512:
                raise ValueError("Pair is too long, do not silently truncate evidence")
            ids = torch.tensor([item.ids for item in batch])
            mask = torch.tensor([item.attention_mask for item in batch])
            if features:
                states = self.model.deberta(input_ids=ids, attention_mask=mask).last_hidden_state
                hidden.append(states[:, 0].numpy())
                logits = self.model.classifier(self.model.pooler(states))
            else:
                logits = self.model(input_ids=ids, attention_mask=mask).logits
            outputs.append(logits.numpy()[:, self.order])
        return np.concatenate(outputs), np.concatenate(hidden) if features else None


def correction(logits, hidden, regularization, unknown_weight=1.5):
    # Keep the pretrained logits. Learn a regularized correction from the final CLS token.
    x = np.column_stack((hidden, np.ones(len(hidden))))
    labels = np.arange(len(x)) % len(LABELS)
    target = np.eye(3)[labels]
    weight = np.where(labels == 1, unknown_weight, 1.0)[:, None]

    def loss_and_gradient(flat):
        w = flat.reshape(-1, 3)
        z = logits + x @ w
        nll = logsumexp(z, axis=1, keepdims=True) - (target * z).sum(axis=1, keepdims=True)
        loss = (weight * nll).mean() + 0.5 * regularization * np.sum(w ** 2)
        grad = x.T @ (weight * (softmax(z, axis=1) - target)) / len(x) + regularization * w
        return loss, grad.ravel()

    result = minimize(loss_and_gradient, np.zeros(x.shape[1] * 3), jac=True, method="L-BFGS-B",
                      options={"gtol": 1e-8, "maxiter": 500})
    if not result.success:
        raise RuntimeError(result.message)
    return result.x.reshape(-1, 3).astype(np.float32)


def fit(model):
    training = examples("train")
    logits, hidden = model.encode(training + examples("contrasts"), features=True)
    n = len(training) * len(LABELS)
    general = correction(logits[:n], hidden[:n], 1.0)
    support = correction(logits, hidden, 0.0001)
    return make_head(general, support, TRAINING)


def make_head(general, support, training):
    head = np.column_stack((general, support))
    # Nine significant digits round-trip a float32.
    return {
        "revision": MODELS["large"]["revision"],
        "train_sha256": training,
        "weight": [[float(f"{x:.9g}") for x in row] for row in head[:-1].T],
        "bias": head[-1].tolist(),
        "support_min": SUPPORT_MIN,
        "conflict_min": CONFLICT_MIN,
    }


def apply_head(logits, hidden, head):
    if head["revision"] != MODELS["large"]["revision"] or head["train_sha256"] not in (TRAINING, AGENT_TRAINING):
        raise ValueError("Head does not match the model or training examples")
    if (head["support_min"], head["conflict_min"]) != (SUPPORT_MIN, CONFLICT_MIN):
        raise ValueError("App thresholds differ from the benchmark")
    delta = hidden @ np.asarray(head["weight"], np.float32).T + np.asarray(head["bias"], np.float32)
    if not np.isfinite(delta).all():
        raise ValueError("Non-finite correction")
    return softmax(logits + delta[:, :3], axis=1), softmax(logits + delta[:, 3:], axis=1)


def threshold(probabilities):
    return np.where(probabilities[:, 0] >= SUPPORT_MIN, 0,
                    np.where(probabilities[:, 2] >= CONFLICT_MIN, 2, 1))


def agreement(original, corrected, support):
    # Corrections can withdraw a categorical answer but never invent one.
    return np.where((original[:, 0] >= SUPPORT_MIN) & (corrected[:, 0] >= 0.5) & (support[:, 0] >= 0.5), 0,
                    np.where((original[:, 2] >= CONFLICT_MIN) & (corrected[:, 2] >= 0.5), 2, 1))


def example_pairs(rows):
    return [(row["passage"], row[label]) for row in rows for label in LABELS]


def paragraph_features(model, inputs, predictions, features=True):
    pairs, owners = [], []
    for i, (passage, claim) in enumerate(inputs):
        paragraphs = [p.strip() for p in re.split(r"\r?\n[ \t]*\r?\n", passage) if p.strip()]
        if len(paragraphs) > 8:
            raise ValueError("Too many paragraphs in evaluation pair")
        if predictions[i] == 1 or len(paragraphs) < 2:
            continue
        for paragraph in paragraphs:
            pairs.append((paragraph, claim))
            owners.append(i)
    if pairs:
        raw, hidden = model.encode_pairs(pairs, features)
        if not np.isfinite(raw).all():
            raise ValueError("Non-finite paragraph prediction")
        return raw, hidden, np.asarray(owners)


def apply_paragraphs(head, predictions, paragraphs):
    # Match the runtime guard against combining unrelated parts of a note.
    result = predictions.copy()
    if paragraphs is not None:
        raw, hidden, owners = paragraphs
        base = softmax(raw, axis=1)
        parts = threshold(base) if head is None else agreement(base, *apply_head(raw, hidden, head))
        for i in set(owners):
            votes = set(parts[owners == i]) - {1}
            if votes != {predictions[i]}:
                result[i] = 1
    return result


def check_paragraphs(model, head, rows, predictions):
    parts = paragraph_features(model, example_pairs(rows), predictions, head is not None)
    return apply_paragraphs(head, predictions, parts)


def metrics(rows, probabilities, **additional):
    if not np.isfinite(probabilities).all():
        raise ValueError("Non-finite prediction")
    y = np.arange(len(probabilities)) % 3
    top = probabilities.argmax(axis=1)
    gated = threshold(probabilities)
    kinds = np.repeat([row["kind"] for row in rows], 3)

    def score(pred, subset):
        matrix = np.bincount(3 * y[subset] + pred[subset], minlength=9).reshape(3, 3)
        return {
            "correct": int(matrix.trace()), "total": int(matrix.sum()),
            "false_support": int(matrix[1:, 0].sum()), "true_support": int(matrix[0, 0]),
            "false_conflict": int(matrix[:2, 2].sum()),
        }

    predictions = {"top": top, "gated": gated, **additional}
    return {key: {kind: score(pred, (kinds == kind) | (kind == "all"))
                  for kind in ("all", "design", "incident", "assurance")}
            for key, pred in predictions.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, required=True, help="Local directory outside the checkout")
    parser.add_argument("--fetch", action="store_true", help="Download missing pinned public weights via curl")
    parser.add_argument("--fit", action="store_true", help="Regenerate the app head and tuning parity fixture")
    parser.add_argument("--compare", action="store_true", help="Also run all three alternative checkpoints")
    parser.add_argument("--split", choices=["tuning", "holdout", "challenge", "final"], default="tuning")
    args = parser.parse_args()
    if args.fit and args.split != "tuning":
        parser.error("Fit on training data first, then run holdout separately with the frozen head.")
    torch.set_num_threads(6)
    rows = examples(args.split)
    report = {"split": args.split, "sha256": HASHES}
    for name in (MODELS if args.compare else ["large"]):
        folder = args.models / name
        check_files(folder, MODELS[name], args.fetch)
        model = Local(folder)
        logits, hidden = model.encode(rows, features=name == "large")
        report[name] = metrics(rows, softmax(logits, axis=1))
        if name == "large":
            path = APP / "head.json"
            if args.fit:
                head = fit(model)
                path.write_text(json.dumps(head, separators=(",", ":")) + "\n")
            head = json.loads(path.read_text())
            tuned, support = apply_head(logits, hidden, head)
            original = softmax(logits, axis=1)
            agreed = agreement(original, tuned, support)
            final = check_paragraphs(model, head, rows, agreed)
            # Compare with the same paragraph rule to isolate the contribution of fitting.
            unfitted = check_paragraphs(model, None, rows, threshold(original))
            report["large"] = metrics(rows, original, paragraphs=unfitted)
            report["adapted"] = metrics(rows, tuned, agreement=agreed, app=final)
            report["head_sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
            report["app_verdicts"] = {
                row["id"]: [LABELS[v] for v in answers] for row, answers in zip(rows, final.reshape(-1, 3))
            }
            if args.fit:
                lines = [json.dumps(row.tolist()) for row in np.column_stack((original, tuned, support))]
                (HERE / "parity.json").write_text("[\n" + ",\n".join(lines) + "\n]\n")
        del model
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
