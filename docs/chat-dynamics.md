# A conversation that keeps up with the writer

When a writer asks about a sentence, ChatGSD should point to the words that matter, answer in a line or two, and let the writer interrupt, ask for evidence or change the text. Keep the whole exchange in the existing agent panel.

## The conversation to build

Imagine a draft that says “Automatic routing cut review time in half for every team.” The writer selects it. The next paragraph describes a pilot with the design team.

> **Writer** · Can I say this?
>
> **ChatGSD** · I’d cut **every team**. The next paragraph only mentions Design. Did you roll it out elsewhere?
>
> **Writer** · Check the two pilot notes I attached.
>
> *Reading two notes → Checking the dates*
>
> **ChatGSD** · Design went from **10 days to 5** [1]. Support joined after the pilot ended [2]. I’d keep the number and narrow the claim.
>
> **Writer** · Show me how the handoff changed.

The diagram starts drawing in the reply as the lines arrive.

```mermaid
flowchart TD
  A[Review requested] --> B{Which process?}
  B -->|Before| C[Wait for weekly triage]
  C --> D[Reviewer assigned]
  B -->|Pilot| D
```

> **Writer** · Give me a better line.
>
> **ChatGSD** · “During the pilot, Design’s review time fell from ten days to five.”
>
> **Writer** · A little less formal.
>
> **ChatGSD** · “Design got reviews back in five days instead of ten.”
>
> **Writer** · Use that one, with the source.

The agent rechecks the selected sentence, replaces it with the last version and its citation, and shows the edit with the existing typing reveal and agent caret. One Undo restores the original. The numbers, process and sources above are fictional test data.

The important detail is what happens between those messages. On the first answer the pointer travels from the face to “every team.” Clicking [1] opens the supporting passage. “A little less formal” revises the proposed sentence in chat without editing the draft or launching another search. The writer can keep typing throughout.

## What carries over from Meemo

I compared Meemo `c94c69e` with ChatGSD `6a47f32`. The useful references in Meemo are `Extension/CLIPlanner.swift`, `Extension/Resources/{web-ui,follow-ups,evidence,search-goals}.js` and `Tests/streaming.js`. The behavior spans several changes, including harness streaming (`c67fef6`), Pierre Words (`436ab48`), Stop (`19bbb85`), Highlights (`ced02de`) and Pele (`b593f6d`).

ChatGSD already has streaming Markdown, syntax highlighting for fenced code, math, interactive replies, a face, document history and citation review. Keep the React renderer and Tauri events. Borrow Meemo’s handling of interruptions, follow-ups, diagrams and evidence.

## Four phases

