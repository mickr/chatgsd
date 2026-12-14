# ChatGSD project guidance

## Experience goal: a superhuman-fast collaborator

Build an agent with the presence of a human collaborator and superhuman speed.
It reads alongside the writer, notices something specific, moves over to show
what it means, and helps work through the idea. It should feel capable of keeping
up with thought: quick to understand, quick to act, and quick to make useful
progress. This combination of shared attention and speed is a core product
direction to explore.

The reference interaction is the agent's mouse-style cursor. It
emerges from the agent's face, travels smoothly to a relevant passage, and settles
beside it. The movement makes the agent's attention visible and gives the user
the feeling that a collaborator is operating in the same workspace. Preserve
that deliberate travel when refining this interaction. A static arrow appearing
beside the text did not deliver the intended experience.

Apply this direction to future agent interactions:

- Ground suggestions and gestures in the user's actual writing and current task.
- Minimize the time from intent to useful progress. Avoid artificial waits and
  ceremonial steps. Keep actions visible enough to understand at that speed.
- Use motion to communicate attention, intention, and meaningful action. Keep it
  swift, purposeful, legible, and connected to what the agent is doing.
- Keep one conversation surface, the agent panel. Its face stays on a launcher
  while the panel is closed, as a clear way to bring it back.
- Preserve the writer's control: keep text unobstructed, leave their mouse,
  typing cursor, and focus alone, and make suggestions easy to explore or dismiss.
- Let the agent act, not only advise. A direct instruction to change the text is
  carried out at once, and a short fix it finds itself is made in place, away
  from the sentence the writer is in, with a one-step way back.
- Show agent-authored document changes through the existing typing reveal and
  agent caret, including accepted rewrites and paragraph moves. Keep commits
  atomic and undoable; the animation must never compromise the saved draft.
- Let the writer resize the panel while it reserves its space. It must not
  cover prose or take over their cursor.
- Respect reduced motion and keep background checks economical without making
  useful collaboration unreliable.

Validate the experience in the native dev app with real writing and live agent
responses. Judge whether the agent feels present, fast, and helpful, whether its gesture
clearly identifies the relevant passage, and whether the writer can keep working
without interruption. Screenshots and isolated fixtures alone cannot establish
how the movement feels.

## Rules and what enforces them

When the operator corrects an agent, fix the mistake and add its rule here. A
rule with nothing enforcing it that is broken again gets an enforcer in the same
change. `npm run check` runs every check CI runs.

| Rule | Enforced by |
| --- | --- |
| Colours come from theme tokens (`--color-*` in `src/App.css`, set per preset by `ThemeContext.tsx`), never literals. Shadows may use black. | `npm run check:rules` (`theme-color`): fails when a CSS file adds a literal colour beyond `scripts/check-rules.baseline.json` |
| Markdown leaves a doc only through `serializeDocument` or `serializeMarkdownJson` (`src/lib/agent/documentTools.ts`). | `npm run check:rules` (`markdown-serialize`) |
| Reading lens colours are defined once at `:root`/`.dark`, so a new lens surface inherits them. | Architecture: no per-surface selector list to extend |
| Run what CI runs before pushing; clippy is `-D warnings`. | `npm run check` is the same scripts CI runs |
| Make Ideas and Research available in the same agent panel for notes, linked project files and standalone Markdown files. Respect workspace access and keep history with the document. | Agent panel and preview window tests in `npm test`, document history tests in `cargo test --lib` |
| Keep research inside the writing IDE. Start from the writer’s question or selection, use only the sources they choose and permitted web reads, and bring cited findings back as one undoable edit on request. Never reroute an unavailable local assignment to a hosted provider. | Research panel, investigation scope and model routing tests in `npm test` and `cargo test --lib` |
| Treat security work here as tool building. Give engineers executable, repeatable checks against invented tool contracts, agent runs and findings. Keep work material out of the training loop. | `npm run model:improve` and the frozen example checks in `npm test` |
| Commit only your own lines; other agents share this worktree. | The harness's selective `commit` tool. The repo can't see authorship. |

An exception sits on the offending line as
`/* rule-exception: <rule> | <reason> | expires YYYY-MM-DD | approved by <name> */`;
an expired or incomplete one fails. Lower a baseline with
`node scripts/check-rules.mjs --update` after a cleanup, never to admit new code.
