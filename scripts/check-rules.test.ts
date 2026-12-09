import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { directSerialize, literalColors } from "./check-rules.mjs";

const file = resolve(__dirname, "../src/components/editor/Example.tsx");
const lines = (text: string) => directSerialize(file, text).map((hit: { line: number }) => hit.line);

describe("markdown-serialize", () => {
  it("flags every spelling of TipTap's raw serializer", () => {
    expect(
      lines(
        [
          "manager.serialize(doc.toJSON());",
          "editor.storage.markdown.manager.serialize(json);",
          "editor.markdown.serialize(editor.getJSON());",
          "editor.markdown?.serialize(json);",
          "const md = editor.getMarkdown();",
          "instance?.getMarkdown?.();",
        ].join("\n"),
      ),
    ).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("leaves the supported path and unrelated serializers alone", () => {
    expect(
      lines(
        [
          "serializeDocument(editor);",
          "serializeMarkdownJson(json);",
          "getMarkdown(instance);",
          "new XMLSerializer().serializeToString(node);",
          "JSON.stringify(state);",
          "url.searchParams.serialize;",
          "DOMSerializer.fromSchema(schema).serializeFragment(slice);",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("allows the raw serializer inside documentTools.ts, which wraps it", () => {
    expect(directSerialize(resolve(__dirname, "../src/lib/agent/documentTools.ts"), "manager.serialize(json);")).toEqual([]);
  });
});

describe("theme-color", () => {
  const css = resolve(__dirname, "../src/components/Example.css");
  it("flags literal colours and lets tokens and shadows through", () => {
    const hits = literalColors(
      css,
      [".a { color: white; }", ".b { background: #fff; }", ".c { color: var(--color-text); }", ".d { box-shadow: 0 1px 2px rgb(0 0 0 / .1); }"].join("\n"),
    );
    expect(hits.map((hit: { line: number }) => hit.line)).toEqual([1, 2]);
  });
});