The design below records the goals for each phase. The [native test notes](#native-test-notes) describe the implementation, timing and limits of the checks.

### 1. Make the reply easy to read and interrupt

- In [AgentPanel](../src/components/agent/AgentPanel.tsx), replace the unconditional scroll on every transcript change with a single follow rule. Follow while the reader is at the bottom. Scrolling up, selecting text or focusing a table pauses it. Show **Jump to latest**. Preserve the reading position through panel resizes, new text and diagrams.
- In [AgentMessage](../src/components/agent/AgentMessage.tsx), group consecutive routine reads and searches into one expandable line. Show what’s happening, like “Checking the rollout dates,” then “Read 2 notes.” Derive counts from actual results. Keep questions, approvals, failures and edits visible. Collapse thinking by default. Use one writing indicator while words arrive and a concrete activity when they pause.
- In [AgentContext](../src/context/AgentContext.tsx), track the active reply by run and message. Today adjacent text deltas merge and cancellation belongs to the conversation. Start with [Codex](../src-tauri/src/agent/codex/mod.rs), which already tracks message IDs but skips the completed text if any delta arrived. Carry the ID and final text through [events.rs](../src-tauri/src/agent/events.rs) and [agent.ts](../src/services/agent.ts). Reconcile in place. Keep providers that only send deltas working.
- **Stop** freezes the visible partial reply, marks that item **Stopped early**, and preserves it across reopen and model handoff. Keep Copy and Continue available. Ignore late text and discard superseded retry previews. An unfinished reply can’t activate a suggestion, link or edit. Already committed edits and their Undo remain available. Read older saved turns as complete.

**First release check.** Scroll up during a long answer, select a sentence, stop mid-code, reopen the note and say “continue.” Check that the selection holds while reading, the partial appears once and the continuation picks up where it stopped.

### 2. Give the agent a consistent voice and a memory for follow-ups

Put a short conversation guide in the ordinary chat branch of [prompt.rs](../src-tauri/src/agent/prompt.rs). Keep the structured research and review prompts separate. Align [inlineDecision.ts](../src/lib/agent/inlineDecision.ts) and the [UI guide](../src/lib/agent/ui/catalog.ts) with it.

> Answer the latest question first. Match the writer’s language and pace. Give a specific opinion and the words that led you there. Push back when the draft overclaims. A greeting gets a greeting. Skip recaps and routine offers of help. Ask one short question when the answer would change what you do.

Carry the last proposed wording, referenced passage and explicit corrections into the next turn. Let the writer quote a phrase from a reply into the composer, with a removable reference to that turn. “Make that warmer” follows the quoted draft. “Make the selected paragraph warmer” edits immediately. If both targets are plausible, ask which one.

Keep the face on the launcher when the panel closes. Its glance follows the writing pointer. Never score sentiment or ask the model to choose an expression. Let it glance toward the passage as the [pointer](../src/components/agent/WritingCompanionPointer.tsx) leaves, then settle beside the exact words. Respect reduced motion. Keep the writer’s mouse, text cursor and focus where they left them. Only offer follow-up buttons for a useful next action, like **Show the other version**.

Keep live steering on supported providers. For busy providers that can’t steer, offer **Queue** with edit and remove controls. Pause on Stop, failure or a change of document, model or access. Never replay an unsent prompt from history.

Measure send, routing complete, first text received and first visible words separately. Ambiguous ChatGPT requests have a 350 ms classification budget. Bypass that wait for unambiguous conversational turns and preserve explicit edit routing. Add no extra model call for personality.

### 3. Render diagrams and code as they arrive

A local check of the installed Words 0.2.2 renderer handled unfinished links and nested emphasis. It highlighted fenced TypeScript, left inline code plain and displayed Mermaid as source. A test renderer received successive partial diagrams and the completed fence. Adding prose below the closed fence didn’t call it again.

Use the existing Words renderer hook in [AgentMarkdown](../src/components/agent/AgentMarkdown.tsx). Bundle Pele locally as Meemo does. The stock Words Mermaid plugin emits inline SVG. Use a small chat adapter that disables links and images and displays only the generated diagram as an inert image. Keep ordinary message images blocked and leave the editor’s Mermaid renderer alone.

- Show source until the first valid diagram. Keep the last good drawing during a broken edge. On invalid completion, fall back to literal code. Preserve the partial on Stop. Provide **Diagram / Source** and **Copy source** on completion. Fit the panel, support keyboard access and use theme tokens.
- Use Pierre Highlights for inline expressions while preserving exact text. Leave unknown languages literal. Keep math, links and [spec blocks](../src/lib/agent/ui/content.ts) working together. Prefer diagrams for flows and dependencies, tables for comparisons, and plain sentences for short answers.

### 4. Let a question grow into a search

Use the least work that can answer the question. Start with the selection and prior cited passages. Search the requested notes or linked files when needed. Keep the existing [research tool](../src-tauri/src/agent/codex/research.rs) for a focused public lookup. Use a deeper assignment when the writer asks for independent checks, multiple requirements or a thorough search.

**One conversation.** Ask “Develop this idea” or “Research this draft only” in the agent panel. [Sources](../src/components/agent/ideas/ChatSources.tsx) holds attachments, web access, format and model assignments. [The chat hook](../src/components/agent/ideas/useChatResearch.tsx) starts the investigation, shows progress and saves its answer with the conversation. A short idea preview or checked finding appears inline. Clicking a citation reveals its original passage. **Open report** shows the full answer, evidence, map and gaps. **Back to chat** returns to the same conversation.

**When an edit depends on a report**, the panel waits until both the document history and the chat turn have been saved. The native transcript marks the report as a turn outside the provider thread so a resumed edit can read the checked answer. Stop, failure, an unsaved report or an unchecked result pauses the queue. The [same validation](../src/components/agent/ideas/reportDocument.ts) checks the workspace and sources before inserting from either view or using a result in a follow-up. An explicit source limit overrides saved assignments. A missing selection requires the writer to select a passage.

**Following the evidence**

1. Preserve the original question, explicit corrections, requirements and permitted sources. Give the verifier that record independently of the planner’s summary. Keep private material out of public searches. Never widen access or move an unavailable local role to a hosted model.
2. Use the existing [workers](../src/lib/agent/ideas/swarm.ts) for distinct lines of inquiry. Open the sources, collect exact passages, and use [citation review](../src/lib/agent/ideas/citationReview.ts) to check each claim. A search snippet is a lead. Check that dates, subjects and conditions line up before combining evidence.
3. Let gaps drive the next round. Deduplicate equivalent queries, URLs and repeated content. Keep verified findings through a failed worker or malformed replan. Stop when the goal is met, the writer stops, leads run out or the run reaches its budget. Show what remains unresolved and offer **Keep looking** from that point.
4. Keep citations stable across follow-ups. Clicking one reveals the exact passage and source. Recheck changed passages before reuse. Insert findings only on request through the existing document tools, in one undoable edit.

## Regression checklist

Add real renderer tests alongside the mocked [Markdown tests](../src/components/agent/AgentMarkdown.test.tsx). Replay split delimiters, literal code, two diagrams, a paused stream, changed final text, retries, late events and restored history. Exercise the search with a missing earlier constraint, duplicate sources, conflicting dates, a failed replan and web access off. Assert that “less formal” triggers zero new reads or edits.

Run `npm run check` at the repo root and `cargo test --lib` in `src-tauri`. Then replay the conversation above with live responses in the native dev app, using a note, a linked project file and a standalone Markdown file. Compare time to first visible words before and after on the same provider. Resize the panel, switch documents mid-run and keep writing while the agent points. Verify focus, scroll position, source scope, saved history and one-step Undo.

## Native test notes

Tested on 15 December 2026 in a separate Tauri development app with a temporary notes folder, a linked project and a standalone Markdown file. All three contained fictional pilot data. The first tests used Gemini 4 Neon on Antigravity at Low effort. The [Codex and Engine Room comparison](#codex-and-engine-room) used both signed-in accounts.

- The pointer traveled from the panel to the line containing “every team”. The editor kept focus while the panel changed width and the writer added an April follow-up during the reply. The finished diagram showed weekly triage and direct assignment. Switching to Source exposed the Mermaid code.
- During a long TypeScript answer, scrolling up kept the log in place. Stop left one partial answer after reload. An initial continuation repeated the opening. Passing the truncated tail into Continue fixed that in a second run. It resumed at the interrupted item 11 and went on to 12. The provider still generates the continuation, so exact boundaries can vary.
- A queued request ran after the current answer. A quoted tone revision in the linked file left the file unchanged. Switching notes stopped an investigation and left the other conversation clear.
- A note-only check took 42 seconds. A follow-up asking what source 1 said retrieved the saved quotes in 35 milliseconds. Add findings used the normal agent edit path and one Undo restored the draft text.
- A separate two-worker note-only check took 57 seconds. The result identified Design as the pilot team and median review time as the metric. Clicking the citation after reload opened the original passages. Open report went to the matching research entry.
- The [chat research hook](../src/components/agent/ideas/useChatResearch.tsx) supports explicit research requests, selected text, attached references and follow-ups from a saved report. The [search loop](../src/lib/agent/ideas/guided.ts) allows up to three rounds when web access is enabled. It stops on repeated evidence or exhausted gaps. Separate reviewer models still receive only claims and evidence. When the same model is assigned to both roles, the independent review also checks the original question.
- Automated tests cover provider reconciliation, local-only model routing, duplicate sources, failed replanning, cancellation and web access restrictions. The live investigations used local notes. A public-web investigation remains untested with a live agent.

### Chat and reports, 16 December 2026

A live Engine Room investigation of a pasted log and Codex citation review supported a correction to the opening sentence. The queued edit preserved the rest of the file. A second question asked about Support. After restarting the native app, an edit using only “your most recent checked finding” inserted the exact Support sentence. A separate idea report inserted its proposal and diagram in a single edit. One Undo restored the file byte for byte.

Changing the source draft from eight reports to three blocked both insertion paths for the previous answer. Stopping a live investigation paused the waiting edit. Automated tests also cover rejected searches and failed saves.

For the short-answer check, each model answered the same six questions in separate fresh conversations, once per question. The first question and five variations are listed [below](#codex-and-engine-room). Priority stayed off. The native test build enabled timing probes and disabled preference writes. The file was unchanged. The times below run from Send to visible words in WebKit. They exclude activity labels and apply to ordinary replies, not full reports.

| Provider and model | Effort | Visible median | Range | Under 1 s | Median dispatch to first answer text |
| --- | --- | ---: | ---: | ---: | ---: |
| Engine Room DeepSeek V4.1 Flash | Default | 309 ms | 229–348 ms | 6/6 | 288 ms |
| Codex GPT-6 Luna | Low | 1,004 ms | 790–1,565 ms | 3/6 | 983 ms |
| Codex GPT-6.1 Terra | Low | 1,306 ms | 1,113–2,418 ms | 0/6 | 1,288.5 ms |

Every Codex turn used a prepared thread. Native setup took 6–8 ms. Dispatch to first answer text exceeded a second on eight of the nine Codex misses. The remaining turn reached the provider boundary in 993 ms and became visible in 1,013 ms.

### Initial measurements

The timed prompt was “Can I say every team? Answer in two short sentences. Don't edit.” Each sample below started a new conversation. The timer ran from Send to the first visible assistant words in WebKit, excluding thinking, selections and progress labels.

| Native build | Three trials in milliseconds | Median |
| --- | --- | --- |
| Before | 4106, 4284, 3281 | 4106 ms |
| First streaming build | 3849, 4678, 3359 | 3849 ms |

The samples overlap. The first baseline sample used the next animation frame. Subsequent samples used DOM observation. The 257 ms difference is too small a sample to establish a reliable speedup. In those trials the panel recorded 0 ms of routing at the available clock resolution. The first provider text event preceded the React layout measurement by 9 to 11 ms.

Clear conversation turns skip the separate ChatGPT classifier. Ambiguous turns have a 350 ms routing budget, down from 1200 ms. Codex reads working memory during the thread handshake. Plain Antigravity answers omit the interactive component catalogue. Provider text can render as it arrives and completed messages can correct earlier previews in place.

### Where the time goes

On 15 December I repeated the same question in the native app, alternating runs with **Quick replies** on and off. I kept Gemini 4 Neon Low selected throughout. Each trial used a fresh conversation, the same short standalone pilot draft and the same signed-in Antigravity account. I paused background writing checks before sending. The timer started at the Send click and stopped at the first frame containing readable answer text. Every measured reply rejected “every team” and cited the scope of the Design pilot.

| Quick replies | Model that answered | First visible words, ms | Median |
| --- | --- | --- | ---: |
| Off | Gemini 4 Neon Low | 4154, 3669, 3950, 6131 | 4052 ms |
| On | Gemini 4 Hydrogen Low | 1889, 2740, 2133, 2020 | 2077 ms |

The eight completed trials ran in the order on, off, off, on, off, on, on, off. I repeated one interrupted trial after a development reload. The paired comparison is small and measures one question. The model change accounted for most of the 49% reduction. On a separate selection and tone follow-up, Hydrogen took 2.76 s and 3.61 s. Timing varies with the request and provider load.

Two additional checks are outside the medians. With Carbon Low selected, the same question took 4.81 s with the switch off and 2.65 s with it on. After a native restart, the switch stayed enabled with Neon selected. The first Hydrogen answer appeared in 2.07 s. The WebKit timing entry and independent frame observer agreed within 2 ms.

| Stage | Neon median | Hydrogen median |
| --- | ---: | ---: |
| Native Antigravity setup, including the live draft | 24 ms | 14 ms |
| Prompt dispatch to first answer text from Antigravity | 3991 ms | 2026 ms |
| Send click to first frame containing the answer | 4052 ms | 2077 ms |

The middle row includes the CLI, network and provider. The app can’t separate them from this trace. Shortening Neon's instructions from 17 KB to 398 bytes in a separate experiment yielded a 4.61 s median over three trials. I kept the full instructions for normal editing turns.

The original 3.85 s sample used a DOM observer. WebKit sometimes skipped layout of the new answer on its first frame under automatic content visibility. The observer then waited for another text change. The newest transcript item now lays out immediately. Older items retain deferred layout.

#### Codex and Engine Room

**Engine Room delivered the first words in under a second on every short reply. GPT-6.1 Terra Low got Codex under a second at the median.** Priority stayed off throughout. I used the signed-in accounts, the bundled Codex runtime and hosted Engine Room in the native dev app.

The timer started on Send and stopped on the first WebKit animation frame with readable assistant text in a visible window. Thinking, tool progress, the writing indicator and Markdown delimiters don't count. I kept the draft and model settings fixed within each comparison. The providers ran separately. Provider load varied enough to change the result on the same prompt.

**Same five questions per batch.** I asked three related questions in one conversation, then two questions in fresh chats. I ran a second batch on Flash, Luna and Terra. Every run below included the small draft snapshot at Send. Background checks were paused. Medians use the individual timings rounded to the nearest millisecond after aggregation.

| Provider and model | Send to visible text, median | Under 1 s | Slowest | Native setup, median | Dispatch to first text, median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Engine Room · DeepSeek V4.1 Flash | 290 ms | 10/10 | 360 ms | 3 ms | 259 ms |
| Codex · GPT-6.1 Terra Low | 982 ms | 6/10 | 2,091 ms | 5 ms | 955 ms |
| Codex · GPT-6 Luna Low | 1,226 ms | 4/10 | 1,684 ms | 5 ms | 1,199 ms |
| Codex · GPT-6.1 Sol Low | 1,606 ms | 0/5 | 2,370 ms | 3 ms | 1,574 ms |

| Model and batch | Three-turn conversation, ms | Two fresh chats, ms | Median | Under 1 s |
| --- | --- | --- | ---: | ---: |
| Flash 1 | 260, 293, 340 | 300, 286 | 293 ms | 5/5 |
| Flash 2 | 307, 280, 240 | 283, 360 | 283 ms | 5/5 |
| Terra 1 | 1373, 876, 921 | 988, 1193 | 988 ms | 3/5 |
| Terra 2 | 2091, 975, 832 | 960, 1157 | 975 ms | 3/5 |
| Luna 1 | 731, 1195, 543 | 1256, 1295 | 1,195 ms | 2/5 |
| Luna 2 | 1401, 974, 1426 | 1684, 787 | 1,401 ms | 2/5 |
| Sol | 1583, 2370, 1889 | 1602, 1606 | 1,606 ms | 0/5 |

Terra missed the target on the same two questions both times. “Which result is strongest?” took 1,373 and 2,091 ms. “Can I say Support joined in March?” took 1,193 and 1,157 ms. Both follow-ups in each conversation used the same thread and came in under a second. All 15 Codex misses across the three models were already above one second when the first answer text arrived. This wait includes the runtime, network and provider. The trace doesn't separate them.

**Checking the model that answered.** With Sol selected, a diagnostic run exposed a switch to Luna for the initial question and back to Sol for a tone change. That lost the prepared thread. The native timing log now includes the model sent to the provider. The short chat path prepares and uses the selected Codex model throughout. A separate classifier can still choose Luna for other tasks. I excluded the five mixed turns from per-model results. The first Flash and Luna batches preceded this routing fix, which kept both of those routes unchanged. The remaining batches used the fix and the model log. I repeated a Terra startup interrupted by a development reload before the first answer was visible.

**Fresh conversations.** Each batch below used ten live questions with the panel open and the model ready. The baseline used the full editing instructions from the first four phases. The first pass used a shorter read-only request, prepared an empty Codex thread and let Engine Room stream the message as the first field of its reply. The next pass also identified the sentence at the cursor and kept background checks paused when the writer paused them.

| Build | Codex median | Codex under 1 s | Engine Room median | Engine Room under 1 s |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 1,800 ms | 0/10 | 356 ms | 10/10 |
| First pass | 896 ms | 7/10 | 339 ms | 10/10 |
| Cursor context and pause fix | 861 ms | 7/10 | 258 ms | 10/10 |
| Codex rerun after adding thread reuse | 1,105 ms | 3/10 | — | — |
| Immediate dispatch, before the draft snapshot | 1,414 ms | 1/10 | 306 ms | 10/10 |

All ten Codex turns in the 861 ms batch used a prepared thread. The rerun's slowest answer took 5,846 ms, including 5,810 ms waiting for the first answer text. Engine Room met the target before the changes. Its median on the repeated question alone went from 345 to 351 ms in the first comparison. The difference between batches doesn't isolate the effect of the code.

**Conversations.** Each began with “Which result is strongest?” followed by “Give me a stronger opening sentence.” and “A little less formal.” The file stayed unchanged.

| Provider and build | First conversation, ms | Second conversation, ms | Median | Under 1 s |
| --- | --- | --- | ---: | ---: |
| Codex with transcript replay | 1449, 1763, 1690 | 1552, 1138, 1921 | 1,621 ms | 0/6 |
| Codex with thread reuse | 1385, 927, 807 | 896, 584, 569 | 852 ms | 5/6 |
| Codex with immediate dispatch | 877, 2952, 918 | 1821, 1443, 1076 | 1,260 ms | 2/6 |
| Engine Room with transcript replay | 248, 294, 244 | 297, 367, 299 | 296 ms | 6/6 |
| Engine Room with immediate dispatch | 312, 265, 465 | 280, 323, 318 | 315 ms | 6/6 |

In the first conversation Engine Room inferred a one-month pilot from the March start and April follow-up. The draft never specified its duration. I changed the request for a proposed line to ask for just the sentence and preserve the draft's exact facts and scope. Both providers did that on the second run.

**What changed on Send.** Waiting on already registered listeners let React render the outgoing message before calling the native app. In a separate WebKit test that stopped before calling the provider, the median time to dispatch fell from 16 to 1 ms across eight measured trials per path. The next live runs showed that the editor callback to read the note was waiting behind the same render. Small drafts now travel with the request at Send. Median native setup fell from 19 to 5 ms on Codex and from 16 to 3 ms on Engine Room. Large drafts use the normal live read. A later explicit read always asks the editor again.

**To repeat the comparison**, open a standalone Markdown file containing the following draft. Pause background checks, leave Priority off and start a fresh conversation for each question. Check that the file still matches before and after each turn.

```markdown
# Review pilot

Automatic routing cut review time in half for every team.

In March we tried automatic routing on the Design team. Before that, a request waited for weekly triage before it reached a reviewer. The pilot assigned each new request straight to a reviewer. Median review time fell from ten days to five. Support joined in April, after the pilot ended.
```

Ask “Can I say every team? Answer in two short sentences. Don't edit.” five times. Then ask each of these once.

1. Does this opening sound too broad?
2. Can I say median review time halved? Reply briefly.
3. Is this accurate? Answer in two short sentences.
4. Does this sentence sound natural?
5. Can I say Support joined in March? Answer in one sentence.

For the fresh-chat comparison, select GPT-6 Luna and Low or DeepSeek V4.1 Flash. Neither needs the Gemini switch. A separate comparison on the five varied questions with GPT-5.6 Luna Low yielded 1,471 ms at the median and 2/5 under a second. GPT-6 Luna Low took 777 ms at the median and 4/5 under a second on those questions in the cursor-context batch. To repeat the five-question batches, use the model and effort from the table. Follow the three-turn conversation with the repeated question and the Support question, each in a new chat.

**Thread reuse.** Codex can prepare an empty thread while the panel is open. Preparation sends no message or document and starts no model turn. The blank thread is eligible for 90 seconds. A cold Send proceeds without waiting for preparation. A completed read-only thread can serve its next follow-up on the same document, conversation, account, model, effort and service tier. The panel checks the unchanged editor document and transcript. The native app checks the preceding run and conversation. It keeps at most one such thread, drops it after 60 seconds idle and rebuilds from the saved transcript after four turns. Each request includes current draft context and memory. Only reading the live draft is available on this path.

**Editing and Undo.** Engine Room proposed a line in 272 ms and revised its tone in 337 ms. Both left the file unchanged. An explicit edit followed. On Codex I queued a replacement as the first words appeared. The panel waited for the reply, applied the replacement once and showed the edit. The edit took 3.82 s from dispatch to the first answer text. After adding thread reuse, I repeated the handoff. The editor used the exact last suggestion and only changed the opening sentence. Confirmation appeared 5.27 s after Send. One Undo restored the original file byte for byte on both providers.

**Startup.** A check exposed a lost draft when the second account connected. Initial account discovery now keeps the workspace mounted. Send waits for the selected provider. Text entered while Codex connected survived, and Codex answered it. Two Codex checks just after opening the panel took 2,441 and 1,006 ms from Send. Engine Room displayed a reply in 256 ms in a separate startup check. Signing out, changing accounts or changing workspaces still invalidates the previous scope.

#### What Meemo measured

Meemo's streaming change at `c67fef6` replaced waiting for a final result with incremental events. Its 311 ms Codex figure used an installed CLI with simulated model responses. Its Antigravity check used recorded events. Neither measures a live Gemini call. ChatGSD already consumes the first answer chunk from a warm ACP client.

I compiled Meemo's Swift harness at `c94c69e` and ran the same synthetic draft and question with a short prompt through the signed CLIs. First text, including startup, took 6.04 s on Neon Low, 3.84 s on Hydrogen Low and 2.61 s on GPT-6 Luna Low. These are single harness runs, excluding Safari rendering. Starting Meemo's restricted Antigravity CLI for each ChatGSD turn would give up the warm client.

#### What uses Quick replies

The switch is off by default. Open the agent model picker with Gemini 4 Neon or Carbon selected. **Quick replies** appears when the same Antigravity account offers Gemini 4 Hydrogen on Low. Greetings, short wording questions and tone changes to a proposed sentence can use it. A request for an edit, research, attached context, a skill or a continuation keeps its normal route. If the variant disappears, the selected model handles the request.

Quick replies keep history, the current selection and the live draft. The native bridge allows only a live document read for missing lines. It disables computer access, web research and the fast editor for this turn. In a live handoff, Neon proposed a sentence, Hydrogen revised the tone in 1.98 s and Neon applied the exact revision after one approval. One Undo restored the original file byte for byte. The edit took 16.8 s including the wait for approval.

#### Repeat the measurement

1. Run `CHATGSD_CHAT_TIMING=1 npm run tauri dev` with a test draft. The debug log reports the routed model, setup, whether Codex used a prepared or continued thread, and time from prompt dispatch to the first delta and the first nonblank answer text. The timing lines contain no note or answer text. A tool call or approval before the answer is part of that wait.
2. Keep the native window visible and the conversation at the bottom. For Codex and Engine Room, use the ten questions above. For Antigravity, choose Neon Low, pause the companion in a fresh conversation and ask “Can I say every team? Answer in two short sentences. Don't edit.” Alternate the switch between runs.
3. Inspect the WebKit Performance entries. `chat:route` covers routing, `chat:first-token` starts when the run is registered in the UI, and `chat:layout` and `chat:visible` measure from dispatch in the panel to Markdown layout and the first visible frame. Exclude progress and thinking. Check the answer for accuracy before comparing medians.
