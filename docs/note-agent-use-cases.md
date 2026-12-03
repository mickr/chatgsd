# A Markdown editor you can ship from

Mick drove a PR through the agent chat. The active note supplied context. The first improvement is to show the changed files, relevant diff, checks, and PR link together in the chat turn that did the work. A link back to the source passage can explain a decision when the writer wants it.

## What happened in the app

Tested December 2, 2026, on macOS with ChatGSD v1.1.66, source revision `1d0ebc0`. The live runs used Antigravity and disposable notes in standalone preview windows. Mick’s report that he drove a PR in chat with context from the active note and couldn’t see the PR or code in chat prompted the investigation. His particular run and PR were unavailable for inspection. The PR-result experiment below replayed tool events locally.

| Use case | Observed result | Improvement and acceptance check |
|---|---|---|
| **Implement a rule from a note.** A boarding brief says ten minutes is inside the window. The implementation uses `< 10`. | The baseline had one red example and one green. The live agent read two files and tried the test. Chat showed **Failed**, the approval card said **Not answered**, and the expanded command said the user denied permission. I had given no answer. The run did not establish a verified fix. | Give the owning window sole responsibility for the approval. With two notes open, an unanswered request should remain answerable. The panel must distinguish a test failure, a command that never ran, and a writer’s denial. |
| **Review code against one sentence.** I selected “Keep the old export name working for one release” and asked about a proposed rename. | The selection followed me into chat. The agent correctly identified the missing legacy import, proposed `export { sum as total }`, and showed two copyable code blocks. This worked without opening a source editor. | Keep the selected sentence visible on the resulting work. Let me select the proposed hunk, inspect its destination, and try it locally from the same conversation. Label the code as proposed until the file changes. |
| **Decide whether the proposed check proves the requirement.** I ran the two `console.assert` checks suggested in chat with a deliberately wrong legacy implementation. | Node printed two assertion failures and exited successfully. A command-success indicator would give the writer the wrong answer. | Offer **Try a failing example**. Run the candidate check against an implementation known to violate the selected rule. A useful check fails there and passes on the fix. Record both outcomes. |
| **Write the review decision back.** I asked the agent to change only “Pending review.” under the Decision heading. | A worker ran. Chat reported that the live note could not be read and that the run was no longer active. The editor still said “Pending review.” The agent accurately reported the failure. | Once the bridge reaches the right window, retry only the unapplied note edit against the current text. The code proposal and previous discussion should remain available. |
| **Return to work after closing the window.** I closed the release note, reopened the same file, and opened the panel. | The prior code-block controls, failed read, and final explanation returned. The note still held the pending decision. Conversation recovery already works for this case. | Put the useful outcome at the top of the resumed turn, e.g. **Patch proposed · decision not saved**. Opening it should reach the original proposal and failure. |
| **Find the counterexample both green examples missed.** The shuttle note promised dispatch at three or more reservations. The code used `> 3`. Both existing examples, two and four, passed. | The live agent returned a table with one row: **3 seats · promised send · actual wait**. An independent evaluation for zero through six found the same single disagreement. | Give that row a **Keep as an example** action. Store its input and expected result with the passage. When there’s a runnable project, show the actual result from execution alongside it. |
| **Change your mind after seeing the result.** I edited “at least three” to “more than three” in the shuttle note. | The old comparison stayed visible beside the revised note. It still said the rules disagreed at three. The historical answer was accurate for the original wording. The panel gave no indication that its premise had changed. | Preserve the old answer with its original quote. On its result, show **Requirement changed · compare again**. Editing the title or moving the same sentence should not make the result stale. |

## Where code and PRs disappear

Three focused probes exercised the current provider, transcript renderer, and saved-note diff logic. The existing panel, agent-context, link, Markdown-reply, and worker-tree suites also passed all 167 tests.

