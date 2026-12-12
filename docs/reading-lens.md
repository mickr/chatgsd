# Reading lens

Most of what a writer reads in ChatGSD was written by a model: agent replies, research reports, meeting summaries, imported documents. That text is fluent, evenly confident, and padded. The reading lens marks what each sentence is doing and what stands behind it, so the reader can find the few sentences that need checking or acting on.

Status: built for the note editor, December 4, 2026. Backing checks, three-run meaning labels with per-sentence caching, note toolbar toggle, summary strip, and mark popover are implemented on the note; grammar, substance view, lenses, Jev, agent replies, and context-center previews remain out of scope.

## What success looks like

A reader with the lens on catches more planted errors, faster, than a reader without it. That is the acceptance test (see "Proving it"). Stable labels and pretty colours are necessary and not sufficient.

Not in scope: colouring every part of speech, grading the writer's style, or rewriting anything. The lens only marks and offers actions.

## Three layers, by how far each can be trusted

| Layer | Source | Certainty | Mark |
|---|---|---|---|
| Backing | Reads recorded in this conversation | Exact | Solid |
| Grammar | Local parser | Deterministic | Solid, quiet |
| Meaning | DeepSeek V4.1 Flash through Engine Room | Judgement | Light; dotted when unsure |

A stronger layer overrides a weaker one on the same span.

### 1. Backing

Applies only to text the agent wrote in this app, where the transcript records what it read.

Code pulls the specifics out of each sentence: numbers, dates, money, percentages, quoted strings, URLs, and capitalised names. Each specific is checked with the rule `outsideReadHolding` already applies to source-card quotes (`src/lib/agent/citations.ts:133`): it must appear in the result of an `mcp_call` or `context_read`, and not in what that call was sent.

Three outcomes per specific:

- **Found**: solid mark; clicking opens the read at that place.
- **Not found**: the specific is the model's own. This is the mark the reader most needs.
- **Can't tell**: the panel keeps 30k characters of outside results, so a specific from further into a long read can't be checked. Say so; never show it as not found.

Limit to state plainly in the UI: this checks specifics word for word. Whether a paraphrased sentence is faithful to its source is judgement and belongs to the meaning layer.

Research pages and other notes read are not vouching sources today. Whether to add research's opened pages is an open question below.

### 2. Grammar

Local, instant, sends nothing anywhere.

- **Main clause**: subject and main verb of a long sentence (over about 25 words) stay full strength; the rest dims slightly.
- **Missing doer**: a passive with no agent ("the deadline was moved").
- **Buried verb**: a noun doing a verb's job ("make a decision on the implementation of").
- **Modal**: will, must, should, could, might. Not marked on its own; it feeds the commitment and hedge labels.

Needs a dependency parser that runs in the app. Which one is an open question.

### 3. Meaning

Flash picks one label per sentence from a fixed list. It never invents a label and never chooses a colour; the app owns both.

| Label | Means | Is | Is not |
|---|---|---|---|
| Claim | A conclusion, judgement or generalisation the reader is asked to accept | "Churn fell because of the pricing change." | "Churn was 3.2% in May." (an observed fact; support) |
| Support | A specific observed fact that could be checked: a number, event, test result, example or quotation | "Monthly churn went from 4.1% to 3.2%." | "This is a significant improvement." (a judgement; claim) |
| Assumption | Taken as given, not argued or evidenced | "Since enterprise buyers won't self-serve, …" | Any sentence the model found unclear |
| Hedge | Weakens its own commitment | "This may be related to the migration." | "Churn fell in March." (plain past fact) |
| Commitment | Someone will do something | "Dana will send the contract by Friday." | "The contract could be sent Friday." (an option; hedge) |
| Recommendation | What should be done or how something ought to behave, with no one named as doing it | "Route the request to the owning window." | "Dana will route the request." (commitment) |
| Question | Left unsettled | "Whether legal needs to review is unclear." | A rhetorical question the next sentence answers |
| Padding | Removing it loses nothing: filler, or a sentence that only announces or sums up | "It's worth noting that there are several factors to consider." | A short sentence that carries a fact |

Sentences that fit nothing get no label. That must be common; a lens that marks everything marks nothing.

Request and reply:

