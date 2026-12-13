"""Run the offline ChatGSD evidence tests or fit and compare candidates."""
import argparse
from contextlib import nullcontext
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from gates import LABELS, REGRESSION, SELECT

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
APP = ROOT / "src-tauri/src/agent/evidence"
HOME = Path.home() / ".local/share/chatgsd-evals"
DATA = HOME / "document-analysis"
RUNS = DATA / "runs" / hashlib.sha256(os.fsencode(ROOT)).hexdigest()[:12]


def fingerprint():
    h = hashlib.sha256()
    files = [ROOT / "src-tauri/Cargo.lock", ROOT / "src-tauri/Cargo.toml"]
    for folder in (HERE, APP):
        files += [p for p in folder.iterdir() if p.suffix in (".py", ".rs", ".json", ".jsonl", ".txt")]
    for path in sorted(files):
        h.update(str(path.relative_to(ROOT)).encode() + b"\0")
        h.update(hashlib.sha256(path.read_bytes()).digest())
    return h.hexdigest()


def environment():
    python = os.environ.get("CHATGSD_EVAL_PYTHON")
    if not python and not os.environ.get("VIRTUAL_ENV"):
        venv = HOME / "venv/bin/python"
        if venv.is_file():
            python = str(venv)
    if python and not os.environ.get("CHATGSD_EVAL_CHILD") and os.path.abspath(python) != sys.executable:
        return subprocess.call([python, "-B", str(Path(__file__).resolve()), *sys.argv[1:]],
                               env={**os.environ, "CHATGSD_EVAL_CHILD": "1"})
    if sys.version_info < (3, 11):
        raise ValueError("Use the Python 3.12 evaluation environment. See evals/document-analysis/README.md.")
    for pin in (HERE / "requirements.txt").read_text().splitlines():
        package, version = pin.split("==")
        if importlib.metadata.version(package) != version:
            raise ValueError(f"Expected {pin}. Install the pinned evaluation requirements.")


def checkpoint():
    if "CHATGSD_EVIDENCE_MODEL_DIR" in os.environ:
        return Path(os.environ["CHATGSD_EVIDENCE_MODEL_DIR"]).expanduser().resolve()
    app = Path.home() / "Library/Application Support/ai.chatgsd.desktop/agent/evidence"
    installed = app / json.loads((APP / "model.json").read_text())["revision"]
    return installed if installed.is_dir() else DATA / "models/large"


def run_experiment(model, model_dir, stamp):
    import improve
    RUNS.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".trial-", dir=RUNS) as tmp:
        folder = Path(tmp)
        report = improve.experiment(model, folder, model_dir)
        if fingerprint() != stamp:
            raise ValueError("Model or test inputs changed while running. Retry with the current files.")
        report["inputs_sha256"] = stamp
        if report["decision"] == "candidate":
            destination = RUNS / ("candidate-" + folder.name.removeprefix(".trial-"))
            (folder / "candidate").rename(destination)
            report["bundle"] = destination.name
        result = folder / "report.json"
        result.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
        result.replace(RUNS / "latest.json")
    for name, scores in report["scores"].items():
        base, trial = (scores[k]["all"] for k in ("baseline", "candidate"))
        print(f"{name}: {base['correct']} -> {trial['correct']} / {base['total']} correct, "
              f"{base['false_support']} -> {trial['false_support']} false confirmations")
    print("Kept shipped model." if report["decision"] == "keep" else f"Candidate ready in {RUNS / report['bundle']}")
    for reason in report["reasons"]:
        print(" -", reason)
    print("Report:", RUNS / "latest.json")