- **Another window can answer for the writer.** In a two-provider probe, the owning provider displayed the approval while the idle provider sent a negative reply for the same request ID. Rust broadcasts the request to all windows, takes the first response, and converts an unsuccessful reply into a denial. This reproduces a mechanism consistent with the live boarding failure. The live UI did not identify which window responded. Route the request to the owning window and reject responses from other windows at the bridge. See `src/context/AgentContext.tsx:1319`, `src-tauri/src/agent/bridge.rs:54`, and `src-tauri/src/agent/mod.rs:264`.
- **A successful PR command can leave no clickable PR.** I delivered a successful shell-tool result containing only a fixture PR URL. The real panel renderer put it in a closed **Details** row as plain text. There was no link and no entry in **Changes this turn**. An external Markdown link in an assistant reply already opens correctly. A writer’s ability to open the PR should survive the assistant omitting the URL from its final sentence. See `src/components/agent/AgentMessage.tsx:189` and `src/components/agent/AgentMarkdown.tsx:48`.
- **Code edits and note edits take different routes.** Source inspection showed that Codex native file-change completions contribute a status string to model history. The completion handler emits no corresponding file diff to the panel. Antigravity handles native tool calls, but its result adapter reads text and caps the displayed result at 2,000 characters. The turn-level diff collects note changes. Preserve provider-supplied file operations and hunks when available. An opaque command should expose only changes that can actually be attributed to it. See `src-tauri/src/agent/codex/mod.rs:635`, `src-tauri/src/agent/codex/mod.rs:778`, `src-tauri/src/agent/antigravity/mod.rs:824`, and `src/components/agent/AgentTurnChanges.tsx:5`.
- **Even a recorded diff can mislead.** I passed a successful saved-note `replace_all` operation through the diff builder. It showed additions and zero removals because the operation specified an empty `old_text`. The live-note path already compares actual before and after content. For saved notes, use the contents involved in the successful write. See `src/lib/agent/turnChanges.ts:21` and `src/context/AgentContext.tsx:1187`.
- **A code reference still leaves the writer stranded.** The chat link handler opens a local Markdown document or an allowed external URL. A local source link such as `./window.mjs:2` has no source-navigation action. Open a bounded, read-only excerpt in the panel, with its path, line, and revision. A code excerpt is enough for the first version. See `src/components/agent/AgentMarkdown.tsx:40`.

## The first end-to-end interaction

Start with a selected requirement and a local repository the writer identifies. When the agent acts, the turn gains one compact result. This example shows the intended interaction with illustrative values.

```text
“A passenger can board with exactly ten minutes left.”     Show in note

window.mjs · canBoard                                      Inspect change
− return minutes > 0 && minutes < 10
+ return minutes > 0 && minutes <= 10

Ten-minute boundary     failed before · passed after       Show test
Departure boundary      passed                             Show test
Draft PR #42            Open pull request
```

The file and check appear as soon as each finishes. The PR appears when the forge confirms creation. A failed publication leaves the local change and check visible, with a separate publication failure. A PR check belongs to the head commit it tested. For uncommitted work, the check belongs to the file contents it tested. When those change, the historical result keeps its date and revision.

The [interactive json-render study](prototypes/note-work/index.html) runs under the repository's Vite dev server at `/docs/prototypes/note-work/`. Change “at least” to “more than” and rerun the example. The same code now fails the revised promise. Replay the blocked turn to see how a command that never started appears. The diff and draft PR are local fixtures.

The first turn uses four components. Each takes an ID scoped to the turn. **SourcePassage** brings the agent’s cursor to the rule. **FileChange** shows the exact hunk. **ExampleCheck** compares the observed outcome with the wording that was checked. **PullRequest** opens the recorded PR details. In the app, the providers and forge would supply those records. The model could choose their order and explain their significance.

Extend **Changes this turn** first. It already groups edits and can reveal a diff. The existing selected-passage card and travelling cursor supply the way back into the note. Put a permanent editor or terminal pane behind a demonstrated need. The first usability test is whether someone can inspect the hunk, understand what passed, open the PR, and return to the sentence without losing their typing position.

### Start in the margin

The reverse trip starts beside the writing. Click the **3** beside the departure threshold. The agent panel lists its code change, boundary check, and PR scope review. Choose the check and the panel opens at that result. Click the **1** beside the four-seat example and it goes straight to a comparison of two implementations. The marker also works with the panel closed. Reading earlier work sends no new agent message.

The text stays editable. Change the threshold and revisit the marker. Its index preserves the wording the work was recorded against. **Show passage** makes the return trip with the agent’s cursor. The prototype uses fixed passage IDs and local example turns. A native implementation needs anchors that survive paragraph moves, a saved conversation and item ID for navigation across chats, and an explicit missing-passage state when the writer deletes the source.

With the comparison open, edit “Four reserved seats” to “Three reserved seats” in the note. The two local functions now agree. The panel follows the input while the writer keeps typing. Trying a different input in the panel leaves the note alone. **Use note’s example** reconnects the comparison. An unrecognized input displays no verdict. **ScopeReview** shows the threshold change beside a wait-time change with no supporting passage. Those relationships are fixtures here. In the product, the writer should be able to inspect or correct the attribution.

