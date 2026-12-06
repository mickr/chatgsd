"""Reads the reading lens feedback the app keeps in {APP_DATA}/agent/lens/feedback.jsonl, for roles_filter.py and weight_tune.py.
The app appends one JSON object a line (src-tauri/src/agent/lens_feedback.rs): a thumb on one line, or a thumb on everything
drawn on a note. The newest entry about a line, or about a set of marks, is the one that stands, and a thumb the writer took
back (wanted null) leaves nothing. The field names are the contract with the app: change both together."""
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
    """One entry per line the writer has a thumb on."""
    return standing(entries, "line", lambda entry: (entry["note"], entry["sentence"]))

def marks_thumbs(entries):
    """One entry per set of marks the writer has a thumb on."""
    return standing(entries, "generation", lambda entry: (entry["note"], tuple(mark["sentence"] for mark in entry["marked"])))
