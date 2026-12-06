# Reading lens evals

Scores the reading lens's two model passes against notes whose answers are written down, so a prompt change can be compared before it ships. Runs appear at <https://evals.engineroom.sh>.

## What it runs

Each test is one note from `docs/prototypes/reading-lens/corpus/`, run on Engine Room's three fast models, three times each.

- **Labels**: what each sentence is doing (`claim`, `support`, `assumption`, `hedge`, `commitment`, `recommendation`, `question`, `padding`; `reported` and `concluded` for research notes).
- **Roles**: each sentence's place in the whole note (`main`, `cornerstone`, `key_fact`). A roles run also loses points for more than two main points or for marking over 40% of the sentences.

The provider sends exactly what the app sends. It reads the prompts from `src-tauri/src/agent/lens_prompts/`, the files the app compiles in, and splits sentences with the app's `sentencesIn`. Its output is one line per sentence, `[mark] sentence`, which is also how the note's gutter reads.

Ten notes are for tuning. Three more, whose tests start with `Holdout`, are for checking that a change carries over to notes it was not tuned on.

## Run it

```sh
./run.sh                               # everything, three repeats
./run.sh --filter-pattern Roles        # one task
./run.sh --filter-providers DeepSeek --filter-pattern '^(Labels|Roles)' --repeat 5 -o run.json
node summary.mjs run.json --misses     # the numbers, and what the tuning notes missed
node check-cases.mjs                   # every expected row picks exactly one sentence; no model calls
```

`summary.mjs` prints, per model, set and task: the mean score of single runs, the score after the app's three-run vote (every three-run combination of the repeats), how often the main point was missed, and the median and 90th-percentile time for a whole note.

It calls the Engine Room gateway with the session ChatGSD holds on this Mac, so sign in to Engine Room in the app first. A full run is about 400 requests against the same daily allowance the app uses.

To publish a run, set `EVALS_UPLOAD_TOKEN` to an Engine Room admin token with the `evals:upload` ability (Engine Room admin settings, eval tokens):

```sh
EVALS_UPLOAD_TOKEN=… ./run.sh
```

Without it the run stays local; `npx promptfoo@0.125.1 view` opens it.

## Tweak a prompt

1. Measure first: five repeats on the default model, twice, to see how far the score moves by itself (about 0.01).
2. Change one thing in a file in `src-tauri/src/agent/lens_prompts/` and measure again. Keep it only if it moves the score past that noise; otherwise put the file back.
3. Before shipping, run the `Holdout` tests with the old and the new prompt. A gain that does not show there was fitted to the tuning notes.

Rules that keep the numbers honest:

- A prompt never quotes or paraphrases an eval note. Examples in prompts are written fresh.
- `summary.mjs` shows only totals for the held-out notes. Do not read their misses while tuning.
- Expected rows are not edited to match what a model says.

## Real notes without answers

```sh
node unlabelled.mjs ~/.local/share/chatgsd-evals/meetings out.json
LENS_PROMPTS_DIR=/path/to/other/prompts node unlabelled.mjs <folder> other.json --labels-only
```

`unlabelled.mjs` runs every `.md` file in a folder three times and reports what needs no answer key: how often the three runs agree, how much gets marked, which labels, and how long a note takes. Run it with the old and the new prompt before shipping a change; a change that scores well on the synthetic notes can still make real notes less consistent (dropping the unused `sure` field did). Real notes hold client names and private detail, so keep them outside the repository.

## Real notes with answers

```sh
node unlabelled.mjs ~/.local/share/chatgsd-evals/holdout runs.json --labels-only
node keyed.mjs runs.json ~/.local/share/chatgsd-evals/keys.json            # add --misses for the tuning notes
```

`keyed.mjs` scores an `unlabelled.mjs` output against a key written by hand: the share of sentences whose voted label is one a careful reader would accept, and the same for single runs. The key is JSON, one entry per note file:

```json
{ "note.md": { "set": "tuning", "accept": [["support"], ["claim", "support"], ["-"]] } }
```

`accept` has one row per sentence, in the order `unlabelled.mjs` splits them, listing every label that would be right (`"-"` means no label). List two only where the sentence really reads both ways, and write the key before looking at what the lens says. `set` is `tuning` or `holdout`; misses are printed for tuning notes only. The vote is recomputed from the saved runs, so an old output can be scored under a changed vote rule.

Runs of the same prompt differ by up to four points on about 330 sentences, so compare two prompts over several runs each, and compare two vote rules on the same saved runs. The key and the runs hold the notes' text: keep them beside the notes, outside the repository.

`review.mjs` is a second reader's pass over the key: `make` writes a checklist of the sentences where the lens and the key disagree plus a sample of two-label rows, and `apply` folds the ticks back in, keeping the old key beside the new one.

A roles run asks with the prompt the app would pick (`rolesPromptFor` in `provider.mjs`): `roles_notes.txt` for a note whose lines are at least half list items, `roles.txt` otherwise. `LENS_READER=<name>` stands in for the name the app takes from the writer's profile. A change to either file is checked on both: the synthetic `Roles` tests for arguments and reports, and the writer's ticks for meeting notes.

`distil/` trains a small local model to copy the vote from teacher-labelled notes; its README walks through the method and what it scored. `distil/roles_ticks.py` scores a roles prompt's runs against the lines the writer ticked and accepted, and `distil/roles_pool.py` writes the sheet the writer accepts lines on. `distil/roles_filter.py` trains the filter the app applies after the vote on list-shaped notes, from those sheets and from the thumbs the app collects, and exports its weights to `src-tauri/src/agent/lens_filter.json`. `assert.mjs` grades a `Roles` run on a list-shaped note after the same filter, so the tests score what the app draws: `filter.mjs` is a port of the app's, and the first time it is used it recomputes every parity line in the weights file and throws if a number differs. `summary.mjs` votes, caps the main points at two, and then filters, which is the app's order.
`distil/export_model.py` packages a trained checkpoint into the five-file safetensors bundle, parity reference, and deterministic `.tar.gz` archive the app's installer consumes.

`votes.mjs` holds the app's vote rules (`settle_label` and `settle_role` in `src-tauri/src/agent/lens.rs`) for all three scripts. Change both together.

## Add or correct a case

Cases live in `promptfooconfig.yaml`. Each `expect` row picks a sentence by a fragment (`has`) and says what it should be (`is`; a list means any of them, `"-"` means no mark). `need: true` fails the run outright when that row is missed. A test passes at 80% of its rows (60% for roles, via `pass_at`). Run `node check-cases.mjs` after editing.

The notes are synthetic and the expected roles are one reader's. Where a note has no single thesis, more than one answer is accepted. Real notes with answers you trust are the most useful thing to add; put the note in the corpus folder and a test beside the others.