- About twelve sentences per request, whole paragraphs at a time, with the last few sentences before them for context and the label table above as the fixed instructions. One request per paragraph is too many: the gateway allows 120 requests a minute for the whole account, the app's own included, and a 3,700-word document has 127 paragraphs.
- The app splits the paragraph into numbered sentences. The reply is one JSON object, `{"labels":[{"n", "label", "sure"}]}`, and a number outside the paragraph is dropped. The model never supplies text or positions, so nothing has to be located.
- The instructions carry a worked example of the answer. Without one, Flash sometimes answered with a description of the format instead of labels.
- Cached by a hash of paragraph text plus vocabulary version, so unchanged text keeps its marks without a call. The gateway's completion request has no temperature setting, so repeat runs on the same text can differ; the cache is what keeps marks still.
- A sentence marked `sure: false` is drawn dotted. In the first test that flag picked out most of the sentences whose label changed between runs.

For the agent's own replies, the agent also tags its claims and how sure it is as it writes, the way trace steps already carry `sure`. Flash then reads the reply cold. Where the two disagree, show that: a sentence the agent called solid and Flash read as an assumption is the one to check.

## What a mark lets the reader do

| Mark | Action | Uses |
|---|---|---|
| Specific not found | **Check it**: research that one claim | `research` |
| Commitment | **Pull out**: add as a task with owner and date | Insert after the writer's paragraph, as `bringBack.ts` does |
| Missing doer, Question | **Ask**: send the question to the agent | Panel composer |
| Assumption | **Confirm** / **Correct** | Trace clarifications, `realign`, `meaning-` memory |
| Padding | Folded in the substance view | — |

A writer's correction to a label is saved against that text and wins over the model from then on.

## Views

- **Summary line** above the text: "14 claims · 5 specifics found, 3 not · 2 commitments · 1 question".
- **Substance view**: folds padding; the folded text is one click away and never deleted.
- **Lenses**: Decide (claims, support, assumptions), Act (commitments, questions, missing doers), Check (backing). One at a time; the rest dims.
- **Meaning diff** between two versions of agent text: hedge dropped, claim strengthened, commitment added, specific no longer backed.

Marks are underlines and margin ticks, not filled backgrounds. The lens is off until switched on.

## Where it renders

- **Notes and project files** render marks as ProseMirror inline decorations (`src/components/editor/ReadingLens.ts`), with ranges mapped through edits (`inclusiveStart: false, inclusiveEnd: false`) and dropped if their text is deleted.
- **Agent replies and context-center previews** render through `@pierre/words` (`src/components/agent/AgentMarkdown.tsx`) and do not run the reading lens.

## Privacy

Sentence labels and whole-note reading are opt-in. **Settings → Integrations → Reading lens → Local model only** uses the installed classifier and skips both hosted paths, including when a signed-in account is available or the installation is missing. Notes with citations keep the same general vocabulary in this mode.

Vote and assisted sentence checks use Engine Room. The separate whole-note pass for main ideas and risks uses ChatGPT when the account is ready and plan use has been confirmed. Backing checks run locally. An explicit **Check it** action starts an agent conversation and uses its selected provider. The lens setting doesn't change chat, coediting or other Ideas actions.

## Build order

1. **Backing** on agent replies, with Check it. All exact, no new model calls.
2. **Meaning** on agent replies: vocabulary, cache, lenses, summary line, substance view.
3. **Self-tagging** and the disagreement mark.
4. **Grammar** layer.
5. Context-center previews, then notes.
6. Meaning diff.

Step 2 starts only after the tests below pass on real documents.

## Proving it

Two tests, both on real reports and summaries the app has produced.

1. **Do the labels hold still?** Run the vocabulary over 10–15 documents, three times each with the cache off. Measure how often a sentence gets the same label, and read the disagreements. Low agreement means the definitions need work, not the UI.
2. **Does it change what a reader catches?** Plant in each document: two wrong numbers, one claim with no support, one commitment buried mid-paragraph. Count how many the lens marks. Then time a reader finding them with and without it.

Failing test 2 means the feature is not worth building past step 1.

## First test, December 3, 2026

`docs/prototypes/reading-lens/lens.mjs` ran test 1 and the marking half of test 2 on five synthetic documents (71 sentences, 42 with a known label, 10 planted wrong numbers), three runs each on DeepSeek V4.1 Flash. Results are in `out/results.json` beside it.

| Measure | Result |
|---|---|
| Same label in all three runs | 58 of 71 sentences (82%) |
| Known sentences given the expected label | 116 of 126 run-labels (92%); 36 of 42 in every run; 40 of 42 by majority |
| Disagreements that were label versus no label | 10 of 13 |
| Planted wrong numbers marked not found | 10 of 10, no false alarms |
| Time | 75 requests in 5 seconds |

What it showed:

