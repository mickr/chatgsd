# Training a small local model for the lens labels

A worked example of distillation: teaching a 33M-parameter encoder to label note sentences the way the hosted model does, so it can run on the Mac in milliseconds. Everything here was run on December 4, 2026. The numbers are from that run.

Nothing in the app uses the result yet. This folder is the method, kept so it can be repeated and learned from.

## The idea

The lens already has a good labeller: the hosted model, asked three times, with a vote. It is right on about 93% of sentences in real meeting notes. It is also slow (a network round trip), costs requests, and sends the note off the machine.

Distillation uses that labeller as a **teacher**. It labels thousands of sentences, and a small **student** model is trained to give the same answers. The student has no prompt. Everything it knows about the task comes from the examples.

The student is an *encoder* (the BERT family), not a chat model. An encoder reads the whole sentence at once and returns one decision. A chat model writes its answer a token at a time, and often reasons first. On this Mac that was 2.5 s per sentence for Inkling against 5 ms for the encoder.

## The steps

Run everything from a data folder outside the repository (here `~/.local/share/chatgsd-evals/`), because real notes are private. `$R` is this folder.

```sh
uv venv --python 3.12 venv
uv pip install --python venv/bin/python torch transformers sentence-transformers scikit-learn numpy
```

### 1. Collect unlabelled text that looks like the real thing

- `more/`: 57 real meeting notes, 2,000 sentences. None of the scored notes.
- `synth/`: 300 notes written by the hosted models, 12,800 sentences. `node $R/gen.mjs 300` crosses 20 kinds of note with 30 subjects and 4 writing shapes, so no two prompts match.

### 2. Have the teacher label it

```sh
node $R/label.mjs more silver-real
node $R/label.mjs synth silver-synth
```

Each note is labelled three times with the app's prompt. All three answers are saved for every sentence. A split such as support, support, claim trains the student toward "two-thirds support, one-third claim". Keeping the disagreement is what separates distillation from ordinary training on hard labels: the student learns which sentences are ambiguous.

The run is resumable and costs about one request per four sentences. The gateway allows 120 a minute, so 15,000 sentences take about half an hour.

### 3. Keep three piles of data apart

| Pile | What | Job |
|---|---|---|
| train | 14,800 teacher-labelled sentences | The model learns from these |
| dev | 337 hand-keyed sentences (the tuning notes) | Choosing settings and the best epoch |
| test | 326 hand-keyed sentences (the held-out notes) | One number, read once at the end |

`node $R/export.mjs` builds `data.jsonl` (dev and test) from the key and the saved teacher runs it names at the top; point those names at runs made with the current prompt. `train.py` drops any training sentence that also appears in dev or test.

### 4. Train

```sh
venv/bin/python $R/train.py --probe                                         # baseline: encoder frozen
venv/bin/python $R/train.py --silver silver-real:3 silver-synth --epochs 6 --save runs/a
venv/bin/python $R/ensemble.py runs/a runs/b runs/c                         # average several seeds
```

`train.py` is about 170 lines of plain PyTorch, written to be read top to bottom: load the data, put one new layer on a pretrained encoder, and repeat "predict, measure the gap to the teacher, nudge the weights". A run takes 20 seconds to 5 minutes on an M-series Mac.

The settings that matter, and the defaults used:

- **Learning rate 3e-5.** Pretrained weights hold what the model knows about language. Big steps wreck it. The new top layer alone can take 1e-3.
- **Warm-up, then linear decay.** Start gently while the new layer is still random, finish gently so the model settles.
- **4 to 8 epochs,** keeping the epoch that scored best on dev. Later epochs fit the training set harder and often score worse.
- **`silver-real:3`.** Each real sentence counts three times as much as a synthetic one.

### 5. Score

`train.py` prints dev after every epoch: the student alone, the gateway vote, and the vote with the student settling the sentences the three runs split on. `--final` adds the test set. Use it once, on the setting dev chose.

## What happened

Scores are the share of sentences given a label a careful reader would accept, student alone, on dev unless marked.

