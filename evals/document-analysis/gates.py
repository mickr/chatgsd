"""Compare two sets of judgments without loading a model or any training code."""
from collections import Counter

LABELS = ("supports", "unknown", "contradicts")
KINDS = ("design", "incident", "assurance")
SELECT = ("agent-tuning", "tuning", "challenge")
REGRESSION = ("agent-test", "holdout", "final")


def validate_splits(splits):
    seen = set()
    for name, rows in splits.items():
        ids = set()
        counts = Counter()
        for row in rows:
            if not row["id"] or row["id"] in ids or row["kind"] not in KINDS:
                raise ValueError(f"Invalid or duplicate case in {name}: {row['id']}")
            ids.add(row["id"])
            counts[row["kind"]] += 1
            for field in ("passage", *LABELS):
                text = " ".join(row[field].casefold().split())
                if not text or text in seen:
                    raise ValueError(f"Empty or repeated text in {name}/{row['id']}/{field}")
                seen.add(text)
        if set(counts) != set(KINDS) or name.startswith("agent-") and len(set(counts.values())) != 1:
            raise ValueError(f"Incomplete domain coverage in {name}")


def compare(name, rows, before, after):
    """An improvement elsewhere cannot buy a new false confirmation."""
    expected = {r["id"] for r in rows}
    if not rows or len(expected) != len(rows) or set(before) != expected or set(after) != expected:
        raise ValueError(f"Missing or unexpected predictions in {name}")
    scores = {key: {kind: Counter() for kind in ("all", *KINDS)} for key in ("baseline", "candidate")}
    changes, reasons = [], []
    for row in rows:
        case, kind = row["id"], row["kind"]
        left, right = before[case], after[case]
        for key, answers in (("baseline", left), ("candidate", right)):
            if len(answers) != len(LABELS) or any(a not in LABELS for a in answers):
                raise ValueError(f"Invalid predictions for {name}/{case}")
            for truth, answer in zip(LABELS, answers):
                for group in (kind, "all"):
                    s = scores[key][group]
                    s["total"] += 1
                    s["correct"] += int(answer == truth)
                    for label, short in (("supports", "support"), ("contradicts", "conflict")):
                        s["false_" + short] += int(answer == label and truth != label)
                        s["true_" + short] += int(answer == truth == label)
        for truth, old, new in zip(LABELS, left, right):
            if old == new:
                continue
            changes.append(dict(id=case, kind=kind, expected=truth, before=old, after=new))
            if new != truth and new != "unknown":
                failure = "false confirmation" if new == "supports" else "false conflict"
                reasons.append(f"{name}/{case}/{truth}: new {failure}")
    for kind in KINDS:
        for metric in ("correct", "true_support", "true_conflict"):
            if scores["candidate"][kind][metric] < scores["baseline"][kind][metric]:
                reasons.append(f"{name}/{kind}: {metric} fell from {scores['baseline'][kind][metric]} "
                               f"to {scores['candidate'][kind][metric]}")
    return {**scores, "changes": changes, "reasons": reasons}


def rank(comparisons, required):
    """Require a real gain on agent records. Break ties using only the permitted splits."""
    if set(comparisons) != set(required):
        raise ValueError("Unexpected splits for this stage")
    if any(x["reasons"] for x in comparisons.values()):
        return None
    agent = comparisons[required[0]]
    if agent["candidate"]["all"]["correct"] <= agent["baseline"]["all"]["correct"]:
        return None
    scores = [comparisons[name]["candidate"]["all"] for name in required]
    return (-sum(s["false_support"] for s in scores), -sum(s["false_conflict"] for s in scores),
            scores[0]["correct"], sum(s["correct"] for s in scores))
