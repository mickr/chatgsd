"""Bind historical student scores to exact writer-case sentences without loading any gold into prediction code."""
import hashlib
import json
from pathlib import Path
import sys
import numpy as np

root, manifest_path, output = map(Path, sys.argv[1:])
manifest = json.loads(manifest_path.read_text())
by_file, provenance = {}, []
for name, folder in [("tuned-routed.runs-routed-tuning.npy", "runs-routed-tuning"),
                     ("tuned-routed.runs-g1-holdout.npy", "runs-g1-holdout")]:
    path = root / "weight" / name
    scores, offset = np.load(path, allow_pickle=False), 0
    if scores.ndim != 1 or not np.isfinite(scores).all() or np.any(scores < 0) or np.any(scores > 1):
        raise ValueError("Invalid historical score array")
    provenance.append({"path": str(path.relative_to(root)), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
    for note_path in sorted((root / folder).glob("*.json")):
        note = json.loads(note_path.read_text())
        if note["file"] in by_file:
            raise ValueError("Duplicate historical note")
        size = len(note["sentences"])
        by_file[note["file"]] = (note["sentences"], scores[offset:offset + size].tolist())
        offset += size
        provenance.append({"path": str(note_path.relative_to(root)), "sha256": hashlib.sha256(note_path.read_bytes()).hexdigest()})
    if offset != len(scores):
        raise ValueError("Historical score length does not match sorted note sequence")
result = {}
for entry in manifest["cases"]:
    data = (root / entry["case"]).read_bytes()
    if hashlib.sha256(data).hexdigest() != entry["case_sha256"]:
        raise ValueError("Writer case changed")
    value = json.loads(data)
    sentences, scores = by_file[value["provenance"]["source_file"]]
    if sentences != value["sentences"]:
        raise ValueError("Historical sentence identity changed")
    text = json.dumps(sentences, ensure_ascii=False, separators=(",", ":"))
    result[value["id"]] = {"sentences_sha256": hashlib.sha256(text.encode()).hexdigest(), "scores": scores}
if len(result) != len(by_file):
    raise ValueError("Historical note inventory mismatch")
output.parent.mkdir(parents=True, exist_ok=True)
with output.open("x") as stream:
    json.dump(result, stream, indent=2)
    stream.write("\n")
print(json.dumps({"path": str(output.relative_to(root)), "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
                  "provenance": provenance, "limitation": "Cached historical predictions, not fresh inference or proof of checkpoint parity"}, indent=2))
