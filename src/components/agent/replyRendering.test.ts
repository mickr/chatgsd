// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { createHtmlRenderer } from "@pierre/words/html";
import { code, diagramRenderer, inlineComponents } from "./replyRendering";
import { splitReply } from "../../lib/agent/ui/content";

const fence = "\x60\x60\x60";
const graph = fence + "mermaid\nflowchart TD\n  A --> B";
const replies: ReturnType<typeof createHtmlRenderer>[] = [];
function renderReply() {
  const renderer = createHtmlRenderer({ plugins: { code, mermaid: diagramRenderer() },
    components: inlineComponents, disallowedElements: ["img"] });
  replies.push(renderer);
  return (source: string, streaming = true) => {
    const parent = document.createElement("div");
    parent.innerHTML = renderer.render(source, streaming, streaming).html;
    return parent;
  };
}
afterEach(() => { for (const r of replies.splice(0)) r.dispose(); });

it("renders split inline tokens literally and does not load remote images", () => {
  const render = renderReply();
  render("**Here is *some");
  const root = render("**Here is *some code*** \x60a && b < 3\x60\n\n![pixel](https://example.org/a)", false);
  expect(root.querySelector("code")?.textContent).toBe("a && b < 3");
  expect(root.querySelector("code span")).toBeTruthy();
  expect(root.querySelector("img")).toBeNull();
});

it("streams a diagram as an inert image and keeps separate source for each closed fence", () => {
  const render = renderReply();
  const closed = graph + "\n" + fence;
  expect(render(graph).querySelector("img")?.src).toMatch(/^data:image\/svg\+xml/);
  const page = render(closed + "\n\n" + closed.replace("A --> B", "C --> D"), false);
  expect(page.querySelectorAll("img")).toHaveLength(2);
  expect(page.querySelectorAll("svg")).toHaveLength(0);
  expect(page.querySelectorAll("[data-diagram-toggle]")).toHaveLength(2);
  expect(page.querySelectorAll(".reply-figure pre")[1]?.textContent).toContain("C --> D");
});

it("retains a valid image during a broken edge and falls back to source for invalid final code", () => {
  const render = renderReply();
  render(graph);
  expect(render(graph + "\n  B --> C[unclosed").querySelector("img")).toBeTruthy();
  const invalid = render(fence + "mermaid\nnonsense\n" + fence, false);
  expect(invalid.querySelector("img")).toBeNull();
  expect(invalid.textContent).toContain("nonsense");
});

it("treats examples of interactive blocks inside longer fences as literal code", () => {
  const message = [fence + "\x60md", fence + "spec", "{}", fence, fence + "\x60"].join("\n");
  expect(splitReply(message, false)).toEqual([{ type: "text", text: message }]);
});
