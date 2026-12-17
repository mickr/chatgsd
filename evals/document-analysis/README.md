# Does this passage support the claim?

Open **Sources → Report settings → Local checks → Local check** in a saved note. Try the passage “The provider
says it reviews employee access monthly. The assessor has not seen review
records.” Compare “The provider says it reviews access monthly” with “An
auditor verified the monthly reviews.” The first is a statement about what
the provider said. The second needs independent evidence.

The optional 879 MB model runs on the CPU. The app downloads [DeBERTa v3
Large NLI](https://huggingface.co/MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli)
from Hugging Face at the revision in [model.json](../../src-tauri/src/agent/evidence/model.json).
It checks file sizes and SHA-256 digests during installation and on each
cold load. The app keeps the weights available for two minutes after a
check. The two text fields stay out of the provider, source library and
Ideas history. Other Ideas actions still use the selected provider.

The small [reading lens](../reading-lens/distil/README.md) identifies what
a sentence is doing. A sentence marked *support* might be a checkable
observation. Whether it establishes a particular claim is a separate question.

## Test agent output from a build

A job receipt proves that the scheduler received a request. Can the model tell
whether it proves completion? Give your tool or test harness a small set of
invented assertions and check the answers locally.

Use Python 3.12 with [the pinned requirements](requirements.txt). The runner
uses `CHATGSD_EVAL_PYTHON` if set, then your active environment or
`~/.local/share/chatgsd-evals/venv/bin/python`. It checks package versions and
the checkpoint's size and digest. If you have a separate copy of the pinned
weights, point `CHATGSD_EVIDENCE_MODEL_DIR` at the folder containing
`model.safetensors`. Otherwise the runner checks the installed macOS model
and then the evaluation cache.

Run from the repository root. For a fresh checkout, prepare the normal Rust
build dependencies first. The native comparison uses Cargo offline.

```sh
python3.12 -m venv "$HOME/.local/share/chatgsd-evals/venv"
"$HOME/.local/share/chatgsd-evals/venv/bin/python" -m pip install -r evals/document-analysis/requirements.txt
npm run model:improve -- --fetch
```

Only the explicit `--fetch` option downloads missing public model files into
the evaluation cache. Future runs work offline. The runner doesn't open a
notes folder, invoke an agent, execute text in a record or send examples to
a provider.

### Test a tool's assertions

```sh
npm run --silent model:test -- --cases evals/document-analysis/examples/checks.jsonl
npm run --silent model:test -- --cases - < evals/document-analysis/examples/checks.jsonl
node evals/document-analysis/examples/receipts.mjs | npm run --silent model:test -- --cases -
npm run --silent model:test -- --case agent-test/counter-limit
```

The first two commands use the same [three assertions](examples/checks.jsonl).
Supply a file or pipe JSON Lines to standard input. Each line needs a unique
`id`, a `passage`, a `claim` and an `expected` label of `supports`, `unknown` or
`contradicts`. The command prints one JSON object per assertion with its ID,
expected answer, actual answer and `passed`. It keeps custom inputs out of
training, reports and the source library. Keep example IDs free of secrets.

The third command generates [nine assertions](examples/receipts.mjs) in
memory. The claim stays fixed while the simulated tool records a request
alone, then a matching outcome or a conflicting one. That lets a test
harness check whether the verdict changes with the evidence.

The last command deliberately reproduces a failure. A retry counter resets
after success. The model still endorsed the claim that failures separated by
success count toward a consecutive failure limit. A built-in case prints the
source text and all three claims. Use the `case` field from any miss in the
local report to replay it.

Both assertion modes exit 1 on a wrong judgment. Exit 2 means an input,
environment or verification error. With no arguments, `npm run model:test`
checks all 216 answers in the two recorded test sets against the shipped
model. Matching a known error passes that reproducibility check.

### Train and test alternatives

Run `npm run model:improve`. After the first complete local run,
`npm run check` repeats it when the evaluator, training data, reference
results, model code, manifest or Rust dependencies change. On an unchanged
checkout it reuses the last verified run. A clean CI checkout runs the
dataset and selection-rule tests without loading the weights.

The runner writes a local `latest.json` under
`~/.local/share/chatgsd-evals/document-analysis/runs/<checkout>/`. It prints
the path. The report includes each recipe, score by domain, changed decisions,
remaining misses and rejection reasons. A complete comparison returns success
even when the best decision is `keep`. Failed verification leaves the last
report intact. To stop automatic comparisons for a checkout, move its
`latest.json` out of that directory.

1. Fit 105 combinations of two linear corrections on the original training
   and contrast sets plus [36 agent records](agent-train.jsonl). The encoder
   and confidence thresholds stay fixed. The support correction can keep its
   original training set, use the combined set or learn an additional correction
   on the new cases. All three approaches use the same native inference code.
2. Select with [24 agent records](agent-tuning.jsonl), `tuning` and `challenge`.
   Discard any new false confirmation or false conflict, even if the totals
   stay the same. For each split and domain, preserve correct judgments,
   true support and true conflicts. Require a strict gain on the agent cases.
   Prefer fewer false confirmations, then fewer false conflicts, then more
   correct answers. Recipe order breaks exact ties.
3. Freeze one candidate. Apply the same rules to [36 other agent records](agent-test.jsonl),
   `holdout` and `final`. A rejection ends the search. The runner never tries a
   runner-up against those cases. It also checks the two saved reference reports
   and reruns the selection and regression judgments in Rust.
4. Only a passing candidate gets a separate directory with `head.json`,
   `parity.json`, `results.json` and `agent-results.json` for review. The command
   leaves the checkout and the installed app unchanged. Promoting a candidate
   requires reviewing those four files together and repeating the checks.

### First agent experiment

Each set splits evenly across tool contracts (`design`), run records
(`incident`) and findings (`assurance`). The keys describe what the text
establishes. A missing response leaves the outcome open. A replay can show
the stored response without establishing an independent run.

Four recipes passed selection. The selected recipe tied the shipped model
on the new set, 91 of 108 correct, and fell from 96 to 94 on the previous
final set. The runner kept the shipped weights. The [new reference](agent-results.json)
records 32 of 36 correct on contracts, 32 of 36 on runs and 27 of 36 on
findings. One wrong answer was a false confirmation.

The same author wrote the cases and answer keys. Three claims share each
passage. Treat these sets as regression tests from now on. A fresh estimate
needs independently reviewed cases written after the next policy is frozen.
Use ordinary executable assertions for facts your tool can check directly,
such as retry counts, exit status and whether a call actually ran.

## What we measured on December 12, 2026

All examples here are invented. Each passage has three claims, one it
supports, one it leaves open and one it contradicts. The final set has 12
passages per document type. Half have multiple paragraphs. Three judgments
share each passage, so 108 judgments give us only 36 independent scenarios.
The same author generated the examples and the answer keys. The results say
little about accuracy on an employer's records, other languages or full PDFs.

| Final test | Correct | False support | True support | False conflict |
| --- | ---: | ---: | ---: | ---: |
| Pretrained, with cutoffs | 96/108 | 6 | 36/36 | 6 |
| Pretrained, with cutoffs and paragraph checks | 93/108 | 3 | 31/36 | 6 |
| Fine-tuned, with cutoffs, before paragraph checks | 98/108 | 3 | 32/36 | 3 |
| **App, with all checks** | **96/108** | **2** | **31/36** | **3** |
| Design reviews | 32/36 | 0 | 10/12 | 1 |
| Incident reports and postmortems | 31/36 | 2 | 10/12 | 1 |
| Risk, audit and vendor evidence | 33/36 | 0 | 11/12 | 1 |

False support means the model said a passage established a claim it didn't.
A false conflict means it called a compatible or unresolved claim a
contradiction. Each has 72 opportunities in this test. Missed support counts
against accuracy, even when the model says it can't tell.

With the same paragraph checks, the heads improved 93 correct decisions to
96. Compared with the simplest cutoff approach, the complete policy trades
five supported claims for fewer false approvals and false conflicts at the
same accuracy. I kept the paragraph check because it caught a concrete
misattribution in the app. A vendor's statement appeared next to an audit of
unrelated training records. The model joined them into a false confirmation
of the vendor's access reviews.

Both remaining false approvals involve incident timing. In `brief-gap` the
first account to report a symptom may have experienced it later than others.
In `review-update` a corrected count says nothing about when the last locker
reopened. Check chronology manually. Even a correct text match can't establish
the source's truth, freshness, completeness or independence.

## How the model was chosen

The four pretrained checkpoints were compared on the same pairs using
their highest-scoring label. The tuning set guided selection. The final
column is a later measurement with the choices frozen.

| Checkpoint | Tuning | Final |
| --- | ---: | ---: |
| [DeBERTa v3 Small](https://huggingface.co/cross-encoder/nli-deberta-v3-small) | 51/72 | 60/108 |
| [DeBERTa v3 Base](https://huggingface.co/MoritzLaurer/DeBERTa-v3-base-mnli-fever-anli) | 65/72 | 91/108 |
| [ModernBERT Base NLI](https://huggingface.co/tasksource/ModernBERT-base-nli) | 62/72 | 88/108 |
| [DeBERTa v3 Large NLI](https://huggingface.co/MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli) | 68/72 | 95/108 |

The encoder, original classifier and tokenizer stay fixed. We fit two linear
corrections to its three output scores using the final 1,024-dimensional
classification token. Together they have 6,150 learned parameters. The first
uses the 180 pairs in `train.jsonl`. The second also sees 120 pairs in
`contrasts.jsonl`, including differences between a proposal and deployment,
report time and start time, and a self-report and verification. Both use
weighted cross-entropy with 1.5 times the weight on unresolved claims.

* Support needs at least 0.95 on the original model and 0.5 on both corrected
  predictions. Conflict needs 0.5 on the original and the first correction.
  Other results are unresolved. These are decision thresholds, not measured
  probabilities of correctness.
* For a categorical answer on a multi-paragraph passage, at least one
  paragraph must agree, and none can give an opposing answer. Split
  paragraphs on blank lines. Use up to eight paragraphs and at most 512
  tokens or 16 KiB for the combined pair. Longer inputs never get a
  categorical verdict based on a truncated prefix.
* On ordinary Ideas reviews, the local check runs after the provider's
  citation checks. It can withdraw support from an already supported claim
  with one exact quote. It leaves joint evidence, disputes, hypotheses and
  decisions alone. A failed check of an eligible quote leaves it unchecked.

`tuning.jsonl`, `holdout.jsonl` and `challenge.jsonl` all informed development.
The latter two exposed problems that shaped the extra training examples
and checks. Only `final.jsonl` was written after fixing the parameters,
cutoffs and paragraph policy. Treat it as regression coverage from here on.
For a new experiment, freeze the new policy and write a fresh test set.

## Reproduce the comparison

From the repository root with Python 3.12 and a separate virtual environment,
use the versions in [requirements.txt](requirements.txt). The explicit
`--fetch` option downloads missing public files. Without it, the evaluator
requires local files, verifies them and runs offline. No hosted inference,
provider token or notes folder is needed.

```sh
python -m pip install -r evals/document-analysis/requirements.txt
models="$HOME/.local/share/chatgsd-evals/document-analysis/models"
python evals/document-analysis/evaluate.py --models "$models" --fetch --split tuning
python evals/document-analysis/evaluate.py --models "$models" --fetch --compare --split final > /tmp/chatgsd-final.json
diff -u evals/document-analysis/results.json /tmp/chatgsd-final.json
CHATGSD_EVIDENCE_MODEL_DIR="$models/large" cargo test --manifest-path src-tauri/Cargo.toml --lib agent::evidence -- --include-ignored
```

The second download adds three comparison models. For the app alone, skip
that command and the diff. The Rust test checks all nine scores on each of
72 tuning pairs and all 216 test judgments against [results.json](results.json)
and [agent-results.json](agent-results.json).
The normal `npm test` checks split separation, file fingerprints and reported
counts without loading any weights. Each entry in `app_verdicts` lists
predictions for the supported, unresolved and contradicted claims, in order.

To reproduce the original two-set fit, run `python evals/document-analysis/evaluate.py --models "$models" --fit`.
It replaces the app's [head.json](../../src-tauri/src/agent/evidence/head.json)
and [parity.json](parity.json) using the training and tuning splits. Numerical
differences across machines can change the head's digest. Review the score
differences and both reference reports together with any accepted head.
Use `npm run model:improve` for experiments that should leave the checkout unchanged.