- **Claim is the weak label**: 67%, against 93–100% for the others. Flash drifts between claim, support, assumption and nothing for a bare assertion.
- **Most instability is whether to label, not which label.** Introductory and closing sentences flip between padding and nothing.
- **Flash labels nearly everything**: 66 of 71 by majority. The corpus is dense by design, so this needs checking on real text.
- **`sure: false` is a usable signal**: 8 of the 12 sentences so marked changed between runs, against 5 of the other 59.

What it did not show:

- The documents are synthetic, written by the same hand as the vocabulary, with plants chosen to be clear. One document, `churn-report`, reuses the vocabulary's own example sentences; without it the figures are 46 of 56 unanimous and 90 of 99 run-labels correct. Real reports will score lower.
- Nobody read with and without the lens. That half of test 2 is still to do.
- The backing check compares digits. A source that spells a number out ("seven percent") would make a correct "7%" look unfounded; the corpus has no such correct figure, so this went unexercised.

Both definitions were tightened for the second test below; padding now includes sentences that only announce or sum up.

## Second test: real codebase analyses, December 3, 2026

Run on `docs/note-agent-use-cases.md` and `docs/prototypes/engineering-review/Compatibility and writing regressions.md`: 354 sentences, three runs, twelve sentences a request. No known labels, so this measures stability and what the labels look like on real text. No research report was available: the saved conversations on this Mac hold none.

| Vocabulary | Same label in all three runs |
|---|---|
| As first tested, claim and padding tightened | 212 of 354 (60%) |
| Plus Recommendation | 283 of 354 (80%) |

The synthetic corpus, rerun with the final vocabulary: 66 of 71 stable (93%), 122 of 126 run-labels correct, Claim at 83%.

What it showed:

- **The first vocabulary had no word for the most common sentence.** 137 of 354 sentences are recommendations. Without the label they scattered across commitment (63, none of them naming anyone), claim, padding and nothing.
- **A codebase analysis is three things**: support 38%, recommendation 39%, claim 13%. Hedge, assumption and question together marked 8 sentences. On this kind of text the lens mainly separates what was observed, what was concluded and what is proposed.
- **What still moves is ambiguous to a person too.** The commonest splits are claim against support (15) and claim against recommendation (11), on sentences such as "The PR appears when the forge confirms creation", which reads as either how the app behaves or how it should. Short fragments from table cells and titles are less stable (72%) than full sentences (83%).
- **`sure: false` held up**: 44 of the 69 sentences so marked changed between runs, against 27 of the other 285.
- **Accuracy by reading**: of 40 stable labels sampled at random, I would dispute two or three. One reader, no second opinion.
- **Code references**: all 12 `path:line` references resolve to a file with that many lines. That checks the reference exists, not that the sentence describes it correctly.

Changes this forces: Recommendation joins the vocabulary; titles and table-cell fragments should be left unmarked; and the vocabulary should be tested per kind of document before it is trusted on that kind.

## Third test: public research reports, December 3–4, 2026

Five reports written by Claude 3.7 Sonnet with web search, from the DeepResearch Bench repository (Apache-2.0): Kubernetes autoscaling, chub mackerel prices, a Netflix adaptation, Obsidian plugins, Parkinson's warning signs. 440 sentences, three runs, final vocabulary.

The first attempt did not run: the earlier tests had used the account's daily Engine Room allowance (500 requests then), and the gateway refused everything until the limit was raised.

| Measure | Result |
|---|---|
| Same label in all three runs | 303 of 440 (69%); by report 61% to 89% |
| Majority labels | support 171, claim 151, recommendation 49, none 26, hedge 16, padding 12, commitment 8, assumption 5, question 2 |
| Disagreements between claim and support | 43 of the 103 two-label splits |
| Marked `sure: false` at least once | 199 of 440; 100 of those changed between runs, against 37 of the other 241 |
| Sentences in a paragraph that carries a citation | 383 of 440 (87%) |
| Sentences with their own citation marker | 141 of 440 (32%) |
| Claims with no citation marker of their own | 103 of 151 |

What it showed:

- **Claim against support is the wrong line for research prose.** A sentence such as "PredictKube integrates with KEDA as a component on the client side" is a checkable fact and also the report's own summary of a source. Flash splits on these, and so would two readers. The distinction a reader of research needs is closer to "the source says this" against "the report concludes this".
- **The unsure flag stops being useful here.** It marked 45% of sentences. It still predicts instability, but a mark on half the text is not a mark.
- **Accuracy by reading**: of 36 stable labels sampled at random, I would dispute three or four, mostly how-to sentences labelled recommendation.
- **These reports cite by paragraph.** A marker at the end of a paragraph covers three or four sentences, so the text does not record which sentence a source backs. None of the cited pages were fetched, so nothing here says whether a figure matches its source.
- **Stability varies by kind of document**: synthetic 93%, codebase analysis 80%, research report 69%.
- **Cost is a design constraint.** The gateway counts requests, not tokens, and the same allowance serves the app. The meaning layer needs its own budget, the cache, and marking on demand for the passage in view.

