import { Extension, Node, type JSONContent, type MarkdownToken } from "@tiptap/core";

/**
 * What Markdown reads as a comment: `<!-->`, `<!--->`, or `<!--` through `-->`.
 * One that is never closed runs to the end of the text, as it does in HTML.
 */
const COMMENT = "<!--(?:-?>|[\\s\\S]*?(?:-->|$))";
const INLINE_COMMENT = new RegExp(`^${COMMENT}`);
/** A line that opens with a comment, through the end of the line the comment closes on. */
const COMMENT_LINE = new RegExp(`^ {0,3}(${COMMENT}[^\\n]*)(?:\\n+|$)`);
const LINE_OPENING = /(?:^|\n) {0,3}<!--/;

function words(source: string): string {
  return source.replace(/^<!--/, "").replace(/-->$/, "").trim();
}

/**
 * A comment the writer left in the note's Markdown. It has no place in the
 * formatted text, so it shows as a small marker that names it on hover, and it
 * is written back to the file exactly as it was read.
 */
export const HtmlComment = Node.create({
  name: "htmlComment",
  group: "inline",
  inline: true,
  atom: true,

  addAttributes() {
    return {
      source: {
        default: "<!---->",
        parseHTML: (element) => element.getAttribute("data-html-comment"),
        renderHTML: (attributes) => ({
          "data-html-comment": attributes.source,
          title: words(attributes.source) || "Empty comment",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-html-comment]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", HTMLAttributes];
  },

  markdownTokenName: "htmlComment",

  markdownTokenizer: {
    name: "htmlComment",
    level: "inline" as const,
    start: "<!--",
    tokenize(src: string) {
      const match = src.match(INLINE_COMMENT);
      if (!match) return undefined;
      return { type: "htmlComment", raw: match[0], text: match[0] };
    },
  },

  parseMarkdown(token: MarkdownToken, helpers) {
    return helpers.createNode("htmlComment", { source: token.raw });
  },

  renderMarkdown(node: JSONContent) {
    return node.attrs?.source ?? "";
  },
});

/**
 * Markdown treats a line that opens with a comment as a block of raw HTML, which
 * the editor has no node for. Reading that line as a paragraph instead puts the
 * comment in the text, where `HtmlComment` keeps it.
 */
export const HtmlCommentLine = Extension.create({
  name: "htmlCommentLine",

  markdownTokenizer: {
    name: "htmlCommentLine",
    level: "block" as const,
    start: (src: string) => {
      const opening = src.match(LINE_OPENING);
      if (!opening || opening.index === undefined) return -1;
      return opening.index + (opening[0].startsWith("\n") ? 1 : 0);
    },
    tokenize(src: string, _tokens: MarkdownToken[], helpers) {
      const match = src.match(COMMENT_LINE);
      if (!match) return undefined;
      return {
        type: "paragraph",
        raw: match[0],
        text: match[1],
        tokens: helpers.inlineTokens(match[1]),
      };
    },
  },
});
