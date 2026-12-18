# ChatGSD

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/app-icon.png">
  <img src="docs/app-icon-light.png" alt="ChatGSD" width="128" height="128">
</picture>

A markdown notes app you co-edit with Codex, signed in with ChatGPT. It's offline-first and keyboard-optimized, and your notes stay plain markdown files on your Mac.

ChatGSD is a fork of [Scratch](https://github.com/erictli/scratch) by Eric Li.

![macOS](https://img.shields.io/badge/platform-macOS-lightgrey)

[Releases](https://github.com/mickr/chatgsd/releases)

## Features

- **Offline-first** - No cloud, no account, no internet required
- **Markdown-based** - Notes stored as plain `.md` files you own
- **WYSIWYG editing** - Click **+** or press `Cmd/Ctrl+N` to start a note. ChatGSD saves Markdown automatically as you type. Press `Cmd/Ctrl+S` to save immediately.
- **Standalone files** - Open `.md` or `.markdown` files in the same editor as Notes. The sidebar keeps them available for the session, even without a notes folder.
- **Git repositories in Projects** - Open a local checkout or clone a GitHub repository. Edit Markdown in place, review diffs and commit selected files without staging unrelated code.
- **Markdown source mode** - Toggle to view and edit raw markdown (`Cmd+Shift+M`)
- **Syntax highlighting** - 20 languages with GitHub-inspired color scheme
- **Mermaid diagrams** - Render flowcharts, sequence diagrams, and more in fenced code blocks
- **KaTeX math** - Render block `$$...$$` math equations
- **Wikilinks** - Type `[[` to link between notes with autocomplete
- **Slash commands** - Type `/` to quickly insert headings, lists, code blocks, diagrams, and more
- **Focus mode** - Distraction-free writing with animated sidebar/toolbar fade (`Cmd+Shift+Enter`)
- **Listen** - Play a note aloud like a podcast (`Cmd+Shift+L`): play and pause, skip by sentence, scrub, change speed and voice. The spoken sentence and word are highlighted and kept in view until you scroll. Audio is rendered on your Mac with the system voices, including Enhanced and Premium voices you download in System Settings, and works offline. Media keys and Now Playing control it too
- **Agent panel** - Co-edit with Codex through Sign in with ChatGPT (`Cmd+J`). Edits apply directly to the live note or other notes in the workspace, without approval cards. A separate agent caret and subtle working-range highlight show where it is working without taking your selection. Follow agent keeps its work in view until you scroll or type. While the panel is open it follows your edits: a cheap classifier decides after each pause whether to stay quiet, offer a suggestion, or continue an edit you asked for. Each note keeps its conversation history
- **Web research** - With internet access on, the agent hands questions your notes can't answer to a researcher: a separate Codex role that searches the web, reads pages and reports back with sources. Its model and brief are yours to change in Settings → Integrations
- **MCP servers** - Connect the agent to services you use (an issue tracker, a calendar, a document store) by pasting a remote MCP server's address. ChatGSD reads the server's name and tools, signs in through your browser with OAuth when the server asks, and lets the agent look things up there while it reads the note you're working on. Tools that may change something ask you first. Add, edit, switch off, reconnect, re-authorize and remove servers, and choose Allow, Ask first or Off per tool, in Settings → MCP Servers; the agent panel shows which are connected
- **Skills** - Save [Agent Skills](https://agentskills.io) for the agent to follow. When a site the researcher reads publishes a skill that fits your work, the agent offers it on a card with its full instructions, and you decide whether to save it. Manage, switch off, remove or add skills by address in Settings → Skills
- **Works with other AI agents** - Changes made to an open note on disk merge in live, and conflicting edits show up as changes to review
- **Folders** - Opt-in collapsible folder tree with drag-and-drop to organize notes
- **Keyboard optimized** - Lots of shortcuts and a command palette
- **Customizable** - Theme, typography, page width, and RTL text direction
- **Git integration** - Optional version control with push/pull for multi-device sync
- **Lightweight** - 5-10x smaller than Obsidian or Notion

## Screenshot

![Screenshot](docs/screenshot.png)

## Installation

### macOS (Apple Silicon)

```bash
npx chatgsd
```

That installs or updates ChatGSD and opens it. Or download it yourself:

1. Download the latest `.dmg` from [Releases](https://github.com/mickr/chatgsd/releases)
2. Open the DMG and drag ChatGSD to Applications
3. Open ChatGSD from Applications. It updates itself from then on

Choose **ChatGSD → Check for Updates…** in the macOS menu bar to check manually,
including from a standalone note window. The result offers an available update,
confirms you're up to date, or reports that the check failed. Only the active
window checks and shows the result.

### From Source

**Prerequisites:** Node.js 18+, Rust 1.70+

**macOS:** Xcode Command Line Tools

```bash
git clone https://github.com/mickr/chatgsd.git
cd chatgsd
npm install
npm run tauri dev      # Development
npm run tauri build    # Production build
```

## Edit Markdown in a Git repository

1. Click **Add Git repository** beside **Projects**. Choose a local repository’s root folder, or paste a GitHub HTTPS or SSH URL and choose **Clone to…**. ChatGSD creates a new folder for the clone and uses your existing Git credentials.
2. Open a file in the sidebar. ChatGSD saves edits to the original `.md` or `.markdown` file, even if you change its heading. Removing the project leaves the checkout on disk.
3. Click **Git** beside the repository. Use **Diff** to check an edit, select the files you want, enter a message and click **Commit selected**. Other staged, unstaged and untracked changes stay where they are. If a file is partially staged, finish staging it or unstage it in Git first.
4. Choose **Review push** to see the outgoing commits and paths. Confirm the push to the same branch name on the remote. ChatGSD stops if the remote has diverged or the push would include a merge or non-Markdown changes. Resolve those in Git and refresh.

You can commit offline. Pushing requires a configured remote. The Notes folder’s **Quick Commit** and **Sync** commands are separate from project Git.

## Computer-assisted coediting

Codex App Server runs the agent over a local stdio connection. ChatGSD still owns
the editor tools, document-to-conversation mapping, and visible editing UI.
Signing in uses Codex's ChatGPT flow; your plan's Codex usage limits apply.
The previous direct-API sign-in is not reused, so existing users need to sign in
again after upgrading.

macOS builds bundle the checksum-verified Codex 0.169.0 executable and its
license notices. Source builds prepare it automatically. For development,
`CHATGSD_CODEX_PATH` selects an explicit executable; installed releases use the
bundled runtime rather than a globally installed CLI.

Existing transcripts stay available. Importing an older conversation requires
the same account, verified against its saved ownership information. If that
cannot be verified, start a new conversation rather than moving private history
to a different account.

Enabled skills are exposed through Codex's native skill discovery. ChatGSD keeps
installation and enablement under your control; disabled skills are excluded,
and skill scripts and dependency installers are not executed.

For an optional offline research journal, open **Settings → Skills**, choose
the Mac file option, select [SKILL.md](docs/research-journal/SKILL.md), review
the instructions and save. Try “Capture: Two buyers asked for an export.”
The agent drafts Markdown in chat. Ask it to append the entry to save it.
Switch the skill off in Skills to stop discovery. Existing entries stay put.

### Check a claim on this device

In a saved note, open **Sources → Report settings → Local checks → Local check** in the agent panel. Install the
optional evidence model there or in **Settings → Integrations**. The 879 MB
download comes from Hugging Face. After installation the check runs offline.

Enter one claim and paste the source passage, including any exceptions. For
example, a vendor may say it reviews access every month. That statement alone
doesn't establish that an auditor verified the reviews. **Check locally**
compares the wording, sends neither field to a provider and saves neither to
report history. Check dates, attribution and scope yourself before relying on a
result. [See the evaluation and limits](evals/document-analysis/README.md).

If you're building tools, [test the local evidence model](evals/document-analysis/README.md#test-agent-output-from-a-build)
against invented tool contracts, run logs and findings. `npm run model:test`
checks the recorded results. `npm run model:improve` fits alternatives and
checks their judgments against the Rust code before staging any weights.

The rest of chat uses the provider you choose. If the model is installed,
it also checks claims the reviewer supported with one quote. It can flag them
for another look. It cannot turn a disputed or unsupported claim into a fact.

For on-device sentence labels, choose **Settings → Integrations → Reading lens
→ Local model only**. This separate, smaller model uses general labels even
on notes with citations. That setting skips the hosted main idea and risk
checks. It applies to the lens, leaving chat and other agent features unchanged.

### Research from the editor

Ask in the agent panel while writing a note, editing a linked project file or
working on a standalone Markdown file. Choose a notes folder once to set up
the workspace. An isolated workspace limits access to its notes and permitted
projects. Each document keeps its own reports, even when two files have the
same name.

1. Ask a question such as “Research this draft only. Which teams had March
   data?” You can also select a passage and choose **Research**, or press
   **⌘⇧R** or **Ctrl+Shift+R** to prepare the question in chat. An attached
   selection shares just that passage. The rest of the draft stays out.
2. Choose **Sources** for **This note**, **Library**, **Notes** or **Attach**.
   To open **Attach** directly, use **⌘⇧K** or **Ctrl+Shift+K**. Paste a
   passage, choose a PDF or enter a public URL. Opening a URL contacts that
   site. For a post behind a login, paste the excerpt with its original link.
   **Save & attach** labels that as pasted text and keeps the link unopened.
3. Check the source names and web setting above your message. Attached
   passages default to web off. **Search the web** allows additional public
   lookups when your workspace permits them. “Do not use the web” overrides
   that choice for this question. If a requested passage is missing, chat
   keeps your question so you can attach it.
4. Press **Enter** to send. **Sources → Report settings** offers other
   formats, researchers and citation reviewers. The reviewer gets claims and
   passages in a fresh session without tools. Hosted roles receive the
   material for their part of the job. The optional local evidence model
   can withhold support for a claim based on a single quote.
5. Keep writing while the agent works. Switching notes stops an unfinished
   investigation. If you stop, a check fails or a save fails, a queued edit
   stays paused for review. **Retry save** keeps the result and skips another
   model run.
6. Click a citation to read the passage. **Open report** shows the draft,
   evidence, map and run details. **Sources → Past reports** reopens earlier
   work for this document. **Follow up in chat** keeps those sources and role
   choices with the web off. **Keep looking** continues the original search.
7. Tell the agent what to change, or use **Add findings** for one undoable
   insertion. The full report also lets you append a single finding or a
   draft with its caveats. If the draft has changed, **Check current draft**
   prepares another question with the latest text. If a linked passage has
   changed, reattach it first.

For a local run, choose **Connect oMLX** under **Report settings**. ChatGSD lists models at
`http://127.0.0.1:8000/v1/models` and initially assigns both roles to the first
one. You can change each role independently. Direct oMLX calls have no tools
or web search. ChatGSD never sends a failed local assignment to a hosted
provider. Codex and Antigravity keep their own sessions. Antigravity uses
Codex for web search. Engine Room search depends on the account.

#### Send out a swarm

Choose **Sources → Report settings → Swarm**. Start with the three suggested tasks, or
write your own. For example, ask one worker to find the original measurement,
one to check whether two accounts describe the same test, and one to propose
a repeatable way to settle a disagreement. Pick a model for each job. You
can assign the same model several times or mix models.

- **All local** moves hosted roles to oMLX. Attach a source for local workers.
  **Use Pi for local workers** appears when ChatGSD finds Node and a compatible
  npm installation of Pi (`@earendil-works/pi-coding-agent`, tested with
  1.8.0). Pi runs the selected oMLX model with one tool for searching the
  attached text. Each request can search three times across its eight
  highest-ranked attachments, up to 128,000 characters per attachment.
  There is no Pi coding session, shell, workspace tool or hosted fallback.
- **All on DeepSeek Flash** appears when Engine Room lists that model. It
  assigns the workers, lead writer and citation reviewer to Flash. Each
  role makes separate requests. Only hosted workers can use the web during
  a swarm. Turning web search off still sends each hosted role its inputs.
  A hosted lead receives source excerpts and the workers’ notes, including
  notes from local workers. Check the access description in **Report settings**.
- Choose 2 to 8 workers. Up to 3 run at once. ChatGSD groups jobs using the
  same local model so oMLX can finish one batch before loading another model.
  A local worker that returns malformed notes gets one retry on the same
  model. **Stop agent** stops active workers and cancels waiting workers.

Open **Worker notes** to inspect each worker’s leads, matched quotes and
gaps. The lead writes one draft. The reviewer checks claims against the
original passages, so multiple workers repeating a claim add no evidence.
Choose **Follow up in chat** and change **Format** in **Report settings** to
turn the same evidence into an implementation plan or an experiment.

#### How the reading lens guides research

With the reading lens model installed, Research checks selected passages
on this Mac, even when editor highlights are off. Say a plan assumes all ten
teams use the same format, but the pilot covered two teams and one format.
The lens asks a worker to look for an exception. The lead has to explain
which formats still need a test and what result would change the decision.
The same questions go straight to the researcher when you work without a swarm.

**Evidence** separates explicit source proposals and assumptions from measured
findings when the lens and wording agree. **Append supported findings** skips
those proposals and assumptions.

The optional evidence model checks worker observations against their quotes.
If a citation falls short, ChatGSD can search the captured sources again and
ask a local reviewer to check a better passage or a contradiction. With a
local writer too, it can try one narrower sentence in the draft. Both the
evidence model and a fresh citation review have to support the correction.
An unresolved claim stays flagged.

Research also checks the wording of percentages in the draft against the
cited text. “90% of a task” and “90% of tasks” describe different things.
When the original wording is unambiguous, the lens can quote an already
verified measurement directly. If the wording is unclear, the claim stays
open for review.

For a decision, the lens also looks for a proposed test in the draft. The
local writer tries to find a case where the test passes and the decision
still fails. A fresh session with the local reviewer compares the original
test and the replacement against the evidence and open questions. It can
reject the revision. Open **Run details** to see the questions, earlier
quotes and wording changes.

These extra checks use local models. They never turn on web search or call
a hosted model again. ChatGSD doesn’t train on the assignment. Your note
changes only when you choose to append a result.

### Develop an idea

Ask “Develop this idea. Propose a small May trial with one criterion for
expansion.” You can also select a passage and choose **Develop**. Review the
sources above the message, add material if useful and press **Enter**.
The first draft can appear during review. The agent can revise it twice.

**Open report** shows the written proposal. Use **Map** to explore a branch
or **Evidence** to check a claim against the quoted text, surrounding context
and the reviewer’s reasons. Context can weaken a verdict. The quote itself
must establish the claim. A missing review cannot establish support.

Choose **Follow up in chat** and ask the agent to explore, connect, challenge,
verify, defend or revisit the idea. For “Defend this idea,” the agent asks
one review question. Reply through **Follow up in chat**. To prepare a test,
choose **Experiment** under **Sources → Report settings → Format**. **Draft
experiment handoff in chat** puts the proposed experiment in the composer
for review. You decide whether to send it.

When the whole proposal fits in the reply, **Insert proposal** puts just that
text into your note. **Insert full report** adds the proposal, map, evidence
and open questions. Either action is one change. Undo once to remove it. **Watch local sources** checks for
changes every five minutes while the report is open, without a model call.

Captures stay in the current folder and account’s library. Removing one
leaves earlier reports intact. Reattach a fresh copy to update a snapshot.
Web downloads over 2,000,000 bytes and PDF files or extracted text over 20 MiB
are rejected. PDF pages without selectable text and other partial reads are
marked as excerpts. The reviewer checks the supplied evidence. It cannot
establish whether a source is accurate or up to date.

### Edit a note

Scratch keeps document editing on its direct TipTap transaction tools. The agent
has a separate caret that follows its work while your selection stays yours.
Edits land immediately, with a subtle highlight on the agent's current edit,
without deletion ghosts or approval controls. Choose **Follow agent** in the
formatted editor to keep its caret in view without moving yours. You can scroll
and type while following. Your choice carries across notes and app restarts.
Choose **Following agent** to turn it off, even while the agent is idle.
The agent is guided to edit one paragraph or coherent section at a time, keeping
dependent edits together. A brief, staggered text reveal makes new words visible
as they arrive; each document transaction stays atomic, and reduced-motion
preferences disable the animation. Normal editor Undo works within the current
note and cannot restore a different note. Conflicting external disk changes
still use the existing merge review controls.

While the agent is working on a request, the composer shows **Stop**, and
anything you type steers it: press Enter and the agent takes the message into
account from its next step, without starting over.

Each note keeps a working memory for the signed-in account. Ask the agent to
hold a thought for later and it saves it with the note. Expand the saved items
to revisit or forget one. The agent checks for
the requested follow-up as you write and saves its suggestion with the thought.
Assignments and wording choices also carry over across chats and app restarts.

Selecting text attaches it to the agent sidebar. Moving into the composer keeps
that selection ready to send. Clicking elsewhere in the note, collapsing the
selection with the keyboard, or pressing Escape clears the attachment. You can
also dismiss it with the selection card's close button.
After an agent edit, clicking in the note, moving the cursor, typing, or pressing
Escape also dismisses the run's selection highlight and the last working-range
highlight. The agent keeps its separate caret and edit target, so it can finish
the request without keeping your text visibly selected.
Opening the agent panel with `Cmd+Option+B`, `Cmd+J`, or its toolbar button focuses
the chat input right away. Closing it returns focus to the note without
moving your cursor, in both formatted and Markdown source mode.
Keyboard focus only crosses between the note and the sidebar when you move it:
`Cmd+Option+→` focuses the chat input, opening the sidebar if needed, and
`Cmd+Option+←` returns to the note where you left your cursor. Account checks,
coediting check-ins, and agent edits never move focus.

The panel is the one place to talk to the agent. **Pause** stops assistance in the current
note until **Write with me** or your next message resumes it. `Cmd+Option+Enter`
in the note opens the composer with the current selection or cursor as context.
Enter sends; Shift+Enter adds a newline. Closing the panel keeps the draft, the
conversation and any work in progress. Use the toolbar icon or `Cmd+J` to reopen it.

Opening the panel starts writing check-ins, which continue
after it closes. The agent takes one look at the whole note as soon as it is
following: a short note is read in full, a long one as up to 24 paragraph
openings spread from start to finish. After that it checks three seconds after
you stop typing or move to another part of the note, at most once every fifteen
seconds. Each check is one cheap `gpt-6-luna` Decisions request that evaluates
clarity, evidence, and development. A fourth question identifies the paragraph,
and a routing question chooses fast or deep work. These questions share one
bounded context: up to 6,000 characters of labelled prose, six recent messages,
and eight previously offered or dismissed suggestions. Unchanged passages reuse
the recent result, so staying put costs nothing. Blank notes and agent edits do
not start reviews.

A concern with probability at least 0.65 and a valid paragraph anchor starts the
writing agent. The classifier result is a lead, not a verified finding. The agent
reads the live note and makes one brief contextual offer, or stays silent if it
finds nothing worth adding. A newer offer replaces one you haven't touched; an
offer you have started answering or rewording stays. These background runs use
fresh ephemeral threads. They cannot access other apps or block on questions.
Evidence checks may use the enabled internet access, with one research task
limited to six search/fetch steps and a sixty-second research deadline. They do
not fill the chat history.

The agent makes a short rewrite itself when it finds one on its own: up to 400
characters, in text your cursor and selection are not in. It lands with the same
typing reveal as any agent edit, as one undo step, and the panel says what
changed with **Undo** and **Keep**. An undone change is not made again. Longer
rewrites, the sentence you are in, questions, moves and evidence stay offers.

The panel explains what the agent noticed, such as a claim
worth checking, a passage worth another look, or an idea to explore. A small
agent cursor glides from the panel header to the prose gutter beside the identified paragraph.
It never moves the user's mouse, typing cursor, or scroll position. **Show
passage** scrolls there and replays the gesture on request. Reduced motion skips the travel. Offscreen pointers hide instead of pointing
at unrelated text. Findings and pointers clear when the note changes or the
suggestion is dismissed. Results from an older document snapshot are discarded.

Four actions make the collaboration tangible: propose an editable rewrite,
trace an argument to one useful question, research a claim with opened sources,
and preview moving a paragraph earlier. Each appears as a json-render card in
the conversation. **Add to chat** stages the card's context in the composer
without sending it.
A question card can carry up to four suggested answers as pills; one click sends
it, and `Cmd+Enter` sends what you typed. A reply can end with suggested next
steps as pills too. Each pill sends exactly the text it shows, only the latest
reply's pills are live, and none can be clicked while the agent is working. The
starters above the composer are written for the note. As soon as the agent is
following a note, before its first look, one read-only Luna run proposes three or
four next moves. The note's text travels with the request, so that run takes one
model turn and no tool call. Any later check that raises something refreshes
them. Clicking one sends it as your message. A note you return to shows its last
starters at once while fresh ones are written. Until a note has any, four
standing starters show, ordered by the latest check's scores with the best fit
marked once it is more likely useful than not. A message you send first is never
queued behind that run.

An offer changes the document only when you accept it, in one undoable transaction.
Accepted rewrites and moves use the same progressive typing reveal and agent
caret as other agent edits; reduced motion shows the complete change immediately.
Changed or ambiguous passages disable acceptance until a fresh offer is made.

For ChatGPT, a Decisions classifier can choose Luna for straightforward work.
Clear conversational turns skip the extra request. Ambiguous requests have a
350 ms classification budget. If the classifier is unavailable, uncertain or
times out, the selected model handles the message. A request to change the
draft makes the edit directly. Ask to see a version first for a preview.

Short wording questions, single-line suggestions and tone follow-ups can
use a read-only turn in chat. Codex and Engine Room keep your selected model
for these replies. Codex prepares an empty thread while the panel is open.
That step sends no draft or typed message. If you ask for an edit while the
reply is coming in, the request waits for a turn with editing tools.

With Gemini 4 Neon or Carbon selected, open the model picker and turn on
**Quick replies** to use Gemini 4 Hydrogen on Low for short wording questions
and tone changes in chat. The switch appears when your Antigravity account
offers that model and effort. It starts off. The quicker model keeps your
conversation and selection, and can read the live draft. Edits, research and
requests with attached sources keep their usual settings.
See [native timing measurements](docs/chat-dynamics.md#where-the-time-goes).

Small gutter markers identify passages changed in the latest editing turn.
Hover, click, or focus a marker to inspect a read-only, word-level before/after
diff rendered by [Pierre Diffs](https://diffs.com/). The viewer loads only when
opened. Markers follow text as it moves and disappear when you edit their passage
or switch notes; the saved record remains available.

Each new editing turn also has a **Changes this turn** card in the conversation.
Successful edits are saved as they happen, including other-note edits and edits
made before a turn was interrupted. They remain available in earlier conversations.
Saves use stable session ownership, so renaming a note while a save is queued
does not lose its recorded changes.
The record excludes your own intervening edits; later typing or Undo does not
rewrite it. This is an edit-time record, not an approval step or a new revision
system. Conversations saved before change recording was added have no diff cards.

A request to change the note stays open after the agent replies. While it is
open, the check-in runs sooner: two seconds after you stop typing, at most once
every ten seconds, and the same cheap classifier also judges whether your edit
lets the agent continue. Only then does a full turn run, on Luna or the selected
model as routed. If a question is waiting, that turn tells the agent to read
again instead of pretending you answered. When the classifier is confident the
request is finished, check-ins return to the slower cadence. Questions,
suggestions and research never open a request. Changes made while the agent is
working wait until that turn finishes. Agent edits, selection moves and document
loading do not trigger check-ins. These check-ins use your ChatGPT plan.
**Pause** and errors stop them for the current note. Opening ChatGSD with the
panel closed does not start model requests.

macOS installs and automatic updates include [Cua Driver](https://cua.ai/docs/cua-driver/quickstart)
0.38.0, so computer use needs no separate driver installation. Computer use requires
macOS 13 or later. **Computer access** is on by default under **Settings →
Integrations → Agent**. The choice is saved with the notes folder; turning it
off pauses the active session. For example: “Find the project brief in Box and use
it to update this section.” The run can access other apps and your signed-in
browser; captured text and screenshots are sent to ChatGPT. Screenshot pixels
are not saved in Scratch's conversation history, but tool text and extracted
information can be.

On macOS, choose **Set up Cua permissions** in Settings → Integrations, grant ChatGSD Accessibility and
Screen Recording in System Settings, then fully quit and reopen ChatGSD.
ChatGSD starts its bundled driver as an embedded child process, so those grants
belong to ChatGSD. Installing or updating the app does not grant OS permissions.
Apple Silicon source builds prepare the pinned, checksum-verified driver automatically
before `tauri dev` or `tauri build`. `CUA_DRIVER_PATH` can select an explicit
executable for development; otherwise the bundled copy takes priority over PATH.

Computer use is background-only; desktop input and foreground delivery are
rejected. Unsupported interactions fail rather than take over your keyboard or
mouse. Scratch note edits stay on the direct editor tools. Sign-in, MFA, CAPTCHAs
and OS permission prompts stay with you. **Pause** ends the run and its owned
Cua processes; it does not undo actions already performed in other apps. Only
one computer-use run may control other apps at a time.

## Keyboard Shortcuts

ChatGSD is designed to be usable without a mouse. Here are the essentials to get started:

| Shortcut          | Action                 |
| ----------------- | ---------------------- |
| `Cmd+N`           | New note               |
| `Cmd+D`           | Duplicate note         |
| `Delete`          | Delete note            |
| `Cmd+Backspace`   | Delete note            |
| `Cmd+P`           | Command palette        |
| `Cmd+K`           | Add/edit link          |
| `Cmd+F`           | Find in note           |
| `Cmd+Shift+C`     | Copy & Export menu     |
| `Cmd+Shift+M`     | Toggle Markdown source |
| `Cmd+Shift+Enter` | Toggle Focus mode      |
| `Cmd+Shift+F`     | Search notes           |
| `Cmd+J`           | Toggle agent panel     |
| `Cmd+Shift+K`     | Capture an idea source |
| `Cmd+Option+B`    | Toggle agent panel     |
| `Cmd+Option+→`    | Focus agent sidebar    |
| `Cmd+Option+←`    | Focus note             |
| `Cmd+Option+Enter` | Ask the agent about the selection |
| `Cmd+R`           | Reload current note    |
| `Cmd+,`           | Open settings          |
| `Cmd+Shift+B`     | Toggle sidebar         |
| `Cmd+B/I`         | Bold/Italic            |
| `Cmd+=/-/0`       | Zoom in/out/reset      |
| `↑/↓`             | Navigate notes         |

**Note:** On Windows, use `Ctrl` instead of `Cmd` for all shortcuts.

Many more shortcuts and features are available in the app—explore via the command palette (`Cmd+P` / `Ctrl+P`) or view the full reference in Settings → Shortcuts.

## Built With

[Tauri](https://tauri.app/) · [React](https://react.dev/) · [TipTap](https://tiptap.dev/) · [Tailwind CSS](https://tailwindcss.com/) · [Tantivy](https://github.com/quickwit-oss/tantivy)

## Contributing

Issues and pull requests are welcome at [mickr/chatgsd](https://github.com/mickr/chatgsd). Keep pull requests small and focused.

## License

[MIT](LICENSE). Copyright Eric Li (Scratch) and Mick Ryan (ChatGSD).
