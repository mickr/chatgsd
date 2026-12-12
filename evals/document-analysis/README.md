# Does this passage support the claim?

Open **Ideas → Local check** in a saved note. Try the passage “The provider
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
72 tuning pairs and each final verdict against [results.json](results.json).
The normal `npm test` checks split separation, file fingerprints and reported
counts without loading any weights. Each entry in `app_verdicts` lists
predictions for the supported, unresolved and contradicted claims, in order.

To refit intentionally, run `python evals/document-analysis/evaluate.py --models "$models" --fit`.
It replaces the app's [head.json](../../src-tauri/src/agent/evidence/head.json)
and [parity.json](parity.json) using the training and tuning splits. Numerical
differences across machines can change the head's digest. Review the score
differences and update the reference report together with any accepted head.
