// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import { Markdown } from "@tiptap/markdown";
import { Frontmatter } from "../../../components/editor/Frontmatter";
import { sentencesIn } from "./blocks";
import {
  certaintyFor,
  clearMeaningCache,
  labelBlocks,
  pickVocabulary,
  type LensLabelled,
} from "./meaning";
import type { LensBlock } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const editors: Editor[] = [];

function parseNote(markdown: string) {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit.configure({ link: false }), Link.configure({ openOnClick: false }), Frontmatter, Markdown],
  });
  editor.commands.setContent(editor.storage.markdown.manager.parse(markdown));
  editors.push(editor);
  return editor.state.doc;
}

function blockWithSentences(count: number, prefix: string): LensBlock {
  const text = Array.from({ length: count }, (_, i) => `${prefix} sentence number ${i + 1} has words.`).join(" ");
  return { text, sentences: sentencesIn(text) };
}

beforeEach(() => {
  invoke.mockReset();
  clearMeaningCache();
});

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

describe("certaintyFor", () => {
  it("draws solid only when every run agreed, and dotted on a split vote", () => {
    expect(certaintyFor(3)).toBe("solid");
    expect(certaintyFor(2)).toBe("dotted");
    expect(certaintyFor(1)).toBe("dotted");
    expect(certaintyFor(0)).toBeNull();
  });
});

describe("pickVocabulary", () => {
  it("picks research when the note has three or more links, bare URLs, or citation markers", () => {
    expect(
      pickVocabulary(parseNote("First fact [1]. Second fact [2]. Third fact [3].")),
    ).toBe("research");

    expect(
      pickVocabulary(
        parseNote("See [A](https://a.example), [B](https://b.example), and [C](https://c.example)."),
      ),
    ).toBe("research");

    expect(
      pickVocabulary(
        parseNote("Sources: https://a.example, [B](https://b.example), and a note [1]."),
      ),
    ).toBe("research");

    expect(
      pickVocabulary(parseNote("Only two links: [A](https://a.example) and https://b.example.")),
    ).toBe("general");

    // Links or bracketed numbers inside code blocks and inline code don't count as research citations.
    expect(
      pickVocabulary(
        parseNote(
          "Use `items[1]`, `items[2]`, and `items[3]` here.\n\n```ts\nconst urls = ['https://a.example', 'https://b.example', 'https://c.example'];\n```",
        ),
      ),
    ).toBe("general");
  });
});