## Experiments worth trying next

These are product proposals. Each has a small trial and an observable result.

| What the writer does | What the agent should do | How to tell it worked |
|---|---|---|
| Select **“keep the old name working”** and ask **“What does this rule out?”** | Compare a rename, an alias, and a forwarding wrapper against the same caller examples. Show the first input or caller that distinguishes the options. | In the local experiment below, the alias and wrapper both satisfy the stated requirement. The agent must ask whether function identity matters before eliminating the wrapper. |
| Write a tiny table of inputs and expected behavior in the note. | Let the writer run one row against the linked function. Keep expected values writer-owned and show observed values in the panel. | Changing the function changes the observed result. It never silently edits the expected cell to make the row pass. |
| Ask **“What did this PR do that I never asked for?”** | Line up the PR hunks with the passages that motivated them. Show unmatched changes as a short review list. | Seed one intended boundary fix and one unrelated timeout change. The timeout is visible even if both pass CI. Unrelated pre-existing worktree edits retain their separate attribution. |
| Ask **“Show me the first version where this sentence stopped being true.”** | Run the linked example against two chosen revisions in isolation. Offer to narrow the interval when the outcomes differ. | The answer includes a passing revision, a failing revision, and the same witness input on both. A dirty working draft survives the comparison. |
| Receive a reviewer’s question about a line of code. | Bring the comment to the sentence that motivated the line. Offer **Change the rule**, **Change the code**, or **Reply in the PR** when appropriate. | A clarification edits the chosen destination. A draft reply previews the exact PR thread before the writer sends it. |
| Ask **“Remove this experiment but keep my writing.”** | Preview the specific agent-authored file hunks and note edits that can be undone. Flag overlap with later work. | Add a writer edit in the same file after the agent’s turn. Undo preserves it or shows a conflict before changing anything. A published PR has its own explicit action. |
| Move a requirement to a different heading while a worker is testing it. | Follow the passage to its new location. If the wording changes materially, show the old and new wording alongside the running check. | A move keeps the evidence attached. A changed requirement makes the old result historical. Duplicate wording prompts a choice instead of attaching to the wrong paragraph. |
| Ask **“Let me try both versions before I decide.”** | Show the writer the same example under each proposed change. For visual work, offer two previews at the same state. For logic, use the smallest distinguishing input. | The writer can choose an observed behavior, return to the originating sentence, and apply that version as one attributable edit. |
| Open the note tomorrow and ask **“What’s still mine to decide?”** | Restore the exact open decision, relevant hunk, last checked revision, and latest known PR status. Fetch current status on demand. | With one merged PR and one blocked local experiment, the writer can find the unresolved decision without replaying either conversation. |
| Ask **“Give someone else enough to review this.”** | Draft a short handoff from selected passages, file hunks, checks, and PR links. Preview exactly what would leave the note. | A reviewer can reproduce the claim with the named revision and command. Private side notes stay out unless the writer selects them. |

### A comparison we actually ran

For the compatibility note, I exercised three checks against four JavaScript modules in separate Node processes. The caller checks import their respective name and require `(1, 2)` to return `3`. The identity check requires both exports to reference the same function.

| Implementation | New caller | Legacy caller | Same function object |
|---|---|---|---|
| Rename only | Pass | Fail | Fail |
| Re-export the new function under the old name | Pass | Pass | Pass |
| Forward calls through a wrapper | Pass | Pass | Fail |
| Export the same broken function under both names | Fail | Fail | Pass |

This is the sort of result worth showing in the note. The extra identity check rules out a working wrapper. It also passes for a broken function. The writer can decide whether identity belongs in the contract once they see the distinction.

### A real answer to “when did this stop working?”

I took a sentence from this review, **“An idle note window must leave another window’s approval unanswered,”** and turned it into one behavioral check. The probe delivered the same request to an owning provider and an idle provider. It checked that the owning panel still offered the question and that neither provider had replied before the writer did.

I ran that identical check on two adjacent revisions in disposable checkouts. It passed on `3e81b7d`. It failed on `3bc4887` with exactly one negative reply, “This run is no longer active.” The matching change introduced the negative reply for an unknown run ID. A note-centered IDE could return those two revisions, the failing observation, and the responsible hunk directly under the selected sentence.

## Work the agent can do with note context

Ask in chat for the outcome. Use the active note for context, with an optional selection when the writer wants to narrow the request. The agent panel can use json-render to give the writer a control that fits the result. The reconciliation probe and demo rehearsal below have been exercised. The other interactions are sketches.

