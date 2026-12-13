"""Fit candidates on invented records. The frozen regression cases never rank candidates."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

import numpy as np
from scipy.special import softmax

import evaluate as ev
from gates import LABELS, SELECT, REGRESSION, compare, rank, validate_splits


def candidates(model, training):
    # Encode training pairs once. Keep whole groups of three together.
    train, agent, contrasts = (training[name] for name in ("train", "agent-train", "contrasts"))
    logits, hidden = model.encode(train + agent + contrasts, features=True)
    end = len(train) * len(LABELS)
    extra = (len(train) + len(agent)) * len(LABELS)
    original = np.r_[:end, extra:len(logits)]
    general = {name: ev.correction(logits[:n], hidden[:n], penalty)
               for name, n, penalty in (("original", end, 1.0), ("weak", extra, 0.1),
                                        ("standard", extra, 1.0), ("strong", extra, 10.0))}

    def vetoes():
        # Keep the second correction independent, refit it on everything, or
        # learn a residual on the new cases. The residual folds into the same
        # three logits so the native model needs no additional inference.
        for weight in (1.5, 3.0, 6.0):
            prior = ev.correction(logits[original], hidden[original], 0.0001, weight)
            yield "original", 0.0001, weight, prior
            for penalty in (0.0001, 0.001, 0.01, 0.1):
                yield "joint", penalty, weight, ev.correction(logits, hidden, penalty, weight)
            x = hidden[end:extra]
            adjusted = logits[end:extra] + x @ prior[:-1] + prior[-1]
            for penalty in (0.01, 0.1, 1.0, 10.0):
                yield "residual", penalty, weight, prior + ev.correction(adjusted, x, penalty, weight)

    for method, penalty, weight, support in vetoes():
        for recipe, main in general.items():
            if method == "original" and recipe == "original":
                continue
            head = ev.make_head(main, support, ev.AGENT_TRAINING)
            head["recipe"] = {"general": recipe, "support": method, "penalty": penalty, "unknown_weight": weight}
            yield head


class Encoded:
    def __init__(self, model, rows):
        self.rows = rows
        self.logits, self.hidden = model.encode(rows, features=True)
        self.base = softmax(self.logits, axis=1)
        # The native decision requires the base cutoff. No head can turn a
        # base abstention into a categorical verdict, even on a paragraph.
        self.paragraphs = ev.paragraph_features(model, ev.example_pairs(rows), ev.threshold(self.base))

    def predict(self, head):
        tuned, support = ev.apply_head(self.logits, self.hidden, head)
        votes = ev.agreement(self.base, tuned, support)
        final = ev.apply_paragraphs(head, votes, self.paragraphs)
        return {r["id"]: [LABELS[x] for x in answers] for r, answers in zip(self.rows, final.reshape(-1, 3))}


def encode(model, rows, baseline):
    encoded = {name: Encoded(model, examples) for name, examples in rows.items()}
    return encoded, {name: x.predict(baseline) for name, x in encoded.items()}


def assess(encoded, before, head):
    after = {name: x.predict(head) for name, x in encoded.items()}
    scores = {name: compare(name, x.rows, before[name], after[name]) for name, x in encoded.items()}
    return scores, after


def select(model, splits, baseline):
    encoded, before = encode(model, {name: splits[name] for name in SELECT}, baseline)
    winner, best, trials = None, None, []
    for head in candidates(model, splits):
        scores, _ = assess(encoded, before, head)
        score = rank(scores, SELECT)
        trials.append({"recipe": head["recipe"], "rank": score,
                       "reasons": [r for s in scores.values() for r in s["reasons"]],
                       "scores": {k: v["candidate"]["all"] for k, v in scores.items()}})
        # Fixed recipe order settles exact ties without opening the test sets.
        if score is not None and (best is None or score > best):
            winner, best = head, score
    return winner, trials, encoded, before


def digest(data):
    return hashlib.sha256(data).hexdigest()


def serialize(head):
    return (json.dumps(head, separators=(",", ":"), allow_nan=False) + "\n").encode()


def verify_baseline(predictions, head_digest):
    for split, filename, hashes in (("final", "results.json", ev.HASHES),
                                    ("agent-test", "agent-results.json", ev.AGENT_HASHES)):
        reference = json.loads((ev.HERE / filename).read_text())
        if reference["head_sha256"] != head_digest or reference["sha256"] != hashes:
            raise ValueError(f"Stale model or dataset fingerprint in {filename}")
        if reference["app_verdicts"] != predictions[split]:
            raise ValueError(f"Shipped model disagrees with {filename}. Check the environment and weights.")


def verify_native(folder, model_dir, before, after, winner):
    print("Comparing every Python verdict with the Rust inference code…", flush=True)
    path = folder / "trial.json"
    path.write_text(json.dumps(dict(baseline=before, candidate=after, head=winner), allow_nan=False))
    target = "agent::evidence::tests::verify_training_run"
    cargo = shutil.which("cargo") or str(Path.home() / ".cargo/bin/cargo")
    try:
        run = subprocess.run(
            [cargo, "test", "--offline", "--locked", "--manifest-path", "src-tauri/Cargo.toml",
             "--lib", target, "--", "--exact", "--ignored", "--nocapture"],
            cwd=ev.HERE.parents[1], text=True, stdout=subprocess.PIPE,
            env={**os.environ, "CHATGSD_EVIDENCE_TRIAL": str(path), "CHATGSD_EVIDENCE_MODEL_DIR": str(model_dir)})
        count = sum(len(rows) for rows in before.values()) * len(LABELS) * (2 if winner else 1)
        if run.returncode or f"Verified {count} native judgments." not in run.stdout:
            raise RuntimeError(f"Native verification failed.\n{run.stdout}")
        print(f"Verified {count} native judgments.", flush=True)
        return count
    finally:
        path.unlink(missing_ok=True)


def write_bundle(folder, head, encoded, scores, after):
    """Stage a complete source update only after the native comparison passes."""
    folder.mkdir()
    (folder / "head.json").write_bytes(serialize(head))
    sha = digest(serialize(head))
    tuning = encoded["tuning"]
    corrected = ev.apply_head(tuning.logits, tuning.hidden, head)
    parity = np.column_stack((tuning.base, *corrected))
    lines = [json.dumps(row.tolist(), allow_nan=False) for row in parity]
    (folder / "parity.json").write_text("[\n" + ",\n".join(lines) + "\n]\n")
    # Keep the frozen pretrained comparisons. Recompute every head-dependent field.
    report = json.loads((ev.HERE / "results.json").read_text())
    final = encoded["final"]
    tuned, support = ev.apply_head(final.logits, final.hidden, head)
    agreed = ev.agreement(final.base, tuned, support)
    app = ev.apply_paragraphs(head, agreed, final.paragraphs)
    report.update(head_sha256=sha, app_verdicts=after["final"],
                  adapted=ev.metrics(final.rows, tuned, agreement=agreed, app=app))
    agents = dict(split="agent-test", sha256=ev.AGENT_HASHES, head_sha256=sha,
                  app=scores["agent-test"]["candidate"], app_verdicts=after["agent-test"])
    for filename, data in (("results.json", report), ("agent-results.json", agents)):
        (folder / filename).write_text(json.dumps(data, indent=2, allow_nan=False) + "\n")


def experiment(model, folder, model_dir):
    data = (ev.APP / "head.json").read_bytes()
    baseline = json.loads(data)
    splits = {name: ev.examples(name) for name in (*ev.AGENT_TRAINING, *SELECT)}
    validate_splits(splits)
    print("Fitting corrections and comparing selection cases…", flush=True)
    winner, trials, encoded, before = select(model, splits, baseline)
    selected = sum(t["rank"] is not None for t in trials)
    print(f"{selected} of {len(trials)} qualified. Checking the frozen regression cases…", flush=True)

    # Exactly one candidate can reach this stage. Never fall back to a runner-up.
    test = {name: ev.examples(name) for name in REGRESSION}
    validate_splits({**splits, **test})
    held, expected = encode(model, test, baseline)
    encoded.update(held)
    before.update(expected)
    verify_baseline(before, digest(data))
    scores, after = assess(encoded, before, winner or baseline)
    regression = {name: scores[name] for name in REGRESSION}
    qualified = winner is not None and rank(regression, REGRESSION) is not None
    failures = [r for s in regression.values() for r in s["reasons"]]
    if winner is None:
        failures.append("No candidate passed selection.")
    elif scores["agent-test"]["candidate"]["all"]["correct"] <= scores["agent-test"]["baseline"]["all"]["correct"]:
        failures.append("No gain on agent-test.")
    checked = verify_native(folder, model_dir, before, after, winner)
    if qualified:
        write_bundle(folder / "candidate", winner, encoded, scores, after)
    misses = []
    for split in (*SELECT, *REGRESSION):
        for row in encoded[split].rows:
            case = row["id"]
            for label, old, new in zip(LABELS, before[split][case], after[split][case]):
                if old != label or new != label:
                    misses.append(dict(case=f"{split}/{case}", kind=row["kind"], expected=label,
                                       baseline=old, candidate=new if winner else None))
    return {
        "decision": "candidate" if qualified else "keep", "reasons": failures,
        "baseline_sha256": digest(data), "selected_sha256": digest(serialize(winner)) if winner else None,
        "selected_recipe": winner and winner["recipe"], "splits": {**ev.HASHES, **ev.AGENT_HASHES},
        "model_revision": ev.MODELS["large"]["revision"], "native_judgments": checked,
        "scores": scores, "misses": misses, "trials": trials,
    }
