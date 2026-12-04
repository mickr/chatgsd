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

The meaning layer sends every paragraph it marks to DeepSeek through Engine Room. That is far more text than a check-in sends. It gets its own per-folder setting, off by default, in the manner of `agentWebAccess`. Backing and grammar work without it and send nothing.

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
- Three-run meaning labeller and majority vote: `src-tauri/src/agent/lens.rs` (`lens_label` command on Engine Room's default fast model) and `src/lib/agent/lens/meaning.ts` (per-sentence `(vocabulary, sentence)` cache capped at 4,000 entries, batching up to 12 uncached sentences with the 4 preceding sentences of the note as context, document-based vocabulary selection, certainty mapping).
- Editor plugin, lifecycle component, toolbar toggle, summary strip, click popover with **Check it**, and styles: `src/components/editor/ReadingLens.ts`, `src/components/editor/NoteReadingLens.tsx`, `src/components/editor/NoteLensPopover.tsx`, `src/components/editor/Editor.tsx`, `src/components/agent/lens/LensSummary.tsx`, `.ProseMirror .lens-*` rules in `src/App.css`, and per-folder settings (`agentReadingLens`, `agentLensLabels`) in `src/types/note.ts`, `src-tauri/src/lib.rs`, and `src/context/AgentContext.tsx`.
- `NoteReadingLens` mounts its plugin only while the lens is on and not in source mode. With the lens off, the editor registers no plugin and does no lens work.

Rules the build settled:

- A figure, date, or quotation the writer gave in their own messages is left unmarked. No read could vouch for it, and marking it would be a false alarm.
- "Not found" means not in what the agent read from connected services (`mcp_call`, `context_read`) anywhere in the note's conversation. Research pages and other notes read are not checked.
- Backing marks recompute on mount, on new conversation reads, and 400 ms after a document edit. Meaning labelling runs only when `agentLensLabels` is on and Engine Room is ready, 1500 ms after the last document edit and 300 ms after scrolling, labelling only uncached sentences in blocks visible in the scroll container, one call at a time.
- Labels are cached in memory per `(vocabulary, sentence)` for the session only (up to 4,000 entries), so editing one sentence sends only that sentence. Reopening the app labels the note again.
- Clicking a missing figure opens a popover whose **Check it** action sends `Check this against a source: <sentence>` via `agent.send(..., undefined, "coedit")` and opens the agent panel if closed.

Not yet checked in the running app: visual polish of `.ProseMirror .lens-*` underlines, wavy underline rendering, and summary strip spacing in WKWebView across light and dark themes.
