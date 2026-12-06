import importlib.util
import csv
import io
import json
from contextlib import redirect_stdout
from tempfile import TemporaryDirectory
from unittest.mock import patch
from pathlib import Path
import unittest


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


persuade, cuad = module("fetch-persuade"), module("fetch-cuad")


class AnnotationAlignment(unittest.TestCase):
    def test_preserves_exact_source_offsets(self):
        self.assertEqual(persuade.align("First. Second.", "Second.", 7, 14), (7, 14))

    def test_realigns_whitespace_without_changing_words(self):
        text = "alpha \n beta"
        self.assertEqual(persuade.align(text, "alpha beta", 0, 10), (0, len(text)))

    def test_uses_original_range_to_identify_repeated_phrase(self):
        self.assertEqual(persuade.align("Also, yes. Also, no.", "Also, ", 10, 15), (11, 16))

    def test_rejects_ambiguous_or_changed_quotes(self):
        for text, quote, start, end in [("Also, yes. Also, no.", "Also,", 100, 101),
                                        ("The service stopped.", "The service restarted.", 0, 20),
                                        ("anything", " ", 0, 1)]:
            with self.assertRaises(ValueError):
                persuade.align(text, quote, start, end)

    def test_rejects_contract_annotation_that_does_not_match_text(self):
        data = {"data": [{"paragraphs": [{"context": "The obligation ended.", "qas": [
            {"question": "Obligation", "id": "fixture", "answers": [{"answer_start": 4, "text": "permission"}]}]}]}]}
        with self.assertRaisesRegex(ValueError, "does not match source offsets"):
            cuad.validate(data)

    def test_import_preserves_distinct_texts_and_excludes_corrupt_documents(self):
        rows = []
        for index in range(64):
            text = f"Essay {index}. Main position."
            start = text.index("Main")
            for left, right, label in [(0, start - 1, "Lead"), (start, len(text), "Position")]:
                rows.append({"essay_id": "1.234E+12", "full_text": text, "discourse_id": "",
                             "discourse_start": left, "discourse_end": right,
                             "discourse_text": text[left:right], "discourse_type": label,
                             "discourse_effectiveness": "Adequate", "gender": "DEMOGRAPHIC_SENTINEL"})
        rows += [dict(rows[0]), {**rows[2], "discourse_type": "Evidence"},
                 {**rows[4], "discourse_text": "Not present in this essay"}]
        csv_text = io.StringIO()
        writer = csv.DictWriter(csv_text, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)
        with TemporaryDirectory() as directory:
            output = Path(directory) / "import"
            with patch.object(persuade, "training_stream", return_value=io.BytesIO(csv_text.getvalue().encode())), \
                 patch("sys.argv", ["fetch-persuade.py", str(output)]), redirect_stdout(io.StringIO()):
                persuade.main()
            documents = json.loads((output / "train-sample.json").read_text())
            manifest = json.loads((output / "source.json").read_text())
            self.assertEqual(len(documents), 62)
            self.assertEqual(len({document["id"] for document in documents}), 62)
            self.assertEqual(len(manifest["rejected_documents"]), 2)
            self.assertEqual(manifest["source_rows_scanned"], 131)
            self.assertTrue(all(len(document["spans"]) == 2 for document in documents))
            self.assertNotIn("DEMOGRAPHIC_SENTINEL", (output / "train-sample.json").read_text())


if __name__ == "__main__":
    unittest.main()
