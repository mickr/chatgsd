# Compatibility and writing regressions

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