| Trained on | Model | Dev |
|---|---|---|
| 337 hand-keyed sentences only | TF-IDF, BM25 nearest neighbours, frozen embeddings | 55–72% |
| 2,000 real, encoder frozen (linear probe) | bge-small, 33M | 67.7% |
| 500 real | bge-small | 51% |
| 1,000 real | bge-small | 78% |
| 2,000 real | MiniLM 23M / bge-small 33M / bge-base 109M | 83.4% / 81–85% / 89.6% |
| 12,800 synthetic | bge-small | 84.9% |
| 2,000 real ×3 + 12,800 synthetic | bge-small, three seeds | 89.6–91.1% |
| the same | bge-small, three seeds averaged | 91.7% |
| the same | bge-base, three seeds averaged | 91.7% |

The held-out test, for the setting dev chose (bge-small, real ×3 + synthetic, 6 epochs):

| | Dev | Test |
|---|---|---|
| Student alone, one seed | 89.6–91.1% | 85.6–88.0% |
| Student alone, three seeds averaged | 91.7% | 86.8% |
| Hosted model, one run | 89.4–90.1% | 85.2–89.6% |
| Hosted three-run vote | 92.7% | 92.8% |
| Vote, student settles splits | 93.3–93.9% | 93.3–94.1% |

The student matches one run of its teacher and stays about six points under the vote. It runs in 5 ms a sentence on CPU and its weights are 134 MB (about a quarter of that once quantised to 8 bits).

## What it teaches

- **Data beats everything.** Same model, 500 to 2,000 real sentences: 51% to 81–85%. With 337 sentences nothing worked.
- **Fine-tuning beats a frozen model by a wide margin** (67.7% to 85.2%). A pretrained encoder knows what a sentence means. Whether it is a claim or a supporting fact is a line it was never asked to draw.
- **Text must look like what the model will meet.** 2,000 real sentences did as well as 12,800 synthetic ones. Synthetic text is filler on top of real text, not a substitute.
- **Bigger stops helping once there is enough data.** The 109M model led by four points on 2,000 sentences and tied on 14,800.
- **Runs differ by about two points from the random seed alone.** A one-point gap between two settings is nothing. Averaging three seeds is the cheapest point or two available.
- **Dev flatters.** Dev said 90–92%; the test said 86–88%. Every choice made on dev (model, weighting, best epoch) leans toward dev's own sentences. Report the set nothing was chosen on.
- **Count the data after every step.** The teacher pass came back with 231 notes of 300 and no error. The Markdown splitter was dropping every list that followed a heading without a blank line. A model trained on broken data does not crash. It comes out quietly worse.
- **More input is not free.** Showing the student the two sentences before made it worse on 2,000 examples (81.9% against 85.2%).

## Second round: more data, and a target of 95%

The first round left the student at 87% alone and the vote at 93%. The second round tried for 95% on the held-out notes.

### Where the ceiling is

A student copies its teacher, so the first question was how good the teacher can get. From runs already saved, a vote over more runs of the hosted model:

| Votes over | Tuning notes | Held-out notes |
|---|---|---|
| 1 run | 90.0% | 88.1% |
| 3 runs | 92.3% | 93.1% |
| 9 runs | 92.2% | 94.5% |
| all saved (12 / 18) | 91.7% | 94.8% |

More runs stop helping after about six. What is left is sentences where the model gives the same answer every time and the key disagrees. More training data cannot fix those. Only the prompt or the key can.

### What was done

1. **A prompt fix** for the two mistakes the model made consistently on the tuning notes: calling a statement an assumption because it says what follows from it or what someone needs, and calling a line that names a topic, scope or date padding. Single runs went from 89.4–90.1% to 91.5–92.0% on the tuning notes and from 85.2–89.6% to 89.8–91.6% on the held-out notes. The vote did not move (93.1% to 93.6% on held-out, inside the noise): those mistakes appeared in some runs only, and the vote was already outvoting them.
2. **More training text from real meetings.** 43 Hex transcripts were turned into 126 meeting notes (5,134 sentences) by `notes-from-transcripts.mjs`, which shows the hosted model a real note as a style example and asks for notes of the transcript in that manner. No derived note is close to a scored note (highest TF-IDF cosine 0.05), so nothing from the test leaked in.
3. **Four training mixes**, three seeds each, compared on dev:

| Mix | Student alone | Vote settled by student |
|---|---|---|
| A: real ×3 + synthetic | 91.7% | 95.3% |
| B: real ×3 + Hex-derived ×1 + synthetic | 91.4% | 95.1% |
| C: real ×3 + Hex-derived ×3 + synthetic | 89.6% | 94.4% |
| D: real ×3 + Hex-derived ×3, no synthetic | 88.1% | 94.5% |

The Hex-derived notes did not help, and trusting them as much as real notes hurt. They are another team's engineering meetings written up by a model: not the text the test is made of. Relabelling the real sentences with the fixed prompt did not change the student either (85.2% against 85.5% on 2,000 sentences).

4. **A rule for combining the two** (`combine.py`, chosen on dev): when the three runs agree, keep their answer; when they split, the student picks among the labels the runs gave.

### The result

Mix A, three seeds averaged, on the held-out notes, over five separate three-run votes:

| | Held-out |
|---|---|
| Student alone | 87.1% |
| Vote alone | 92.6–94.5%, mean 93.6% |
| Vote, student settles splits | 92.9–95.7%, mean **94.7%** |

The combination is worth about one point over the vote and lands just under 95%. The first three votes read 95.3% between them; two more fresh ones read 94.5% and 92.9%, which is why the figure given is the mean of five.

### What it teaches

- **Find the ceiling before climbing.** Twenty minutes of arithmetic on saved runs showed that the teacher tops out near 93–95% however often it is asked.
- **A fix helps a vote only if it removes a mistake made every time.** The prompt fix raised single runs two points and the vote not at all.
- **More data of the wrong kind does nothing.** 5,000 more sentences of real meeting content, from the wrong meetings, bought nothing.
- **A weak model can still improve a strong one.** The student is six points worse than the vote alone and still lifts it, because it is only asked about sentences where the vote is unsure, and its mistakes are different ones.
- **One good reading is luck. Take more.** Three votes said 95.3%. Five said 94.7%.

### The limit that is left

Across both sets the lens and the key disagree on 41 of 663 sentences, mostly on whether a terse bullet is a claim or a supporting fact. One person wrote the key. `node ../review.mjs make …` writes those 41 rows, plus a sample of 40 rows where the key accepts two labels, as a checklist for a second reader; `apply` folds the ticks back into the key. Past this point the key is being measured as much as the model.

## What would move it further

1. **More real notes of the kind the lens will read.** The curve was still rising at 2,000 real sentences, and real text is worth about six times synthetic. Notes written up from other meetings did not count.
2. **A better teacher.** The student can't beat what it copies. Labelling with five runs, or with a stronger model, raises the ceiling.
3. **Hand corrections in training.** A few hundred sentences where a person fixed the teacher, weighted heavily, teach what the teacher gets wrong.

## Shipping it

`export_model.py` packages one copy for the app: the encoder and its top layer in half precision (61 MB), the tokenizer with its 96-token limit saved in it, the class order and confidence cut-offs, and a parity file of 44 sentences from the repository's synthetic corpus with PyTorch's probabilities, so the Rust port can be checked number for number. The app loads it with `candle`, downloads it on request, and has it settle the sentences the three runs split on.

Two things were learned on the way out of the door.

**Weights are not just numbers.** No sentence can be read back out of a classifier, but the word table can be compared with the public model's. It has one row per word piece, and training moves only the rows of word pieces that occur in the training notes. Subtracting the public table from the trained one picked out all 10,086 training word pieces and nothing else: the exact vocabulary of the private notes, names included. The export therefore puts the public word table back. Every other layer is moved by every sentence, so nothing per-word is left. The cost on the tuning notes was one changed answer in 337.

**Pick the copy and its cut-offs on the tuning notes, then read the held-out notes once.** Averaging the three copies' weights into one was no better on the tuning notes, so one copy ships. With the public word table, copy `A-2` settled the tuning notes best (95.5%), and its confidence is worth trusting from 0.8 up (97.9% right there on the tuning notes).

| Held-out notes, the shipped copy | Right |
|---|---|
| Three-run vote | 93.6% |
| Vote, shipped copy settles splits | **94.7%** (mean of five votes) |
| Shipped copy alone, marking only at 0.5 confidence or more | marks 87% of sentences, 90.1% of marks right |

The archive is the `lens-labeller-1.tar.gz` asset of the `lens-model-1` release, which is a pre-release and never the latest, because the app's updater reads the latest release.