def assertions(args, ev):
    if args.case:
        name, _, case = args.case.partition("/")
        if name not in (*SELECT, *REGRESSION):
            raise ValueError("Specify a test split and case ID, e.g. agent-test/counter-limit")
        for row in ev.examples(name):
            if row["id"] == case:
                return [dict(id=f"{args.case}/{k}", passage=row["passage"], claim=row[k], expected=k) for k in LABELS]
        raise ValueError("Unknown case ID")
    with (nullcontext(sys.stdin) if args.cases == Path("-") else args.cases.open()) as f:
        rows, seen = [], set()
        for n, line in enumerate(f, 1):
            row = json.loads(line)
            if (not isinstance(row, dict) or any(not isinstance(row.get(k), str) or not row[k].strip()
                                                for k in ("id", "passage", "claim", "expected"))
                    or row["expected"] not in LABELS or row["id"] in seen):
                raise ValueError(f"Invalid or duplicate assertion on line {n}")
            if len((row["passage"] + row["claim"]).encode()) > 16_384:
                raise ValueError(f"Assertion on line {n} exceeds the native input limit")
            rows.append(row)
            seen.add(row["id"])
    if not rows:
        raise ValueError("No assertions supplied")
    return rows


def test_model(model, args):
    import improve
    from improve import ev
    data = (APP / "head.json").read_bytes()
    head = json.loads(data)
    if not (args.case or args.cases):
        splits = {name: ev.examples(name) for name in ("agent-test", "final")}
        _, before = improve.encode(model, splits, head)
        improve.verify_baseline(before, improve.digest(data))
        for name, rows in splits.items():
            scores = improve.compare(name, rows, before[name], before[name])["baseline"]
            print(json.dumps({"split": name, "matches_reference": True, "scores": scores}))
        return 0

    rows = assertions(args, ev)
    failed = False
    for start in range(0, len(rows), 32):
        batch = rows[start:start + 32]
        inputs = [(row["passage"], row["claim"]) for row in batch]
        raw, hidden = model.encode_pairs(inputs, True)
        votes = ev.agreement(ev.softmax(raw, axis=1), *ev.apply_head(raw, hidden, head))
        predictions = ev.apply_paragraphs(head, votes, ev.paragraph_features(model, inputs, votes))
        for row, prediction in zip(batch, predictions):
            actual = LABELS[prediction]
            ok = actual == row["expected"]
            failed |= not ok
            result = dict(id=row["id"], expected=row["expected"], actual=actual, passed=ok)
            if args.case:
                result.update(passage=row["passage"], claim=row["claim"])
            print(json.dumps(result))
    return int(failed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    tasks = parser.add_subparsers(dest="task", required=True)
    train = tasks.add_parser("improve", help="Fit, test and stage a qualifying candidate outside the checkout")
    train.add_argument("--if-changed", action="store_true", help="Only after a first run and changed inputs")
    train.add_argument("--fetch", action="store_true", help="Download missing pinned public checkpoint files")
    tests = tasks.add_parser("test", help="Verify the shipped model against its recorded verdicts")
    choice = tests.add_mutually_exclusive_group()
    choice.add_argument("--case", help="Assert all three claims in a frozen case, e.g. agent-test/counter-limit")
    choice.add_argument("--cases", type=Path, help="Test-only JSONL path or - for stdin. Supply id, passage, claim and expected.")
    args = parser.parse_args()
    stamp = fingerprint()
    if args.task == "improve" and args.if_changed:
        latest = RUNS / "latest.json"
        if not latest.exists():
            print("Full model training is local. Run npm run model:improve once to enable it here.")
            return 0
        if json.loads(latest.read_text())["inputs_sha256"] == stamp:
            print("Model inputs unchanged. Last verified run:", latest)
            return 0
    status = environment()
    if status is not None:
        return status
    os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
    import evaluate as ev
    ev.torch.set_num_threads(6)
    directory = checkpoint()
    fetch = args.task == "improve" and args.fetch
    if not directory.is_dir() and not fetch:
        raise ValueError("Missing checkpoint. Run npm run model:improve -- --fetch to download the pinned weights.")
    ev.check_files(directory, ev.MODELS["large"], fetch and directory == DATA / "models/large")
    model = ev.Local(directory)
    if args.task == "test":
        return test_model(model, args)
    run_experiment(model, directory, stamp)
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, importlib.metadata.PackageNotFoundError) as e:
        print(f"Evidence evaluation stopped: {e}", file=sys.stderr)
        sys.exit(2)
