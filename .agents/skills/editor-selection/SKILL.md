---
name: editor-selection
description: Check selection and deselection when changing editor attachments, reading lens pins, agent highlights, Escape, or the passage sent to chat.
---

# Editor selection

Send should take the currently attached passage once and take nothing after the writer clears it. A stale attachment can send the wrong passage to the agent for editing.

Run `npm test -- src/lib/agent/selection.test.ts` from the repo root. Use `npm ci` for a fresh checkout. The lockfile pins Vitest 5.1.0 and the editor dependencies. The check runs the actual TipTap plugins and binding code in jsdom.

## What the check covers

In `src/lib/agent/selection.test.ts`, cross all 10 nonempty ranges of `abcd` with 26 transactions (unchanged, 5 insertions, 10 deletions, 10 replacements) and four actions (keep, place the cursor at position 1, Escape, clear). Each of the 1,040 paths then blurs, captures and releases a run. Edit offsets in failures are zero-based and exclude the end. Editor positions start at 1.

Unique letters identify the selected text without using the implementation's position maps. Include X when it replaces only selected letters or lands strictly inside the passage. Exclude insertions at either boundary. An exact replacement stays attached. Deleting the whole passage clears it.

Separate examples cover backward selections, background observation, repeated dismissal of a pinned passage, and selecting again before a run ends. Dismissing a running turn's card hides it while preserving the target for that turn. Run `npm test -- src/components/agent/AgentPanel.test.tsx` for the panel controls.

The enumeration covers one plain paragraph, one transaction without an explicit selection change, and one action. It doesn't prove arbitrary histories, rich text, native mouse or keyboard delivery, or live model behavior.

## Keep the check current

Last confirmed at `51bae33997015972578fd15278bf9717ccdf351e`. Compare the following files with that commit using `git diff 51bae33997015972578fd15278bf9717ccdf351e -- src/components/editor/AgentChanges.ts src/lib/agent/documentTools.ts src/components/agent/AgentPanel.tsx package-lock.json`.

- In `AgentChanges.ts`, check `attachedSelection` apply, decorations and key handling, `attachRange`, `detachSelection`, and the focus ranges read by `activeFocusRange`.
- In `documentTools.ts`, check `captureRunBinding`, `serializeSelection` and `releaseRunBinding`. Capture dispatches detach and focus separately. The enumeration observes the completed call.
- In `AgentPanel.tsx`, check the selection update effect and `clearSelection` for changes to which range the card represents.

Replay a failing trace in order. Check whether the transaction explicitly set a selection and whether the run already owned the passage. If the fixture describes a different action, correct it. If the writer can reproduce a wrong attachment, report the trace and keep the failing check. For an intended behavior change, update the expectation and add a focused example.

In a scratch copy, change `tr.mapping.map(range.from, 1)` in the attachment plugin to use -1. The check should catch X joining the passage at its left edge. Discard the scratch change and rerun. Advance both commit references only after confirming the contract against the new commit and rerunning the checks.
