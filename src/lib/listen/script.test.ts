// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { Mapping } from "@tiptap/pm/transform";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { docRange, listenScript, sentenceAt, sentenceStarts, wordAt, type ListenChunk } from "./script";

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const NOTE = `# Launch plan

We ship on **Monday**. The [rollout doc](https://example.com) has the steps.

- Freeze the branch.
- Tag the release.

\`\`\`sh
npm run deploy --prod
\`\`\`

Support is on call all week.`;

function editorWith(markdown: string) {
  const editor = new Editor({ element: document.createElement("div"), extensions: [StarterKit, Markdown] });
  editors.push(editor);
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  return editor;
}

/** Records every edit after the script is built, as the player does. */
function trackEdits(editor: Editor) {
  const edits = new Mapping();
  editor.on("transaction", ({ transaction, appendedTransactions }) => {
    for (const tr of [transaction, ...appendedTransactions]) if (tr.docChanged) edits.appendMapping(tr.mapping);
  });
  return edits;
}

function shown(editor: Editor, chunk: ListenChunk, span: { start: number; end: number }, edits = new Mapping()) {
  const range = docRange(chunk, span, edits);
  return range && editor.state.doc.textBetween(range.from, range.to);
}

function spokenSentences(editor: Editor, chunks = listenScript(editor.state.doc)) {
  return chunks.flatMap((chunk) =>
    chunk.sentences.map((sentence) => ({ spoken: chunk.text.slice(sentence.start, sentence.end), shown: shown(editor, chunk, sentence) })),
  );
}

it("reads prose, headings and list items as plain text, skipping code", () => {
  const editor = editorWith(NOTE);
  expect(spokenSentences(editor).map((sentence) => sentence.spoken)).toEqual([
    "Launch plan",
    "We ship on Monday.",
    "The rollout doc has the steps.",
    "Freeze the branch.",
    "Tag the release.",
    "Support is on call all week.",
  ]);
});

it("highlights exactly the text being spoken, across links and bold", () => {
  const editor = editorWith(NOTE);
  for (const { spoken, shown } of spokenSentences(editor)) expect(shown).toBe(spoken);
});

it("keeps abbreviations and soft-wrapped lines inside one sentence", () => {
  const editor = editorWith("Dr. Smith called about the plan\nand left a message. Then she hung up.");
  expect(spokenSentences(editor).map((sentence) => sentence.spoken)).toEqual([
    "Dr. Smith called about the plan\nand left a message.",
    "Then she hung up.",
  ]);
});

it("starts with a short chunk, counts block breaks against the limit, and never splits a sentence", () => {
  const sentence = "This sentence is about forty characters.";
  const editor = editorWith(Array(60).fill(sentence).join("\n\n"));
  const chunks = listenScript(editor.state.doc, { firstChunk: 100, laterChunks: 500 });
  expect(chunks[0].text.length).toBeLessThanOrEqual(100);
  expect(chunks.slice(1).every((chunk) => chunk.text.length <= 500)).toBe(true);
  expect(chunks.flatMap((chunk) => chunk.sentences)).toHaveLength(60);
  for (const { spoken } of spokenSentences(editor, chunks)) expect(spoken).toBe(sentence);
});

it("skips blocks the writer can't see", () => {
  const editor = editorWith("Visible first.\n\nHidden middle.\n\nVisible last.");
  let hiddenPos = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === "Hidden middle.") hiddenPos = pos;
  });
  const chunks = listenScript(editor.state.doc, { hidden: (pos) => pos === hiddenPos });
  expect(chunks.flatMap((chunk) => chunk.sentences.map((s) => chunk.text.slice(s.start, s.end)))).toEqual([
    "Visible first.",
    "Visible last.",
  ]);
});

it("keeps highlighting the right words after the writer edits above and inside them", () => {
  const editor = editorWith("One red blue. Two more words.\n\nSupport is on call all week.");
  const [chunk] = listenScript(editor.state.doc);
  const edits = trackEdits(editor);
  editor.commands.insertContentAt(1, "Draft: ");
  // Typing inside the same text run, before the sentence being read.
  const redEnd = editor.state.doc.textContent.indexOf("red") + "red".length + 1;
  editor.commands.insertContentAt(redEnd, "X");
  expect(shown(editor, chunk, chunk.sentences[1], edits)).toBe("Two more words.");
  expect(shown(editor, chunk, chunk.sentences[2], edits)).toBe("Support is on call all week.");
});

it("drops the highlight for text the writer deleted", () => {
  const editor = editorWith("Keep this.\n\nDelete this.");
  const [chunk] = listenScript(editor.state.doc);
  const edits = trackEdits(editor);
  const second = editor.state.doc.child(1);
  const start = editor.state.doc.child(0).nodeSize;
  editor.commands.deleteRange({ from: start, to: start + second.nodeSize });
  expect(docRange(chunk, chunk.sentences[1], edits)).toBeNull();
  expect(shown(editor, chunk, chunk.sentences[0], edits)).toBe("Keep this.");
});

it("times sentences by their first spoken word and finds the word playing", () => {
  const editor = editorWith("One two. Three four.");
  const [chunk] = listenScript(editor.state.doc);
  // [start, length, ms] per word, as the synthesizer reports them.
  const words = [0, 3, 0, 4, 3, 400, 9, 5, 1100, 15, 4, 1500];
  const starts = sentenceStarts(chunk, words);
  expect(starts).toEqual([0, 1.1]);
  expect(sentenceAt(starts, 1.0)).toBe(0);
  expect(sentenceAt(starts, 1.2)).toBe(1);
  expect(wordAt(words, 399)).toBe(0);
  expect(wordAt(words, 1100)).toBe(2);
  expect(wordAt(words, 99999)).toBe(3);
});

it("never lets a sentence with no spoken words displace the one playing", () => {
  const editor = editorWith("Hello there.\n\n…\n\nGoodbye.");
  const [chunk] = listenScript(editor.state.doc);
  expect(chunk.sentences).toHaveLength(3);
  const goodbye = chunk.text.indexOf("Goodbye");
  const words = [0, 5, 0, 6, 5, 300, goodbye, 7, 1200];
  const starts = sentenceStarts(chunk, words);
  expect(sentenceAt(starts, 0.5)).toBe(0);
  expect(sentenceAt(starts, 1.3)).toBe(2);
});
