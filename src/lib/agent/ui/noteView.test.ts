// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import { resolveNoteView, type NoteViewRequest } from "./noteView";

const matrix =
  "## Compatibility\n\n| Implementation | Legacy | Identity |\n| --- | --- | --- |\n| Wrapper | Pass | Fail |";
const checks: NoteViewRequest = {
  heading: "Compatibility",
  kind: "checks",
  choices: [],
};
function resolve(markdown: string, request: NoteViewRequest) {
  const editor = new Editor({
    extensions: [StarterKit, TableKit, Markdown],
    content: markdown,
    contentType: "markdown",
  });
  try {
    return resolveNoteView(editor.state.doc, request);
  } finally {
    editor.destroy();
  }
}
describe("source-backed reading views", () => {
  it("reads the actual Markdown table and does not borrow cells from another section", () => {
    expect(resolve(matrix + "\n\n## Other\n\nUnrelated", checks)?.data).toEqual(
      {
        kind: "checks",
        columns: ["Implementation", "Legacy", "Identity"],
        rows: [["Wrapper", "Pass", "Fail"]],
      },
    );
    expect(resolve(matrix.replace("Fail", "Pending"), checks)).toBeNull();
    expect(resolve(matrix + "\n\n" + matrix, checks)).toBeNull();
    expect(
      resolve(
        "## Compatibility\n\n## Other\n\n" + matrix.split("\n\n")[1],
        checks,
      ),
    ).toBeNull();
  });
  it("requires every quoted alternative to still exist unambiguously in the named section", () => {
    const request: NoteViewRequest = {
      heading: "Revisions",
      kind: "passages",
      choices: [
        { label: "Before", quote: "Passed on abc." },
        { label: "After", quote: "Failed on def." },
      ],
    };
    const original = "## Revisions\n\nPassed on `abc`. Failed on `def`.";
    expect(resolve(original, request)?.data).toEqual({
      kind: "passages",
      choices: request.choices,
    });
    expect(resolve(original.replace("Failed", "Passed"), request)).toBeNull();
    expect(resolve(original + "\n\nPassed on abc.", request)).toBeNull();
  });
});
