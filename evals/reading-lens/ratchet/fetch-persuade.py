"""Import a fixed PERSUADE training sample, retaining text and discourse labels, not student demographics."""
import csv
import hashlib
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlencode, urlparse
from urllib.request import urlopen

SOURCE = "https://drive.google.com/uc?export=download&id=13phHyDzIsb0MHyJr6q-B-qIa9P2tM135"
AUTHORITY = "https://github.com/scrosseye/persuade_corpus_2.0"


class DownloadForm(HTMLParser):
    def __init__(self):
        super().__init__()
        self.action, self.values = None, {}

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "form":
            self.action = attrs.get("action")
        if tag == "input" and "name" in attrs:
            self.values[attrs["name"]] = attrs.get("value", "")


def training_stream():
    response = urlopen(SOURCE, timeout=60)
    if "text/html" not in response.headers.get("content-type", ""):
        return response
    with response:
        form = DownloadForm()
        form.feed(response.read().decode())
    if not form.action or urlparse(form.action).hostname != "drive.usercontent.google.com":
        raise ValueError("Expected the publisher's public download confirmation")
    return urlopen(form.action + "?" + urlencode(form.values), timeout=60)

def align(text, quote, start, end):
    if not quote.strip():
        raise ValueError("Empty discourse quote")
    if 0 <= start < end <= len(text) and text[start:end].strip() == quote.strip():
        return start, end
    matches = list(re.finditer(r"\s+".join(re.escape(word) for word in quote.split()), text))
    overlapping = [match for match in matches if match.start() < end and match.end() > start]
    candidates = overlapping or matches
    if len(candidates) != 1:
        raise ValueError("Discourse quote has no unique alignment consistent with source offsets")
    return candidates[0].span()



def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: fetch-persuade.py <private output directory>")
    out = Path(sys.argv[1]).expanduser()
    if out.exists():
        raise ValueError("Output directory must be new; do not replace frozen inputs")
    documents, rows, whitespace = {}, 0, 0
    rejected = {}
    with training_stream() as response:
        csv.field_size_limit(4 * 1024 * 1024)
        for row in csv.DictReader(io.TextIOWrapper(response, encoding="utf-8-sig", newline="")):
            rows += 1
            text = row["full_text"].rstrip()
            identity = hashlib.sha256(text.encode()).hexdigest()
            if identity not in documents:
                if len(documents) >= 64:
                    continue
                documents[identity] = {"id": identity, "text": text, "spans": []}
            document = documents[identity]
            if document["text"] != text:
                raise ValueError("Essay identity has inconsistent text")
            start, end = int(float(row["discourse_start"])), int(float(row["discourse_end"]))
            text = document["text"]
            source_start, source_end = start, end
            try:
                start, end = align(text, row["discourse_text"], start, end)
            except ValueError as error:
                rejected[identity] = {"annotation": row["discourse_id"], "reason": str(error)}
                continue
            whitespace += (start, end) != (source_start, source_end)
            document["spans"].append({"id": row["discourse_id"], "start": start, "end": end,
                                      "source_start": source_start, "source_end": source_end,
                                      "label": row["discourse_type"], "effectiveness": row["discourse_effectiveness"]})
    if len(documents) != 64:
        raise ValueError("Expected 64 source-order candidate essays")
    documents = {identity: document for identity, document in documents.items() if identity not in rejected}
    if not documents:
        raise ValueError("No completely aligned essays; do not evaluate this sample")
    duplicates = 0
    for document in documents.values():
        unique = {}
        for span in document["spans"]:
            key = (span["start"], span["end"])
            previous = unique.get(key)
            if previous is not None:
                if previous["label"] != span["label"]:
                    rejected[document["id"]] = {"annotation": span["id"], "reason": "Conflicting duplicate annotation"}
                duplicates += 1
            else:
                unique[key] = span
        document["spans"] = list(unique.values())
    documents = {identity: document for identity, document in documents.items() if identity not in rejected}
    if not documents:
        raise ValueError("No consistently annotated essays")
    labels = {}
    for document in documents.values():
        for span in document["spans"]:
            labels[span["label"]] = labels.get(span["label"], 0) + 1
    payload = json.dumps(list(documents.values()), ensure_ascii=False, indent=2).encode() + b"\n"
    out.mkdir(parents=True, mode=0o700)
    (out / "train-sample.json").write_bytes(payload)
    manifest = {"dataset": "PERSUADE 2.0", "source": SOURCE, "authority": AUTHORITY,
                "licence": "CC BY 4.0", "attribution": "Crossley et al. (2024), A large-scale corpus for assessing written argumentation: PERSUADE 2.0",
                "original_split": "train", "sampling": "First 64 distinct essay texts in publisher CSV order, ignoring trailing whitespace; full stream scanned for all their annotations",
                "source_rows_scanned": rows, "documents": len(documents), "labels": labels,
                "candidate_documents": 64, "rejected_documents": rejected,
                "duplicate_annotation_rows": duplicates,
                "sha256": hashlib.sha256(payload).hexdigest(), "uniquely_realigned_spans": whitespace,
                "limitations": ["Student arguments are not meeting notes.", "Discourse Position labels identify stance, not general writer-specific highlight usefulness.",
                                "This is development data, not a held-out evaluation set.", "Student demographic fields are deliberately not retained."]}
    (out / "source.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
