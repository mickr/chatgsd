# Training a small local model for the lens labels

A 33M-parameter encoder learns to label sentences from the hosted model's votes and runs on the Mac in milliseconds. The original experiments below are from December 4, 2026.

The app uses the v1 model for local sentence labels and for settling split votes. The [December 12 update](#recognising-assumptions-in-security-reviews) adds a correction for local labels. [Passage and claim checks](../../document-analysis/README.md) have a separate model and evaluation.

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

## Third round: which sentences carry a note

A second question for the same encoder: not what kind of sentence this is, but whether the note turns on it. The teacher is the app's roles prompt, which reads a whole note and picks its main point, cornerstones and key facts. `roles.mjs` asks it, `weight_teacher.py` measures it, `embed.py` saves sentence vectors, `weight.py` trains cheap models on those vectors, `weight_tune.py` fine-tunes the encoder, and `weight_marks.py` scores a few marks a note.

**Measure the teacher before copying it.** Asked the same note again, the roles prompt agrees with itself only moderately: kappa 0.51 on the tuning notes, and a fresh run scores F1 0.63–0.70 against the vote of three others. That is the bar, not 1.0. Inside the noise there is a stable core: sentences all three runs drew (7% of sentences) are drawn again by a fresh run 91% of the time, sentences two drew about half the time, sentences none drew 4%.

**Accuracy is the wrong score when most answers are no.** The vote draws about 17% of sentences, so saying no to everything is 83% accurate. The scores used are average precision, F1 with each note given the teacher's number of marks, and how many of the top three a note are ones the teacher drew.

**A learning curve says when to stop buying labels.** Small models on frozen sentence vectors, scored on the tuning notes:

| Training notes | Average precision | F1 at budget |
|---|---|---|
| 14 real | 0.24–0.28 | 0.27–0.29 |
| 57 real | 0.31–0.35 | 0.32–0.36 |
| 300 synthetic | 0.36–0.38 | 0.37–0.43 |
| 57 real + 300 synthetic | 0.36–0.41 | 0.35–0.43 |
| The note's opening lines, no model | 0.30 | 0.40 |

Six times the data moved the score by about 0.05, and the real notes added nothing over the synthetic ones. The nine tuning notes cannot separate models 0.05 apart.

**Fine-tuning tests whether the input lacked the information.** Training the encoder itself reached average precision 0.42–0.44, and letting a small transformer read the whole note's sentences together was no better (0.40–0.42). Training loss kept falling while the tuning score stood still. So neither data nor the encoder is the limit: the model learns what kind of sentence tends to carry a note and not the whole-note judgment, and a good part of the target is the teacher's own noise.

**Scored as the product would use it, with three marks a note** (fine-tuned, sentence alone):

| | Tuning notes | Held-out notes, read once | Opening lines, held-out |
|---|---|---|---|
| Top three in the 2-of-3 vote | 63% | 59% | 44% |
| Top three drawn by at least one of five runs | 78% | 78% | 63% |
| Top three in the core (four of five runs) | 56% | 37% | 30% |
| Top one drawn by some run | 89% | 89% | 56% |
| Share of the core found by the top five | 58% | 42% | 27% |

It beats marking the top of the note and its first pick is nearly always defensible, but it finds under half of the core in five marks. It does not replace the roles vote, which costs three requests a note. There is still no human key for weight: every number here is agreement with the teacher.

### The teacher against people's marks

Two public corpora carry marks people made, so the roles vote can be scored against them. `public_sets.py` prepares them and `weight_public.py` scores what `roles.mjs` answers; the design (three runs, the app's 2-of-3 vote, chance and opening lines as baselines, the split by agreement) was fixed before the run.

- **AMI** (CC BY 4.0): 16 meetings of 137, one per project, cut into 73 windows of at most 120 dialogue acts. The mark is the extractive summary, the acts one annotator picked as carrying the meeting.
- **GUM** (annotations CC BY 4.0): 120 documents, eight from each of fifteen genres. The mark is a sentence at the top of the hand-drawn discourse tree (`s_prominence` 1).

| Of the sentences the vote draws, people marked | AMI | GUM |
|---|---|---|
| The vote | 65.0% (59–72) | 23.5% (20–27) |
| Chance, same number of marks | 28.6% | 14.7% |
| Opening lines | 33.0% | 10.6% |
| Longest sentences | 59.4% | 20.6% |
| An unpicked sentence of the same length | 40.4% | 14.7% |

| Runs that drew the sentence | AMI, marked by people | GUM, marked by people |
|---|---|---|
| Three | 69.8% | 25.9% |
| Two | 60.8% | 20.6% |
| One | 47.5% | 16.5% |
| None | 24.8% | 12.9% |

**The teacher's idea of weight is related to people's, strongly on meetings and weakly on prose structure.** The more runs agree on a sentence, the more often people marked it, on both corpora, which is the case for drawing only what all three runs draw.

**Length is the confound to rule out.** People mark long sentences and so does the teacher, and taking the longest sentences scores within noise of the vote (+5.7 points on AMI, interval −1 to +12; +2.9 on GUM, −1 to +7). That baseline was not planned; it was added after the first numbers. The vote is still more than length: it and the longest-sentence pick share under a fifth of their marks on AMI, and a sentence it draws is marked far more often than an unpicked one as long. On the real notes length recovers 27% of the vote's marks against 20% by chance, so there it explains little.

**It finds decisions, less so actions.** Drawing 5.2% of acts, the vote draws 27.7% of the acts linked to a decision in the written summary, 10.3% of those linked to an action (58 acts) and 11.9% of those linked to a problem.

**What the numbers cannot say.** AMI has one annotator a meeting, who marks 28% of acts where the vote draws 5%, so recall and kappa (0.13) are held down by the budgets and not comparable with agreement between people. A window is also judged alone while the annotator judged the whole meeting. On GUM the top of the tree is structure: every step of a how-to is at the top, and there the vote scores below chance (21% against 35%). Neither corpus is terse meeting notes.

## Fourth round: learning weight from people's marks

The third round trained on the teacher and stalled on the teacher's noise. This round trains on marks people made, and scores against them. Everything is on AMI, with ICSI as extra training data; the data, splits and models are outside the repository in `~/.local/share/chatgsd-evals/public/`, and `decision.tsv` there has one row per attempt.

**The target.** Of the lines the system draws, at three a window on average, the share people marked. Plain accuracy is no use: people mark 29% of lines, so marking nothing is 71% accurate. Two readings are kept side by side: *on* a marked line, and *on or beside* one (the line before or after). The second was agreed once the first proved to have a ceiling; it is much easier, since 57% of all lines are on or beside a mark.

**Three piles, split by project team** (`weight_human.py split`): 8 teams held out for the test, the other 27 dealt into four folds. `weight_human.py train` cross-fits: four copies each score the fold they did not train on, so every window outside the test has a score from a model that never saw its team, and a fifth copy trains on all four folds for the test.

| Attempt (482 left-out windows) | On a marked line | Verdict |
|---|---|---|
| Remote roles vote, all three runs agreeing | 70% (dev windows) | where the teacher stands |
| Encoder trained on people's marks, one line at a time | 76.3% | kept |
| + a recurrent layer reading the window's lines in order (`--reader`) | 79.7%, about 78.8% over three seeds | kept: +3.5 (1.0 to 5.2) |
| + ICSI, twice the marked lines (`--extra`) | 79.5% | no gain alone |
| + the remote minutes items citing the line as input (`--brief`) | 80.3% | no gain alone |
| + speaker letters (`--speakers`) | 77.5% | dropped |
| + a second target, the share of the window marked (`--density`) | 77.9% | dropped |
| + attention over a person's summary of the meeting (`--summary human:`) | 75.2% | dropped: it memorises meetings |
| + attention over the remote minutes (`--summary`) | 74.6% | dropped |
| Average of the plain, ICSI and minutes readers | 81.3% | kept |
| The same, each line ranked 80% by its own score and 20% by its neighbours' | 80.2%, 90.6% on or beside | kept |

**Read once on the test** (73 windows, 16 meetings, 8 teams; configuration fixed first): 92.2% on or beside a marked line (84 to 97), 84.0% on one (74 to 90). The remote roles vote on the same windows: 77.3% and 62.5%, at 5.2 marks a window.

**What it teaches.**

- **A flat precision curve means missing information.** The first model was 76% right at three marks a window and 79% at one in four windows. Being pickier bought nothing, so no threshold could fix it. The reader gave the curve a slope.
- **The ceiling is the annotator, not the model.** Even the most confident marks are about 85% right. Marks in stretches the annotator marked heavily are 92 to 98% right and in stretches marked lightly 40 to 65%, and neither the text, a second training target nor the remote minutes predicts which kind of stretch it is. 93 of the 105 training meetings were marked by one person; on another annotator's meetings the marks are 57% right. On ICSI, where students marked 13 meetings a second time (quality not vouched for), one person's marks are the other's 28 to 39% of the time.
- **More data did not help; different models did.** ICSI doubled the marked lines and moved nothing. Three seeds of one design average to 77.6%, three designs to 80.2%: an ensemble gains from members that err differently.
- **Tuning for the looser reading games it.** Training or blending straight for "on or beside" reaches 90% by marking filler between two marked lines, and the strict score falls to 61 to 70%. The neighbour weight was capped where the strict score still matched the plain reader.
- **The remote call adds little here.** Blending the roles runs adds 1 to 3 points on 73 windows, inside their noise, and the ensemble without its minutes-fed member scores 90.2% on or beside against 90.6%.

**It does not carry over to written notes, by the teacher's measure.** The same models scored 75 real notes (`weight_human.py score`, then `weight_marks.py`, three marks a note, configuration unchanged from the test). The key here is the roles vote; the writer's own key follows.

| Top three in the 2-of-3 vote | 75 notes | The 18 notes no model trained on |
|---|---|---|
| Two readers, no remote call | 27% (21 to 33) | 30% |
| Three readers | 29% (22 to 36) | 35% |
| Longest sentences | 30% | 26% |
| Opening lines | 25% | 37% |
| Random | 20% | 20% |
| The third round's model, trained on the teacher | | 61% (52 to 72) |

The readers are level with taking the longest sentences. Their scores are also flatter on notes: 41% of lines score above a half against 25% on AMI, and the top picks sit at 0.73 against 0.89. In a transcript most lines are filler and the job is to tell content from talk, which is what the marks taught. In a note every line is already content, and which of them the note turns on is a different question. The teacher is not the writer, so this says the two disagree and not which is right.

**The writer's ticks settle it, and move the problem.** The writer ticked the lines they would act on or repeat on a sheet of the 18 notes, without seeing any marks: 102 ticks in 663 lines, two to eleven a note (`weight_marks.py --ticks`). Three marks a note again, now scored as the share the writer ticked. A random pick should score 16% and a perfect one 98%.

| Top three ticked by the writer | 18 notes |
|---|---|
| The teacher's own ranking (share of runs that drew a line) | 33% (20 to 48) |
| The third round's model, trained on the teacher | 30% (17 to 43) |
| Longest sentences | 30% (20 to 37) |
| Three readers | 19% (9 to 28) |
| Opening lines | 15% (7 to 22) |
| Two readers, no remote call | 13% (6 to 20) |
| Random, one draw | 9% (4 to 17) |

- **The readers trained on meeting marks are at chance on notes.** Ranking every line of a note, a ticked line outranks an unticked one 54% of the time (46 to 61). The teacher manages 64% (59 to 70) and its local copy 62% (56 to 68).
- **The local copy of the teacher loses nothing the writer can see.** Three points in thirty, on intervals that wide, is no difference. Replacing the remote call was the third round's aim, and by this key it holds.
- **The teacher is the limit now.** Of the 118 lines the vote draws, the writer ticked 30%, and the vote draws 34% of the ticks. On 6 notes in 18 none of its top three is ticked. It also leans on a note's opening: its marks sit a third of the way down on average, the ticks halfway. A closer copy of this teacher has nothing left to gain past 33%; the prompt, or the target, has to change.
- **Eighteen notes is a small key.** The intervals above are from resampling notes and most of them overlap. The teacher and its copy are clear of chance; the order among the rest is not settled. One writer ticked once, so how far they would agree with themselves is unknown, and that is the real ceiling.

**Rewriting the prompt against the ticks did not move it, and that says the key is the limit.** On the 9 tuning notes (42 ticks), each prompt asked five times and scored over every three of its runs as the app votes (`roles_ticks.py`):

| Tuning notes, the vote | Lines drawn a note | Drawn lines ticked | Ticks drawn | F1 |
|---|---|---|---|---|
| Today's prompt | 6.0 | 27% | 35% | 0.31 (0.21 to 0.42) |
| Today's, asked again | 6.2 | 26% | 35% | 0.30 |
| Told what carries a meeting note, same roles | 9.6 | 23% | 47% | 0.30 |
| Roles named decision, action, goal, blocker | 15.7 | 18% | 61% | 0.28 |
| The same two with a budget of six lines | 5.6, 5.7 | 28%, 31% | 33%, 38% | 0.30, 0.34 |
| The same two told who the reader is | 5.6, 5.8 | 26%, 29% | 32%, 36% | 0.29, 0.32 |

- **Asking again moves F1 by 0.01; no rewrite moved it by more than 0.03.** Naming outcomes finds far more of the ticks, and draws so many more lines that the share ticked falls. A budget brings the count back and the gain goes with it.
- **Pooling does no better.** The six lines a note that most of all 40 runs drew: 31% ticked, 40% of ticks.
- **Nor does learning from the ticks.** A logistic model on the runs' roles, position, length and who is named, scored on a note it did not train on: 31% and 40%. On sentence vectors alone, 13%, which is chance.
- **Why.** The sheet asked for at most five lines a note. A meeting note holds ten to fifteen decisions, tasks and goals, and the writer ticked five. Most of what the rewrites draw and the writer left is the same kind of line. Exact agreement with a short pick from a long list of fair answers has a low ceiling for any reader.
- **The next key asks a different question.** `roles_pool.py` writes a second sheet: every line today's prompt or a rewrite draws that was not ticked, with two lines a note that none drew as a control, unlabelled and in note order. The writer accepts or leaves each. That scores what the lens is for, the share of its marks the writer wants, and gives each prompt a number a better prompt can raise.

**What it does not show.** Every AMI meeting is a staged meeting about designing a remote control, marked almost entirely by one annotator, and a line is a spoken fragment. The reader is not in the app.

## Fifth round: what the writer wants marked

The fourth round ended on a key that could not tell prompts apart. This round changes the question, then the prompt, then trains on the answers. The sheets, runs and candidate prompts are outside the repository in `~/.local/share/chatgsd-evals/`.

**The measure.** `roles_pool.py` wrote a second sheet over the same 18 notes: the 141 unticked lines that today's prompt or either of two rewrites drew, and two lines a note that none drew, 177 in all, unlabelled and in note order. The writer accepted 66. With the 102 ticks that is 168 lines wanted and 111 turned down. A prompt is scored by the share of its drawn lines the writer wanted, among those they have judged (`roles_ticks.py --accepted`), over every three of five runs. The control lines were accepted 25% of the time (11 to 39), which is what marking at random scores. This is how search engines are judged: nobody can list every good answer, so people judge the pool of what the systems returned.

| Tuning notes, lines drawn that the writer wanted | Two of three runs | All three |
|---|---|---|
| Today's prompt | 60% (49 to 72) | 64% |
| Told what carries a meeting note, a budget of six lines | 73% | 81% |
| Roles named decision, action, goal, blocker, a budget of six | 72% | 77% |
| Reader named, other people's tasks get no role, four named roles | 75% | 85% |
| The same folded back into the app's three roles | 77% | 80% |
| + "leave out what other people are going to do", said outright | 76% | 85% |

The last row was chosen: the rows from 75% up are level, it keeps the app's role names so nothing downstream changes, and it states the rule the writer's verdicts turn on. **Read once on the held-out notes:** 59% to 71%, +12 (−8 to +29). Over all 18: 60% (50 to 68) to 73% (63 to 83), +14 (+2 to +25), at 4.9 lines a note where today's prompt draws 6.5.

**What the writer wants** is their own tasks and deliverables, what was decided, what the work is for, what blocks it, and when it is due. They leave background, findings, what someone thinks, and most of what other people are to do. The prompt has to be told who the reader is to know which tasks are theirs; the app takes the name from the writer's profile.

**A prompt for meeting notes wrecks arguments, so there are two.** Asked of every document, the chosen prompt took the synthetic `Roles` tests from 0.897 to 0.819 on the tuning documents and from 0.953 to 0.696 on the held-out ones. Scoping its meeting rules to "notes from a meeting" inside the one prompt still leaked (0.837, 0.667). The app now picks by shape: a note with at least half its lines in list items gets `roles_notes.txt`, and anything else gets `roles.txt`, unchanged. 74 of the 75 real notes are list-shaped, most above 0.8, and 12 of the 13 synthetic documents have no list at all. With the route the synthetic tests score 0.880 and 0.982. One document changes prompt (0.886 to 0.857); the other twelve are asked with the same bytes as before, and one of those moved from 0.83 to 0.69 between two askings, so compare per document before blaming a change. One tuning note sits at 0.43 and keeps the general prompt, which takes the 18 notes to 73% (62 to 83), +13 (+1 to +24).

**Then a model trained on the verdicts** (`roles_filter.py`). It never draws a line; it drops lines the vote drew. A logistic regression on eight things code can see without reading the line: whether it opens with a short label and a colon, names the reader, holds a figure, where it sits in the note, whether someone else is to do it, whether it ends on a name in brackets, its length, and whether it is a question. The setting was picked on the tuning notes, each filtered by a model trained on the other eight, and the held-out notes were read once with a model trained on the tuning notes alone.

| Lines drawn that the writer wanted | Held-out notes, read once | All 18, each by a model trained on the other 17 | Lines a note, all 18 |
|---|---|---|---|
| Today's prompt, two of three runs | 59% | 60% (50 to 68) | 6.5 |
| Notes prompt, two of three runs | 71% (56 to 85) | 73% (62 to 83) | 4.9 |
| Notes prompt, all three runs | 76% (56 to 95) | 77% (61 to 89) | 3.0 |
| Two of three, kept by the filter | **92% (84 to 99)**, +22 (+9 to +37) | 89% (80 to 96), +16 (+9 to +25) | 3.2 |
| All three, kept by the filter | 97% (92 to 100) | 94% (86 to 99) | 2.1 |

**And a local model learned the new taste.** The third round's student copied a teacher the writer disagreed with. The training notes were labelled again with the routed prompts: the 57 other real notes with the reader named, the 202 list-shaped generated notes with no name, and the 98 prose-shaped ones keeping the labels they had. The new teacher draws 4.9 lines a real note where the old one drew 6.3. The student was then trained the same way as before (`weight_tune.py`, no reader, four epochs) and scored on the 18 notes it never saw, no remote call involved:

| Local model, its top three lines a note | Wanted, of the lines judged | Never judged | If no unjudged line were wanted |
|---|---|---|---|
| Trained on today's prompt | 74% (61 to 88) | 28% | 54% |
| Trained on the routed prompts | 89% (79 to 98) | 13% | 78% |

It also copies the new teacher more closely than it copied the old one: average precision against the vote on the tuning notes went from 0.44 to 0.65. A teacher with a clearer rule is easier to learn. The verdict filter adds nothing on top of it (89% at four lines a note). A third sheet of 45 lines asks the writer about the picks neither sheet covered, which is what the last two columns are waiting on.

**What it teaches.**

- **When a score will not move, question the measure before the model.** Eight prompts and a trained ranker all scored F1 0.3 against five ticks a note. The same prompts spread from 60% to 77% once the writer was asked about the lines they drew.
- **A handful of labels trains a handful of weights.** On 136 judged lines, eight features worked and 384-dimension sentence vectors did not (76 to 78%, no better than the vote alone). The runs' own vote counts added nothing either.
- **What the filter learned is plain.** By weight: opens with a label (+0.53), names the reader (+0.52), holds a figure (+0.37), sits later in the note (+0.33). A line that says `Decision:` or carries a date is the kind the writer acts on.
- **Precision was bought with coverage.** Each step marks fewer lines: 6.5, 4.9, 3.2 a note. The writer ticked about six a note on the first sheet; the filtered lens marks three, and nine in ten of those are wanted.
- **Code for what code can see.** The prompt was already told to leave out other people's tasks and did not always. Checking for a name in the line is exact every time.

**What it does not show.** One writer, 18 notes from two sources that share a house style, judged once. The features are that style's: another writer's notes may not label their decisions. About 8% of the kept lines were never put to the writer; if none of those were wanted, 89% would be 82%. The retrained student is not in the app, and its weights stay outside the repository with the notes they came from.

### The filter in the app, and the loop back

The writer chose to ship the filter. `roles_filter.py export` trains it on every judged line and writes `src-tauri/src/agent/lens_filter.json`: eight weights, the mean and spread each feature is scaled by, the cut-off, and 24 lines written for the file with the features and probability this script gets for each. No line of anyone's notes is in it. `src-tauri/src/agent/lens_filter.rs` computes the same eight features, and a test there checks every one of those lines to nine decimal places, so a feature that drifts between Python and Rust fails the build. Python's and Rust's regular expressions differ on what a word character and a space are; the Rust side spells out Python's classes.

In the app the filter runs on list-shaped notes after the vote. It can drop the line the vote calls the main point: over the 18 notes it dropped 5 of 14, 3 of which the writer wanted, and kept 9, all wanted. That was left alone, since exempting main points costs about two points and the writer can now mark a line themselves.

**The writer's verdicts come back from the app.** A thumb on a line (⌥-click opens it on any line) or on a note's marks as a whole is appended to `{APP_DATA}/agent/lens/feedback.jsonl`, with what the lens drew, what the vote said before the filter, and which version of the weights was running. The file holds the writer's sentences and stays on their Mac. `feedback_file.py` is the one reader of it for the scripts here: the newest thumb on a line or on a set of marks is the one that stands, and a thumb taken back leaves nothing.

**So do the writer's labels.** Selecting lines, or opening a mark's card, lets the writer label a line in each of the lens's three families: a role, a risk, and what the line is doing. A new label replaces only its own family's, so calling a main point a recommendation leaves it a main point. Each label is appended to the same file with what the sentence labeller and the roles call made of the line. `feedback_file.line_labels` reads them, optionally for one family. `train.py --feedback` swaps the teacher's target for the writer's label on those sentences and weighs each five times a teacher sentence (`--feedback-weight`), the hand corrections the first round asked for. A role label newer than the line's thumb also stands as a thumbs-up, so `roles_filter.py` and `weight_tune.py` take it with no change. Risk labels are kept but nothing trains on them yet: the risk prompt is scored against hand-reviewed gold in `../autoresearch/`.

```sh
cd ~/.local/share/chatgsd-evals
FEEDBACK="$HOME/Library/Application Support/ai.chatgsd.desktop/agent/lens/feedback.jsonl"
SHEETS="weight-review.ticked.md weight-review.ids.md lens-accept.ticked.md lens-accept.key.json"
FILTER=<repo>/evals/reading-lens/distil/roles_filter.py
venv/bin/python -I -B $FILTER feedback "$FEEDBACK"                                  # what the shipped marks scored, per weights version
venv/bin/python -I -B $FILTER $SHEETS <reader> tune runs-routed-all --feedback "$FEEDBACK"     # each note by a model trained on the others
venv/bin/python -I -B $FILTER $SHEETS <reader> export runs-routed-all <repo>/src-tauri/src/agent/lens_filter.json --feedback "$FEEDBACK"
(cd <repo>/src-tauri && cargo test --lib agent::lens_filter)                        # the app still agrees with the script
(cd <repo> && npx vitest run evals/reading-lens/filter.test.mjs)                    # and so does the copy the evals grade with
```

- **`feedback` is the number that matters from here on.** For each version of the weights it gives two shares, on notes no sheet covered: of the marked lines with a thumb of their own, how many the writer wanted, and of the notes whose marks got a thumb, how many were right. Judge a retrain by the second, since a thumb on a note's marks covers every mark on it. The first is biased: people rate the line that annoys them, and the file says nothing about the marks they never touched. Until the first thumb there is no file, and the script says so.
- **`tune` before `export`.** Export trains on everything, so it has nothing left to test on. Tune's score, with each note filtered by a model that never saw it, is the estimate for the weights export writes.
- **A thumb on a note's marks is a score, not a label.** The first version counted a thumbs-up as a wanted label for every line marked then, and a thumbs-down as nothing. `roles_thumbs.py` plays both thumbs out on the 18 notes, where the answer for every line is known. It deals the notes three ways a thousand times: some train a filter from their line verdicts, some are shown to the writer with that filter and get one thumb for the lot, and the rest score the filter each rule ends up with.

  | 4 notes with line verdicts, 10 with one thumb, 4 to score | Wanted | Lines a note | Lines against the first row |
  |---|---|---|---|
  | The notes with line verdicts alone | 84.6% | 2.96 | |
  | Thumbs-up lines count as wanted (the first version) | 83.5% | 3.37 | +0.41 [+0.00, +1.30] |
  | And thumbs-down lines as unwanted, at half weight | 84.4% | 2.99 | +0.03 [-1.00, +1.00] |
  | And thumbs-down lines as unwanted, at full weight | 84.5% | 2.56 | -0.40 [-2.40, +1.00] |
  | The writer's own verdict on each of those lines | 83.9% | 3.17 | +0.21 [-0.57, +1.15] |

  No rule moved the share wanted by more than about a point, and the intervals are wide (13 points down to 8 up for the first version). That held when the notes were dealt 6, 6 and 6 or 9, 5 and 4. What the rules did move is how many lines the filter keeps. Thumbs-up lines are all positives, so every one of them nudges the filter toward keeping more: it kept fewer in one or two deals in a hundred. Thumbs-down lines push the other way, and at half weight the two cancel, which leaves the filter where it started. Half is also the honest weight: of the lines the writer had judged in a thumbs-down note, 51% were ones they wanted, so calling them unwanted is a coin toss.

  Even the true verdict on each of those lines moved nothing. Eight weights have learned what they can from a hundred lines, and three more lines a note of the same kind do not change them. So neither thumb on a note's marks trains the filter now. `feedback` reports them as the share of notes whose marks were right, which is the number a retrain should be judged by, and after a thumbs-down the app asks which line, since a thumb on a line is a label. The intervals are over deals of the same 18 notes, so they say how much the answer depends on the deal, not how it would move with other notes.
- **A line the writer added is the other half of the signal.** The sheets could only say which drawn lines were wrong. A line marked by hand says what the lens missed, and the report separates the ones the vote drew and the filter dropped, which the filter can learn from, from the ones the vote never drew, which only the prompt or a retrained student can fix.
- **The student can read the file too, and nobody knows yet whether it helps.** `weight_tune.py --feedback` makes the rated lines of each note one more training step: each line keeps the place it had in its own note, and its target is the thumb where a labelled note's targets are the teacher's. It is checked to run (four rated lines of two notes joined five generated notes, and the loss fell), not to improve anything. The only notes with verdicts are the 18 the student is tested on, a few hundred lines are little against the 357 notes it learns from, and telling a real gain from the difference between two seeds would take about 18 trainings. It does not work with `--reader`, which has to see a whole note where the file holds only the lines that were rated.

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

## Recognising assumptions in security reviews

On December 12 we froze the shipped encoder and classifier and trained a
small correction to the assumption score. No new download is needed for an
existing v1 install. The correction only runs in **Local model only**. It
leaves every confident v1 decision in place, skips truncated sentences and
only adds an assumption when the adjusted score reaches 0.8. Assisted
tie-breaking still uses the original probabilities.

Training used 252 invented sentences in [assumptions-train.tsv](assumptions-train.tsv),
including observed facts, questions and instructions that mention or
challenge an assumption. We also asked the correction to preserve v1's
probabilities on the 12,829 previously generated sentences from 300
synthetic notes. The new fit uses no work documents or reader feedback.
The original v1 model's training history is described above.

The correction uses 384 features from the first word piece and 359 learned
weights for word pieces seen in at least two training examples. Each counts
once per sentence. Both the model and tokenizer must match v1. In five
folds holding out whole synthetic notes, all 12 additional solid assumption
marks agreed with at least two earlier teacher votes. That comparison
informed model selection. The teacher can be wrong.

| Invented sentence set | Original correct / solid | Updated correct / solid | Assumptions marked solid after fitting |
| --- | ---: | ---: | ---: |
| 60 development sentences | 32/33 | 40/41 | 8/12 |
| 72 sentences used to evaluate the first correction | 37/37 | 46/46 | 9/12 |
| 90 fresh sentences after freezing this version | 45/46 | 56/57 | 11/15 |

V1 gave no solid assumption marks on any of these sets. The 72-sentence
check exposed a recall problem and motivated the second round of training.
Only [security-final.tsv](security-final.tsv) was fresh for the last
comparison. It covers a design review, an incident and a vendor assessment,
30 sentences each. Top-label accuracy on those 90 went from 69 to 79.
The updated reader still missed four assumptions at the solid threshold.
It doesn't verify the truth of a premise.

Run from the repository root with Python 3.12, the
[evaluation dependencies](../../document-analysis/requirements.txt) and
`CHATGSD_LENS_MODEL_DIR` set to the unpacked v1 folder.

```sh
python evals/reading-lens/distil/assumptions.py --model "$CHATGSD_LENS_MODEL_DIR"
cargo test --manifest-path src-tauri/Cargo.toml --lib agent::lens_model::tests -- --include-ignored
```

Scoring needs only the v1 files and the bundled [correction](../../../src-tauri/src/agent/lens_model/assumption.json).
To rebuild the correction, add `--fit "$SILVER_SYNTH" --validate` to the Python
command. It requires the original local folder of synthetic notes, checks
the corpus fingerprint, counts agreement by held-out note and replaces the
bundled correction. It skips the two later sentence sets during fitting.
