import { Mark, type JSONContent, type MarkdownToken } from "@tiptap/core";

const NAME = "markdownEscape";
/** The characters Markdown lets a backslash escape: ASCII punctuation. */
const ESCAPABLE = /[!-/:-@[-`{-~]/g;

/**
 * A character the note's Markdown escapes with a backslash, such as the star in
 * `\*`. In the editor it is ordinary text. The mark only remembers that the file
 * escaped it, so the backslash is written back and the character is not read as
 * formatting the next time the note opens.
 */
export const MarkdownEscape = Mark.create({
  name: NAME,
  inclusive: false,

  parseHTML() {
    return [{ tag: "span[data-markdown-escape]" }];
  },

  renderHTML() {
    return ["span", { "data-markdown-escape": "" }, 0];
  },

  markdownTokenName: "escape",

  parseMarkdown(token: MarkdownToken, helpers) {
    return helpers.applyMark(NAME, [helpers.createTextNode(token.text ?? "")]);
  },
});

function escaped(node: JSONContent): boolean {
  return node.type === "text" && !!node.marks?.some((mark) => mark.type === NAME);
}

function holdsEscape(node: JSONContent): boolean {
  return escaped(node) || !!node.content?.some(holdsEscape);
}

/**
 * The document with each escaped character's backslash written into its text.
 * The serializer writes text as it stands and gives a mark only an opening and
 * a closing, which can't put a backslash before each of several characters.
 */
export function withEscapes(node: JSONContent): JSONContent {
  if (!holdsEscape(node)) return node;
  if (!escaped(node)) return { ...node, content: node.content?.map(withEscapes) };
  const marks = node.marks?.filter((mark) => mark.type !== NAME);
  return {
    type: "text",
    text: (node.text ?? "").replace(ESCAPABLE, "\\$&"),
    ...(marks?.length ? { marks } : {}),
  };
}