Changes this suggests: for research reports, replace claim/support with reported/concluded and let the citation marker, which is exact, decide "reported" wherever one is present.

## Fourth test: is it the prompt, and Flash against Jev, December 4, 2026

**Prompt.** On the five research reports, the same prompt on Kimi K3 Fast gave 67% stable against Flash's 69%. Rewording two labels on Flash, claim and support to reported ("a source says this") and concluded ("the report itself concludes this"), gave 82%. So the wording moves the result and the chat model does not. The examples for the two new labels were taken from these same reports, which gives away four or five of the 440 sentences.

**Jev.** TypeSafe's Jev (`jev-1.14.0`) takes text and a set of questions and returns one option per question with a probability for each. It was given one choice question per sentence, with the same label definitions as its options plus an explicit "none", twelve sentences a request, three runs.

| | Flash | Jev |
|---|---|---|
| Synthetic: known labels correct | 97% | 76% |
| Synthetic: same label in all three runs | 93% | 100% |
| Codebase analyses: same label in all three runs | 80% | 97% |
| Research reports, reported/concluded: same label in all three runs | 82% | 96% |
| Research sample (50): acceptable label, judged blind | 47 (94%) | 38 (76%) |
| Codebase sample (28): acceptable label, judged blind | 22 (79%) | 21 (75%) |
| Both models give the same label | 285 of 440 research sentences, 282 of 354 codebase sentences | |

The judging: 78 sentences drawn at random, labelled by one reader (the author of this note, an AI model) without seeing either model's answer, with a second acceptable label recorded where a sentence is truly two things. Each model's majority label over three runs was scored against that. The sample and labels are `out/sample.json` and `out/judge.json`.

What it showed:

- **Flash is more accurate, Jev is more repeatable.** Jev's errors are systematic: it calls plain medical or product facts "concluded", calls assumptions and padding "claim", and labels "Let me search for…" a commitment.
- **Each model knows when it is right.** Jev at a confidence score of 0.8 or more: 30 of 31 acceptable; below: 29 of 47. (The score is not the chosen option's probability: with two options it is the gap between them.) Flash where all three runs agree: 62 of 63 acceptable; where they differ: 7 of 15. A mark drawn only in those cases would be right about 97% of the time with either model.
- **Jev gets that signal in one call; Flash needs three.**
- **Removing the chat-style examples from Jev's options changed nothing** (research sample 39 of 50, synthetic 69%). No other Jev wording was tried, and the definitions were tuned over three rounds against Flash, so the comparison leans Flash's way.
- **Cost**: one pass of 440 sentences was about 300,000 input tokens on Jev, because every question repeats the option list: about a cent at the listed $0.042 per million. Latency was about 170 ms a request.

Standing: Flash for the label, with agreement across runs or Jev's probability deciding whether the mark is drawn solid, dotted or not at all. Not settled: whether Jev improves with questions written for it (one true/false question per label, for instance), and a second human judge.

## Fifth test: each model for what it is good at, December 4, 2026

Three things were tried: Jev with questions written for it, Jev confirming Flash's label, and Jev choosing the vocabulary. A second sample of 50 sentences was drawn (none from the first) and labelled blind before any of these ran: `out/sample2.json`, `out/judge2.json`. Figures below pool both samples, 128 sentences.

| Labeller | Acceptable label |
|---|---|
| Flash, one run | 118 of 128 (92%) |
| Jev, one pick-one question per sentence | 103 of 128 (80%) |
| Jev, one true/false question per label | 83 of 128 (65%) |

| Draw the mark solid when… | Acceptable | Share of sentences |
|---|---|---|
| Flash's three runs agree | 99 of 103 (96%) | 80% |
| One Flash run and Jev's pick agree | 87 of 90 (97%) | 70% |
| Jev's confidence score is 0.8 or more (Jev's label) | 56 of 57 (98%) | 45% |

Choosing the vocabulary from a document's first 2,000 characters, research report or anything else: 31 of 35 right, identical on all three runs. All 14 non-research documents were right at a confidence of 1.00. The four misses were Gemini-written research reports whose openings name no sources, each at a confidence of 0.26 or less.

What it showed:

