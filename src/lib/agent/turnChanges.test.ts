import { describe, expect, it } from "vitest";
import { fileChange } from "./turnChanges";

describe("file changes the engine reports", () => {
  it("turns a Codex unified diff into hunks at their old line numbers", () => {
    const change = fileChange("/repo/README.md", {
      format: "patch",
      kind: "update",
      diff: "--- a/README.md\n+++ b/README.md\n@@ -9,3 +9,3 @@\n context\n-Apple Silicon Macs only.\n+Apple Silicon Macs only (macOS 13+).\n tail\n",
    });
    expect(change).toEqual({
      noteTitle: "/repo/README.md",
      file: "/repo/README.md",
      hunks: [{ before: ["Apple Silicon Macs only."], after: ["Apple Silicon Macs only (macOS 13+)."], line: 10 }],
    });
  });

  it("shows a new file whole and an ACP edit as its changed lines", () => {
    expect(fileChange("/repo/new.js", { format: "patch", kind: "add", diff: "a\nb\n" }).hunks)
      .toEqual([{ before: [], after: ["a", "b"], line: 1 }]);
    expect(fileChange("/repo/x.js", { format: "text", before: "a\nb\nc", after: "a\nB\nc" }).hunks)
      .toEqual([{ before: ["b"], after: ["B"], line: 2 }]);
  });
});
