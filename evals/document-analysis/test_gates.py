import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

import run
from gates import KINDS, LABELS, REGRESSION, SELECT, compare, rank, validate_splits


def case(name, kind):
    return {"id": name, "kind": kind, **{label: f"{name} {label}" for label in (*LABELS, "passage")}}


class GateTests(unittest.TestCase):
    def setUp(self):
        self.rows = [case(name, name) for name in KINDS]
        self.right = {kind: list(LABELS) for kind in KINDS}
        self.bad = {**self.right, "incident": ["supports", "supports", "contradicts"]}

    def test_rank_requires_an_agent_gain_and_the_exact_splits(self):
        scores = {s: compare(s, self.rows, self.bad, self.right) for s in SELECT}
        self.assertIsNotNone(rank(scores, SELECT))
        with self.assertRaises(ValueError):
            rank({**scores, "final": scores["tuning"]}, SELECT)
        with self.assertRaises(ValueError):
            rank(scores, REGRESSION)
        scores["agent-tuning"] = compare("agent-tuning", self.rows, self.bad, self.bad)
        self.assertIsNone(rank(scores, SELECT))

    def test_swapping_two_mistakes_is_a_regression_even_at_equal_counts(self):
        rows = self.rows + [case("late", "incident")]
        one = {**self.bad, "late": LABELS}
        two = {**self.right, "late": self.bad["incident"]}
        result = compare("example", rows, one, two)
        self.assertEqual(result["baseline"], result["candidate"])
        self.assertIn("example/late/unknown: new false confirmation", result["reasons"])

    def test_extra_abstentions_and_false_conflicts_are_visible_by_domain(self):
        abstain = {**self.right, "design": ["unknown"] * 3,
                   "assurance": ["supports", "contradicts", "contradicts"]}
        reasons = compare("test", self.rows, self.bad, abstain)["reasons"]
        self.assertIn("test/design: true_support fell from 1 to 0", reasons)
        self.assertIn("test/design: true_conflict fell from 1 to 0", reasons)
        self.assertIn("test/assurance/unknown: new false conflict", reasons)

    def test_bad_or_missing_predictions_fail_closed(self):
        for predictions in ({}, {"extra": LABELS, **self.right}, {**self.right, "design": []},
                            {**self.right, "design": ["maybe"] * 3}):
            with self.assertRaises(ValueError):
                compare("test", self.rows, self.right, predictions)

    def test_duplicate_or_incomplete_examples_cannot_be_scored(self):
        validate_splits({"agent-train": self.rows})
        new = [case("new-" + name, name) for name in KINDS]
        new[1]["passage"] = "  DESIGN   passage "
        for rows in (new, self.rows[:-1], self.rows + [self.rows[0]]):
            with self.assertRaises(ValueError):
                validate_splits({"train": self.rows, "agent-test": rows})


class RunnerTests(unittest.TestCase):
    def test_custom_cases_are_test_only_and_require_an_explicit_expectation(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "input.jsonl"
            args = SimpleNamespace(case=None, cases=path)
            good = dict(id="one", passage="Only a request.", claim="The job finished.", expected="unknown")
            path.write_text(json.dumps(good))
            self.assertEqual(run.assertions(args, None), [good])
            with patch("sys.stdin", io.StringIO(json.dumps(good))):
                self.assertEqual(run.assertions(SimpleNamespace(case=None, cases=Path("-")), None), [good])
            for bad in ([], [good, good], [{**good, "expected": "maybe"}], [{**good, "passage": ""}],
                        [{**good, "passage": "é" * 8192}]):
                path.write_text("\n".join(map(json.dumps, bad)))
                with self.assertRaises(ValueError):
                    run.assertions(args, None)

    @patch("builtins.print")
    def test_automatic_checks_skip_unconfigured_and_unchanged_checkouts(self, _output):
        with tempfile.TemporaryDirectory() as tmp, patch.object(run, "RUNS", Path(tmp)), \
                patch("sys.argv", ["run.py", "improve", "--if-changed"]), \
                patch.object(run, "environment", return_value=17) as launch:
            self.assertEqual(run.main(), 0)
            marker = Path(tmp) / "latest.json"
            marker.write_text(json.dumps({"inputs_sha256": run.fingerprint()}))
            self.assertEqual(run.main(), 0)
            launch.assert_not_called()
            marker.write_text(json.dumps({"inputs_sha256": "previous"}))
            self.assertEqual(run.main(), 17)
            launch.assert_called_once()


if __name__ == "__main__":
    unittest.main()