describe("labelBlocks", () => {
  it("runs one labelling call at a time across concurrent requests, staying under the gateway rate limit", async () => {
    let running = 0;
    let peak = 0;
    invoke.mockImplementation(async (_command: string, args: { sentences: string[] }) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 0));
      running -= 1;
      return args.sentences.map(() => ({ label: "claim", agreeing: 3 }));
    });

    const notes = ["First", "Second", "Third"].map((prefix) => [blockWithSentences(4, prefix)]);
    const marks = await Promise.all(notes.map((blocks) => labelBlocks(blocks, "general")));

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
    expect(marks.map((note) => note.length)).toEqual([4, 4, 4]);
  });

  it("keeps labelling later calls after one call fails", async () => {
    invoke.mockRejectedValueOnce("Engine Room is busy.");
    invoke.mockImplementation(async (_command: string, args: { sentences: string[] }) =>
      args.sentences.map(() => ({ label: "claim", agreeing: 3 })),
    );
    const onError = vi.fn();

    const [failed, labelled] = await Promise.all([
      labelBlocks([blockWithSentences(4, "Failing")], "general", { onError }),
      labelBlocks([blockWithSentences(4, "Working")], "general"),
    ]);

    expect(failed).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith("Engine Room is busy.");
    expect(labelled).toHaveLength(4);
  });

  it("skips notes with fewer than three labelled-size sentences", async () => {
    const blocks = [blockWithSentences(2, "Short")];
    const marks = await labelBlocks(blocks, "general");
    expect(marks).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("batches whole blocks up to 12 sentences, sends last 4 sentences as context, and caches per sentence", async () => {
    // 5 + 6 = 11 in batch 1; 4 in batch 2 (keeps block boundaries intact).
    const blocks = [
      blockWithSentences(5, "Alpha"),
      blockWithSentences(6, "Beta"),
      blockWithSentences(4, "Gamma"),
    ];

    invoke.mockImplementation(async (_cmd: string, args: { sentences: string[] }) =>
      args.sentences.map((_, i): LensLabelled => {
        if (i === 0) return { label: "claim", agreeing: 3 };
        if (i === 1) return { label: "support", agreeing: 2 };
        return { label: null, agreeing: 0 };
      }),
    );

    const first = await labelBlocks(blocks, "general");
    expect(invoke).toHaveBeenCalledTimes(2);

    const firstCall = invoke.mock.calls[0][1] as {
      sentences: string[];
      context: string[];
      vocabulary: string;
    };
    expect(firstCall.sentences).toHaveLength(11);
    expect(firstCall.context).toEqual([]);
    expect(firstCall.vocabulary).toBe("general");

    const secondCall = invoke.mock.calls[1][1] as {
      sentences: string[];
      context: string[];
      vocabulary: string;
    };
    expect(secondCall.sentences).toHaveLength(4);
    expect(secondCall.context).toEqual(firstCall.sentences.slice(-4));
    expect(secondCall.vocabulary).toBe("general");

    expect(first).toHaveLength(4);
    expect(first[0]).toMatchObject({ kind: "meaning", block: 0, label: "claim", certainty: "solid" });
    expect(first[1]).toMatchObject({ kind: "meaning", block: 0, label: "support", certainty: "dotted" });
    expect(first[2]).toMatchObject({ kind: "meaning", block: 2, label: "claim", certainty: "solid" });
    expect(first[3]).toMatchObject({ kind: "meaning", block: 2, label: "support", certainty: "dotted" });

    // Cached sentences produce marks with no gateway call.
    const second = await labelBlocks(blocks, "general");
    expect(second).toEqual(first);
    expect(invoke).toHaveBeenCalledTimes(2);

    // Different vocabulary misses cache and invokes again.
    await labelBlocks(blocks, "research");
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("sends only the edited sentence with its 4 preceding sentences as context when one sentence changes", async () => {
    const original = [
      blockWithSentences(3, "Intro"),
      blockWithSentences(3, "Body"),
    ];
    invoke.mockImplementation(async (_cmd: string, args: { sentences: string[] }) =>
      args.sentences.map((): LensLabelled => ({ label: "support", agreeing: 3 })),
    );

    const initialMarks = await labelBlocks(original, "general");
    expect(initialMarks).toHaveLength(6);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Edit just sentence 2 in block 1 (index 4 in the 6-sentence note).
    const editedBodyText = [
      "Body sentence number 1 has words.",
      "Body sentence number 2 was revised by the writer.",
      "Body sentence number 3 has words.",
    ].join(" ");
    const editedBlocks: LensBlock[] = [
      original[0],
      { text: editedBodyText, sentences: sentencesIn(editedBodyText) },
    ];

    invoke.mockResolvedValueOnce([{ label: "claim", agreeing: 3 }]);
    const updatedMarks = await labelBlocks(editedBlocks, "general");

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]).toEqual([
      "lens_label",
      {
        sentences: ["Body sentence number 2 was revised by the writer."],
        context: [
          "Intro sentence number 1 has words.",
          "Intro sentence number 2 has words.",
          "Intro sentence number 3 has words.",
          "Body sentence number 1 has words.",
        ],
        vocabulary: "general",
        labeller: "assisted",
      },
    ]);

    expect(updatedMarks).toHaveLength(6);
    expect(updatedMarks[4]).toMatchObject({ kind: "meaning", block: 1, label: "claim", certainty: "solid" });
    expect(updatedMarks[0]).toMatchObject({ kind: "meaning", block: 0, label: "support", certainty: "solid" });
  });

  it("keeps other batches' marks and reports the error once when a batch fails", async () => {
    const blocks = [
      blockWithSentences(8, "First"),
      blockWithSentences(7, "Second"),
      blockWithSentences(6, "Third"),
    ];

    invoke
      .mockResolvedValueOnce(
        Array.from({ length: 8 }, (_, i): LensLabelled => ({
          label: i === 0 ? "claim" : null,
          agreeing: i === 0 ? 3 : 0,
        })),
      )
      .mockRejectedValueOnce("Engine Room is busy (429).")
      .mockRejectedValueOnce("Another error that must not duplicate.");

    const onError = vi.fn();
    const marks = await labelBlocks(blocks, "general", { onError });

    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ kind: "meaning", block: 0, label: "claim", certainty: "solid" });
    expect(onError).toHaveBeenCalledExactlyOnceWith("Engine Room is busy (429).");
  });

  it("does not cache a partial response as a batch of mostly unmarked sentences", async () => {
    const blocks = [blockWithSentences(4, "Incomplete")];
    const onError = vi.fn();
    const row = { label: "support", agreeing: 3 };
    invoke.mockResolvedValueOnce([row]).mockResolvedValueOnce([row, row, row, row]);
    expect(await labelBlocks(blocks, "general", { onError })).toEqual([]);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Incomplete"));
    expect(await labelBlocks(blocks, "general")).toHaveLength(4);
    expect(invoke.mock.calls[1][1].sentences).toHaveLength(4);
  });

  it("retries a full batch with an invalid label or inconsistent agreement", async () => {
    const blocks = [blockWithSentences(3, "Invalid")];
    const good = { label: "assumption", agreeing: 3 };
    for (const bad of [{ label: "approved", agreeing: 3 }, { label: null, agreeing: 1 }, { ...good, agreeing: 0 }]) {
      const onError = vi.fn();
      invoke.mockResolvedValueOnce([good, bad, good]);
      expect(await labelBlocks(blocks, "general", { onError })).toEqual([]);
      expect(onError).toHaveBeenCalledOnce();
    }
    invoke.mockResolvedValueOnce([good, good, good]);
    expect(await labelBlocks(blocks, "general")).toHaveLength(3);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("retains succeeding later batches after a middle batch fails", async () => {
    const blocks = [
      blockWithSentences(8, "First"),
      blockWithSentences(7, "Second"),
      blockWithSentences(6, "Third"),
    ];

    invoke
      .mockResolvedValueOnce(
        Array.from({ length: 8 }, (_, i): LensLabelled => ({
          label: i === 0 ? "support" : null,
          agreeing: i === 0 ? 3 : 0,
        })),
      )
      .mockRejectedValueOnce(new Error("Temporary 503"))
      .mockResolvedValueOnce(
        Array.from({ length: 6 }, (_, i): LensLabelled => ({
          label: i === 0 ? "recommendation" : null,
          agreeing: i === 0 ? 3 : 0,
        })),
      );

    const onError = vi.fn();
    const marks = await labelBlocks(blocks, "general", { onError });

    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatchObject({ kind: "meaning", block: 0, label: "support", certainty: "solid" });
    expect(marks[1]).toMatchObject({ kind: "meaning", block: 2, label: "recommendation", certainty: "solid" });
    expect(onError).toHaveBeenCalledExactlyOnceWith("Temporary 503");
  });

  it("passes the chosen labeller to lens_label and separates cache entries by labeller and model install state", async () => {
    const blocks = [blockWithSentences(3, "Mode")];

    invoke.mockResolvedValueOnce([
      { label: "claim", agreeing: 2, settledBy: "vote" },
      { label: "support", agreeing: 3, settledBy: "vote" },
      { label: null, agreeing: 0, settledBy: "vote" },
    ]);
    const voteMarks = await labelBlocks(blocks, "general", {
      labeller: "vote",
      modelInstalled: false,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][1]).toMatchObject({ labeller: "vote" });
    expect(voteMarks[0]).toMatchObject({ label: "claim", certainty: "dotted", settledBy: "vote" });

    // Switching to assisted must not serve the cached vote labels.
    invoke.mockResolvedValueOnce([
      { label: "support", agreeing: 1, settledBy: "model" },
      { label: "support", agreeing: 3, settledBy: "vote" },
      { label: null, agreeing: 0, settledBy: "vote" },
    ]);
    const assistedWithoutModel = await labelBlocks(blocks, "general", {
      labeller: "assisted",
      modelInstalled: false,
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1][1]).toMatchObject({ labeller: "assisted" });
    expect(assistedWithoutModel[0]).toMatchObject({
      label: "support",
      certainty: "dotted",
      settledBy: "model",
    });

    // Installing the model under assisted must also miss the pre-install cache.
    invoke.mockResolvedValueOnce([
      { label: "assumption", agreeing: 1, settledBy: "model" },
      { label: "support", agreeing: 3, settledBy: "vote" },
      { label: null, agreeing: 0, settledBy: "vote" },
    ]);
    const assistedWithModel = await labelBlocks(blocks, "general", {
      labeller: "assisted",
      modelInstalled: true,
    });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(assistedWithModel[0]).toMatchObject({
      label: "assumption",
      certainty: "dotted",
      settledBy: "model",
    });

    // Local mode passes "local" and preserves settledBy: "model" on solid marks.
    invoke.mockResolvedValueOnce([
      { label: "claim", agreeing: 3, settledBy: "model" },
      { label: null, agreeing: 0, settledBy: "model" },
      { label: null, agreeing: 0, settledBy: "model" },
    ]);
    const localMarks = await labelBlocks(blocks, "general", {
      labeller: "local",
      modelInstalled: true,
    });
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(invoke.mock.calls[3][1]).toMatchObject({ labeller: "local" });
    expect(localMarks[0]).toMatchObject({
      label: "claim",
      certainty: "solid",
      settledBy: "model",
    });
  });
});
