"""Reads the reading lens feedback the app keeps in {APP_DATA}/agent/lens/feedback.jsonl, for roles_filter.py and weight_tune.py.
The app appends one JSON object a line (src-tauri/src/agent/lens_feedback.rs): a thumb on one line, a thumb on everything
drawn on a note, or a label the writer gave a line from a lens card or a selection. The newest entry about a line, or
about a set of marks, is the one that stands, and a thumb or label the writer took back (null) leaves nothing. The field names are the contract with the app: change both together."""
import json, sys
from pathlib import Path

def read(path):
    """Every entry in the file, oldest first."""
    if not Path(path).is_file(): sys.exit(f"No feedback file at {path}. The app writes it the first time a line or a note's marks is rated.")
    entries, torn = [], 0
    for line in Path(path).read_text().splitlines():
        if not line.strip(): continue
        # The app's own reader skips a line it was cut off writing, so this one does too, and says so.
        try: entries.append(json.loads(line))
        except json.JSONDecodeError: torn += 1
    if torn: print(f"{torn} line(s) of {path} could not be read and were skipped", file=sys.stderr)
    return entries

def standing(entries, kind, key):
    newest = {key(entry): entry for entry in entries if entry["kind"] == kind}
    return [entry for entry in newest.values() if entry["wanted"] is not None]

def line_verdicts(entries):
    """One entry per line the writer has a thumb on. Labelling a line with a role says it matters, so while the role label
    is newer than the line's thumb it stands as a thumbs-up. Taking the label back leaves the thumb as it was."""
    thumbs, roles = {}, {}
    for order, entry in enumerate(entries):
        key = (entry["note"], entry.get("sentence"))
        if entry["kind"] == "line": thumbs[key] = (order, entry)
        elif entry["kind"] == "label" and entry["family"] == "role": roles[key] = (order, entry)
    standing = {key: entry for key, (_, entry) in thumbs.items()}
    for key, (order, entry) in roles.items():
        if entry["label"] is not None and order > thumbs.get(key, (-1, None))[0]:
            standing[key] = {**entry, "kind": "line", "wanted": True}
    return [entry for entry in standing.values() if entry["wanted"] is not None]

def line_labels(entries, family=None):
    """One entry per line and label family the writer has labelled (role, risk or meaning; one family when given): `label`
    is theirs, `meaning` what the sentence labeller said, and `lens` what the roles call made of it. They are hand
    corrections, so train.py weighs its family above the teacher's labels."""
    newest = {(entry["note"], entry["sentence"], entry["family"]): entry for entry in entries if entry["kind"] == "label"}
    return [entry for entry in newest.values() if entry["label"] is not None and family in (None, entry["family"])]

def marks_thumbs(entries):
    """One entry per set of marks the writer has a thumb on."""
    return standing(entries, "generation", lambda entry: (entry["note"], tuple(mark["sentence"] for mark in entry["marked"])))
