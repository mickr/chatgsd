"""Fetch pinned CUAD annotations for contract-awareness evaluation, never as general highlight gold."""
import hashlib
import json
from pathlib import Path
import sys
import urllib.request

URL = "https://huggingface.co/datasets/theatticusproject/cuad/resolve/a3c393f5d103fd0c516374e4fdff676c8176dcb1/CUAD_v1/CUAD_v1.json"
SHA256 = "ed0b77d85bdf4014d7495800e8e4a70565b48ee6f8a2e5dca9cf8655dbf10eae"
README = "https://huggingface.co/datasets/theatticusproject/cuad/resolve/a3c393f5d103fd0c516374e4fdff676c8176dcb1/CUAD_v1/CUAD%20v1%20ReadMe%20_%20Datasheet/CUAD_v1_README.txt"


def validate(data):
    documents, questions, spans = 0, 0, 0
    categories = set()
    for document in data["data"]:
        documents += 1
        for paragraph in document["paragraphs"]:
            text = paragraph["context"]
            for question in paragraph["qas"]:
                questions += 1
                categories.add(question["question"])
                for answer in question["answers"]:
                    start, quote = answer["answer_start"], answer["text"]
                    if not isinstance(start, int) or start < 0 or not quote or text[start:start + len(quote)] != quote:
                        raise ValueError(f"Answer does not match source offsets: {question['id']}")
                    spans += 1
    if documents != 510 or len(categories) != 41 or spans < 13000:
        raise ValueError("Unexpected CUAD inventory")
    return {"documents": documents, "questions": questions, "exact_spans": spans, "categories": len(categories)}


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: fetch-cuad.py <private data directory>")
    out = Path(sys.argv[1]).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    path = out / "CUAD_v1.json"
    if path.exists():
        content = path.read_bytes()
    else:
        with urllib.request.urlopen(URL, timeout=60) as response:
            content = response.read(40128639)
    if hashlib.sha256(content).hexdigest() != SHA256:
        raise ValueError("CUAD download digest mismatch")
    counts = validate(json.loads(content))
    if not path.exists():
        path.write_bytes(content)
    with urllib.request.urlopen(README, timeout=30) as response:
        readme = response.read()
    if b"Creative Commons Attribution 4.0" not in readme:
        raise ValueError("CUAD licence declaration missing")
    (out / "README.txt").write_bytes(readme)
    manifest = {"dataset": "CUAD v1", "source": URL, "sha256": SHA256,
                "attribution": "The Atticus Project, Inc.; Hendrycks et al., CUAD (2021)",
                "licence": "CC BY 4.0; underlying contract rights not warranted by publisher",
                "readme_sha256": hashlib.sha256(readme).hexdigest(), **counts,
                "purpose": "Expert-labelled contract clauses, not writer-specific usefulness or main-idea gold",
                "split": "Unassigned: freeze by contract identity before any model evaluation",
                "limitations": ["Domain is commercial contracts, not meeting notes.",
                                "Unlabelled text is not necessarily unimportant.",
                                "Do not infer that a clause is harmful merely because its category is present."]}
    (out / "source.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