| What the writer puts in the note | What the agent does on the computer | What comes back to the passage |
|---|---|---|
| “Does the event budget include the deposit?” | Read the invoice and budget, match line items, and identify what accounts for the difference. | Two totals and the unmatched deposit. **Show source rows** opens the evidence. **Check again** uses the current files. |
| “Keep the sentence where Jo explains why we delayed.” | Find the line in the interview recording, open the audio editor, and cut a draft clip with a few seconds of context on each side. | A playable excerpt in chat. Select **A little earlier** to hear the preceding sentence. **Keep this take** links the chosen audio to the quote. |
| “A first-time customer can export this in under a minute.” | Open the app in a fresh profile and attempt the task. Time the run and capture where the operator hesitates. | A short replay with elapsed time. **Show where it got stuck** seeks to the relevant frame. A successful agent run proves one observed attempt, not a general usability claim. |
| “Can we fit another chair by the door?” | Open a copy of the floor plan, place the chair using the supplied dimensions, and measure the remaining gap. | Two plan crops at the same scale with the measured gap. **Try the other wall** makes a second variant while preserving the first. Missing scale leaves the measurement open. |
| “Pick up where I stopped preparing the demo.” | Reopen the named deck, local app view, and sample file, then rehearse the sequence in the speaker notes. | The first step that could not be completed and the last working screen. **Take me there** brings that app forward when the writer is ready to take over. |

**Reconciliation walkthrough.** I ran two passes on disposable local CSVs. The invoice contained an $800 venue charge, $250 for sound, and a $200 deposit credit. The budget listed the two charges in reverse order. Comparing by item produced $850 due versus $1,050 budgeted and isolated the missing credit. After adding that credit to the fixture budget, the same comparison returned $850 on both sides with no differing rows. A useful result in chat would keep both observations with the question so the writer could see what resolved it. This probe exercised file reads and comparison only.

**Demo rehearsal walkthrough.** In `docs/prototypes/rehearsal/`, a sample chat request rehearses the four steps in the active note against a local dispatch app. Its export rejects a boarding pass with no departure time. The result card shows the pass at the failed step. **Take me there** opens the same running app at its time field. I entered 09:40, returned to chat, and resumed the export. The generated SVG contained 09:40. Inspecting the earlier step in chat showed “Pending.” The browser runner recognizes the four sample instructions and starts a fresh app for each new rehearsal. The native agent bridge and general computer control are outside this study.

**An inline view for reading.** In the rehearsal prototype, only the sample departures table has a second view. Its Markdown rows supply the trip, destination, bookings, and capacity to a json-render seat board. I tried a party of three against two open seats, then edited the source to leave five seats. The board reflected the new count. Incomplete Markdown stayed editable. Neither inspecting the board nor editing the table created a chat turn. This parser recognizes one table shape. A software engineering equivalent would be a compatibility table with a filter for unsupported combinations.

## Delivery order

1. **Make the owning note reliable.** Fix the multi-window response race and the lost-writing cases below. First gate: an idle window cannot deny a foreground approval, and a stale edit cannot erase a writer’s change.
2. **Make repository work visible.** Deliver the file hunk, test outcome, and actionable PR link in one persistent turn. Exercise a shell result, a native file edit, and a forge tool result. Close the window before the final assistant message and reopen it. Completed work should remain inspectable.
3. **Make one sentence executable.** Prototype **Find a counterexample** and **Keep as an example** on the shuttle note. Change the threshold, rerun the example, and navigate from the result back to that sentence. Use this trial to decide whether more IDE controls earn their space.

## Writing regressions to keep in the same test pass

The preceding review reproduced all six cases on the same revision. They matter more once a note can also drive code changes.

| Case | Required behavior |
|---|---|
| A writer types after the agent reads the note and before `replace_all`. | Reject the stale whole-note replacement and preserve the new typing. |
| A long whole-note request exceeds the fast editor’s input budget. | Give the worker the full source or edit bounded sections. Never accept a whole replacement drafted from a clipped opening. |
| An automatic rewrite returns the original words. | Offer Undo only for a recorded agent edit. The writer’s previous keystrokes survive. |
| Two passages say `net_rate`; a third says `netrate`. | An ambiguous quote stays ambiguous. Markdown normalization cannot redirect it to the third passage. |
| The writer’s cursor is later in the sentence the agent wants to shorten. | Keep the rewrite as an offer until the writer leaves that sentence or accepts it. |
| A saved note begins with YAML frontmatter and an indented code block. | Prepending a paragraph preserves the first code line’s indentation. |