- **Questions written for Jev made it worse.** True/false questions fixed assumptions (20% to 80–100% on the synthetic set) but a sentence then meets several conditions at once, and neither way of choosing among them, likeliest or most specific first, held up: 66% and 68% on the synthetic set.
- **Jev is not the labeller, on any wording tried.** On the second sample the gap was smaller (44 of 50 against Flash's 47) than on the first.
- **Jev works as the second opinion.** Agreement with one Flash run is as reliable a signal as three Flash runs agreeing, in two calls instead of three, and it gives the same verdict every time.
- **Jev works as the router, with its confidence as the escape hatch.** A low score is the cue to look further into the document before choosing.

Standing design: code for what is exact; Jev picks the vocabulary; Flash labels; Jev labels the same batch and agreement draws the mark solid, disagreement dotted. Flash alone with three runs is the fallback and gives the same accuracy.

Still one judge, and the same judge wrote the definitions and Jev's questions.

## Sixth test: tuning the prompts against evals, December 4, 2026

Setup: `evals/reading-lens/`, thirteen synthetic notes with written answers (ten for tuning, three held out), scored on DeepSeek Flash at five repeats per note. Two baseline measurements differed by 0.008, so a change had to move the score by more than about 0.02 to count. One change per measurement, kept or reverted. Then the same prompts were run over 18 real meeting notes pulled from Engine Room (663 sentences, kept outside the repository), which have no answer key.

| | Before | After |
|---|---|---|
| Labels, tuning notes, single run | 0.943 | 0.994 |
| Labels, tuning notes, after the three-run vote | 0.945 | 0.997 |
| Labels, held-out notes, single run (36 runs each) | 0.951 | 0.980 |
| Real notes: action items with a named owner labelled commitment | 31 of 47 | 45 of 47 |
| Real notes: sentences where all three runs agree | 67% to 74% | 66% |
| Roles, tuning notes, after the vote | 0.885 | 0.895 |
| Roles, held-out notes, after the vote | 0.877 | 0.964 |
| Roles, main point missed after the vote, tuning notes | 18 of 200 | 7 of 200 |
| Time for a whole note, median | 0.7 s labels, 0.3 s roles | unchanged |

The label "before" is 0.943, not the 0.965 first measured: three examples in the label prompt had been copied from eval notes, and replacing them cost 0.022. That was the first change.

What was kept:

- **Assumption**: the definition names its openers (since, because, given that, assuming) and says the sentence stays an assumption when it goes on to conclude or instruct. Missed assumptions went from 10 of 50 runs to 1.
- **Padding**: now includes pleasantries, general remarks that would fit any document on the subject, and verdicts with nothing specific in them. 0.960 to 0.989.
- **Commitment**, found on the real notes: a task with its owner named after it ("Send the contract (Dana)") or before it ("Dana to send the contract") is a commitment. Meeting notes write nearly every action item this way, and a third of them were being called recommendations.
- **The roles vote**, a code change. A sentence two runs marked under different names (key fact in one, cornerstone in another) used to get nothing, and a key fact needed all three runs. Now two runs that mark a sentence keep it. This was scored offline on saved runs and held on the notes it was not designed on.

What the real notes overturned: removing the `sure` field from the label answer. The app never reads it, the synthetic score held without it, and a note came back about 60 ms sooner. On the real notes three-run agreement fell from about 70% to 61–64%, so the field is back. Writing it seems to make the model commit.

What was tried on the roles prompt and reverted, seven changes in all: dropping the `supporting` role (supporters got promoted instead), a budget for key facts, a stricter definition of the main point, choosing the main point first in a list-per-role answer, writing a one-sentence gist first, a rule separating cornerstone from key fact, and a worked example. The worked example looked best on the tuning notes (0.886 to 0.917 per run, over-marking 30 cases to 3) and was worse on the held-out notes (0.950 to 0.900), so it went too. The roles prompt is unchanged.

What the real notes look like through the lens: 90% of sentences get a label, because terse meeting bullets are nearly all facts, tasks or decisions (recommendation 191, support 179, commitment 108, claim 85; padding 8). With that much marked, the labels say less than they do on prose. Roles mark 18% of sentences, and a main point survives the vote in 16 of 18 notes. Run-to-run disagreement on these notes is mostly a fact being labelled support in one run and nothing in another.

Across models with the final prompts on the synthetic notes, GLM and Kimi label about as well as Flash (0.99 on the tuning notes) and take three to four times as long for a note. Flash stays the default.

Limits: the scored notes are synthetic and short, the expected roles are one reader's, and three held-out notes is a small check. The real notes have no answer key, so they show consistency and one checkable pattern, not accuracy. The incident note's expected main point is disputed by all three models in the same way, which may be the answer key and not the models.

## Seventh test: real notes with an answer key, December 4, 2026

Goal: 90% of sentences in real notes labelled the way a careful reader would. Setup: the 18 Engine Room meeting notes from the sixth test (663 sentences, kept outside the repository) with a hand-written key, one row per sentence listing the labels a reader would accept. 252 sentences accept two, because a terse bullet often reads as either a fact or a judgement. The key was written before looking at what the lens said. Nine notes are for tuning (337 sentences) and nine are held out (326); only totals were read for the held-out nine. Scored by `evals/reading-lens/keyed.mjs`.

| Held-out notes, after the vote | Share of sentences right |
|---|---|
| Prompts as the sixth test left them, majority vote | 81% to 85% (four runs) |
| Fragment rule in the prompt, majority vote | 85.6% to 89.6% (six runs) |
| Fragment rule and the new vote | 90.8%, 94.5%, 93.6%, 93.6% (four fresh runs) |

On the tuning notes the same three steps read 84% to 86%, 90% to 91%, and 92.0% to 93.8%. A single run is right 85% to 90% of the time, and all three runs agree on 74% to 78% of sentences, up from 66%.

Two changes got there:

- **A fragment rule in the label prompts.** Notes are fragments and bullet points. The prompt now says to label a fragment as the sentence it stands for, that a line stating how things are, what happened or what was agreed is support however short, and that padding and assumption are not for flatly stated facts. Before it, the model left such lines unlabelled or called them claims.
- **The vote** (`settle_label` in `lens.rs`). A label two runs share still wins. When no two runs share one, the first ordinary label any run gave is kept, in the order recommendation, support, claim, commitment; a rarer label (assumption, hedge, question, padding) still needs two runs. The old vote dropped every sentence without a two-run majority, and on these notes the usual split is one run saying support and two saying nothing. The rule was chosen on the tuning notes and the synthetic notes from five candidates, then checked once on saved held-out runs (87.4% and 89.3% became 92.3% twice) before the fresh runs above. Scored on the same runs, it beats the majority vote by 3 to 7 points on the held-out notes.

A label that won on a split now draws dotted even when only one run gave it, so the popover says the passes did not all agree instead of naming a count. How often each kind is right on the tuning notes: all three runs 96% to 97%, two of three 83% to 88%, one of three 80% to 85%.

The synthetic notes did not move: the tuning notes score 0.997 after the vote (0.994 with the majority vote on the same runs) and the held-out ones 0.980 for a single run, 0.989 after the vote. Time for a note is unchanged; the vote costs nothing and the prompt grew by one paragraph.

What was tried with a local model: Inkling 2 Mini on this Mac's oMLX server. It always reasons before answering. Six request settings were tried and the lowest still spent 175 reasoning tokens and 2.6 s on three sentences, against 0.7 s for a whole note on the gateway, so it cannot be the labeller. As a tie-breaker asked only about sentences the three runs split on, it raised the tuning notes from 92.3% to 94.1% and from 92.0% to 93.5%, and the held-out notes from 93.6% to 94.5%, at a median of 2.5 s for each split sentence, one at a time. A fifth to a third of sentences split, so that is minutes for a long note to move it about one point. Not adopted.

What was tried with a model trained for the job (`evals/reading-lens/distil/`, which also explains the method): a 33M-parameter encoder, bge-small, fine-tuned to copy the three-run vote on 2,000 sentences from 57 more real meeting notes and 12,800 from 300 synthetic notes, with the runs' disagreement kept as soft labels. Settings were chosen on the tuning notes and the held-out notes were read once. Alone it is right on 85.6% to 88.0% of held-out sentences (86.8% with three copies averaged), which is one run of the hosted model (85.2% to 89.6%) and about six points under the vote, at 5 ms a sentence on CPU and 134 MB of weights. Settling split votes with it reads 93.3% to 94.1% against 92.8% for the vote alone, the same point the larger local model bought. The tuning notes had said 90% to 92% alone; they were used to pick the model, the weighting and the epoch, and flattered it by about four points. Trained on the 337 keyed sentences alone, nothing passed 72%, and 2,000 real sentences were worth as much as 12,800 synthetic ones. Not in the app: at 87% alone it does not replace the vote, and more real notes are what would move it.

An action-item pattern matcher ("Task (Owner)", "Owner to task") added nothing once the prompt handled those lines.

Limits: one reader wrote the key, and 38% of sentences accept two labels. Counting only the first label listed, the held-out notes score 80% to 84%. The misses left are mostly claim against support, which is the same ambiguity. All 18 notes are meeting summaries from one source, the held-out totals have now been read about a dozen times, and runs of the same prompt differ by up to four points, so 90.8% and 94.5% are the same result. The research vocabulary's fallback order (`reported` beside support, `concluded` beside claim) follows from the general one and was not measured.

## Eighth test: toward 95%, December 4, 2026

Setup as the seventh test, with a target of 95% on the held-out notes. Details and the method are in `evals/reading-lens/distil/README.md`.

- **The teacher's ceiling.** A vote over nine or more saved runs reads 92% on the tuning notes and 94.5–94.8% on the held-out ones. Past six runs nothing improves: what is left is sentences the model labels the same way every time and the key does not accept.
- **Prompt.** The fragment paragraph now says a statement is not an assumption because it goes on to say what follows or what someone needs, and that a line naming a topic, scope or date is not padding. Single runs rose from 85.2–89.6% to 89.8–91.6% on the held-out notes; the vote stayed where it was (93.1% to 93.6%), since it was already outvoting those mistakes. The research prompt's fragment paragraph had named `support`, a label that vocabulary lacks; it now says `reported`. One synthetic row regressed (a pleasantry read as a fact).
- **Local model.** Retrained with 5,134 more sentences from notes written up from 43 Hex transcripts: no gain alone (87.1% held-out), and weighting those notes like real ones lost two points on the tuning notes.
- **Combined.** When the three runs split, the local model picks among the labels they gave. Over five three-run votes on the held-out notes: 92.9–95.7%, mean 94.7%, against 93.6% for the vote alone. This was measured offline, with three copies of the model averaged; the ninth test covers what shipped.

The lens and the key now disagree on 41 of 663 sentences, mostly claim against support on terse bullets. `evals/reading-lens/review.mjs` writes those rows out for a second reader. The key is one person's, and the remaining gap to 95% is inside what two readers would dispute.

## Ninth test: shipping the local model, December 4, 2026

One copy of the model ships, downloaded by the app on request and run with `candle`. Method and the export script are in `evals/reading-lens/distil/README.md`.

- **What the weights give away.** No sentence can be read back out of a classifier, but its word table has one row per word piece and training moves only the rows of word pieces that occur in the training notes. Subtracting the public `bge-small` table from the trained one picked out all 10,086 training word pieces and nothing else, names included. The shipped model carries the public word table instead. On the tuning notes that changed one answer in 337.
- **Which copy.** Averaging the three copies' weights into one was no better on the tuning notes. With the public word table, the copy that settled the tuning notes best (95.5%) ships, with 0.8 as the confidence from which its own label draws solid (97.9% right there on the tuning notes).
- **Held-out notes, read once for this copy.** The vote settled by the model: 94.7%, the mean of five three-run votes, against 93.6% for the vote alone. The model alone, marking at 0.5 confidence or more: marks 87% of sentences and 90.1% of those marks are right; 94.1% of the solid ones and 82.5% of the dotted ones.
- **The port.** The Rust runtime matches PyTorch to 0.000002 on the 44 parity sentences that travel with the model. A batch of 12 sentences takes 60 ms in a release build.

The assisted mode is the default and is worth about one point over the vote. The model alone is the offline option and is the weaker one.

## Tenth test, security documents, December 12, 2026

The [local assumption correction](../evals/reading-lens/distil/README.md#recognising-assumptions-in-security-reviews) leaves v1's confident labels and assisted votes alone. On 90 new invented sentences, it added 11 correct solid marks, all assumptions. Four assumptions still lacked a solid mark. The app and Python both gave 56 correct solid labels out of 57, up from 45 out of 46.

The [evidence model in Ideas](../evals/document-analysis/README.md) checks whether a passage supports a specific claim. Keep that distinction when reading a design or incident report. A sentence describing a timestamp may be useful support without establishing when an incident actually began.

## Open questions

- Should pages the research role opened count as backing? They're fetched by the app, but chosen by a model.
- Which local parser: a WebAssembly one in the frontend, or a Rust one behind a command?
- The 30k cap on kept results makes "can't tell" common for long meetings. Raise it for backing checks, or check at the time of the read and store the verdict?
- Does a label cover a whole sentence, or can a sentence hold a claim and a hedge? Start with whole sentences.
- Spoken sources spell numbers out. Normalise number words before checking, or show those as "can't tell"?

## Built

Note-editor reading lens (ProseMirror inline decorations on the open note; no lens on agent chat replies):

- Document blocks and sentence offsets: `src/lib/agent/lens/types.ts`, `src/lib/agent/lens/blocks.ts`, `src/lib/agent/lens/docBlocks.ts` (extracts prose paragraphs everywhere, including lists, blockquotes, and table cells; skips headings, code blocks, frontmatter, and block math; maps UTF-16 offsets to document positions via binary search).
- Backing checks against `mcp_call` and `context_read` outputs: `src/lib/agent/lens/backing.ts` (reusing `SOURCE_READS` and `plain` from `src/lib/agent/citations.ts`).
- Three-run meaning labeller, local classifier, and installer: `src-tauri/src/agent/lens.rs` (`lens_label` command with `"vote"`, `"assisted"` default, and `"local"` modes), `src-tauri/src/agent/lens_model/` (Candle CPU runtime loading the fine-tuned `bge-small` model lazily from `{APP_DATA}/agent/lens/model/1/` or `CHATGSD_LENS_MODEL_DIR`, plus on-demand installer commands `lens_model_status`, `lens_model_install`, `lens_model_remove` with SHA-256 verification and `lens:model-progress` events), `src/lib/agent/lens/meaning.ts` (per-sentence `(vocabulary, labeller, modelInstalled, sentence)` cache capped at 4,000 entries, batching up to 12 uncached sentences with the 4 preceding sentences of the note as context, document-based vocabulary selection, certainty mapping), and the Reading lens block in `src/components/settings/ToolsSettingsSection.tsx`. In `"assisted"` mode (the default), unanimous runs keep `settle_label`'s answer and split general-vocabulary sentences are settled by the local model picking among the labels at least one run gave (falling back to the plain vote when the model is absent, for `research` notes, or on inference errors); in `"local"` mode the model uses general labels offline, including on notes with references, using the `solid_at` and `dotted_at` thresholds from `labels.json`.
- The whole-note reader in `src-tauri/src/agent/lens/reading.rs`, `src/lib/agent/lens/roles.ts` and `src/components/editor/useLensRoles.ts` covers 5 to 2,400 sentences in windows of up to 400. Each of three passes may choose at most one main sentence and six main, cornerstone or key fact sentences in total. Duplicate assignments and invalid votes are rejected. Two passes must agree a line matters before a role can be drawn. The risk vote is separate.
- Editor plugin, lifecycle component, left-margin gutter overlay, toolbar toggle, summary strip, click popover with **Check it**, and styles: `src/components/editor/ReadingLens.ts`, `src/components/editor/NoteReadingLens.tsx`, `src/components/editor/useLensRoles.ts`, `src/components/editor/LensGutter.tsx`, `src/components/editor/NoteLensPopover.tsx`, `src/components/editor/Editor.tsx`, `src/components/agent/lens/LensSummary.tsx`, `.ProseMirror .lens-*` and `.lens-gutter*` rules in `src/App.css`, and per-folder settings (`agentReadingLens`, `agentLensLabels`, `agentLensLabeller`) in `src/types/note.ts`, `src-tauri/src/lib.rs`, and `src/context/AgentContext.tsx`.
- `LensGutter` portals right-aligned, underline-colour-matched labels into `[data-editor-scroll]` for each visible line (plus one screen either side) that starts a marked sentence or holds an unbacked/unchecked figure, clicking through to that line's first mark popover. When the left margin is too narrow it reserves `.ProseMirror` padding via `data-lens-gutter`, and it hides while the argument map ("How I got here") is open, in source mode, or when printing.
- `NoteReadingLens` mounts its plugin only while the lens is on and not in source mode. With the lens off, the editor registers no plugin and does no lens work.

Rules the build settled:

- A figure, date, or quotation the writer gave in their own messages is left unmarked. No read could vouch for it, and marking it would be a false alarm.
- "Not found" means not in what the agent read from connected services (`mcp_call`, `context_read`) anywhere in the note's conversation. Research pages and other notes read are not checked.
- Backing marks recompute on mount, on new conversation reads and 400 ms after an edit. Sentence labelling waits for 1,500 ms of idle time after an edit and 300 ms after scrolling. It labels uncached visible sentences. Local batches have their own queue so a pending hosted request cannot delay them. With hosted roles enabled, the lens checks the whole note on opening and five seconds after the last edit. A failed roles call leaves sentence labels intact.
- Labels are cached in memory per `(vocabulary, labeller, modelInstalled, sentence)` for the session only (up to 4,000 entries), so editing one sentence sends only that sentence while switching labeller mode or installing/removing the model relabels cleanly. Reopening the app labels the note again.
- Clicking a missing figure opens a popover whose **Check it** action sends `Check this against a source: <sentence>` via `agent.send(..., undefined, "coedit")` and opens the agent panel if closed.

Not yet checked in the running app: visual polish of `.ProseMirror .lens-*` underlines, wavy underline rendering, and summary strip spacing in WKWebView across light and dark themes.
