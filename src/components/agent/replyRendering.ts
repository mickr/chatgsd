import { escapeHtml, type MermaidPlugin } from "@pierre/words/html";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import pierreDark from "@pierre/highlights/themes/pierre-dark";
import pierreLight from "@pierre/highlights/themes/pierre-light";
import { render } from "pele";

export const code = createHighlightsPlugin({
  themes: { light: pierreLight, dark: pierreDark },
  defaultColor: false,
});

// Words passes the escaped inline code element. Decode only HTML entities and
// let the highlighter escape the literal text again, never parse it as markup.
export const inlineComponents = {
  inlineCode(html: string) {
    const match = /^(<code[^>]*>)([^<]{1,512})<\/code>$/.exec(html);
    if (!match || !/[=(){}<>[\].&]/.test(match[2])) return html;
    const span = document.createElement("textarea");
    span.innerHTML = match[2];
    const tokens = code.highlight({ language: "ts", code: span.value, isIncomplete: false });
    return tokens ? match[1] + tokens + "</code>" : html;
  },
};

// One open fence per Markdown instance. Never share a partial across turns.
export function diagramRenderer(): MermaidPlugin {
  let last: { code: string; image: string } | undefined;
  return { render({ code, isIncomplete }) {
    if (!code.trim() || code.length > 16_000) {
      last = undefined;
      return null;
    }
    let image: string;
    try {
      const result = render(code, {
        links: false, images: false, maxEdges: 160, outputLimit: 500_000,
        responsive: false, fontSize: 14, maxWidth: 480,
      });
      if (!/<(?:path|rect|line|circle|text|polygon)\b/.test(result.svg)) return null;
      // Keep generated markup outside the webview DOM. Ordinary images stay blocked.
      image = '<img class="reply-diagram" alt="Mermaid ' + escapeHtml(result.type) +
        ' diagram" src="data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.svg) + '">';
      last = isIncomplete ? { code, image } : undefined;
    } catch {
      if (!isIncomplete || !last || !code.startsWith(last.code)) {
        last = undefined;
        return null;
      }
      image = last.image;
    }
    if (isIncomplete) return image;
    return '<div class="reply-figure"><button type="button" data-diagram-toggle aria-pressed="false">Source</button>' +
      image + '<pre hidden><code>' + escapeHtml(code) + '</code></pre></div>';
  } };
}
