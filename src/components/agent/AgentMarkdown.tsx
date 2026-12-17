import { memo, useCallback, useMemo, useRef, type MouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { Markdown } from "@pierre/words/react";
import { code, diagramRenderer, inlineComponents } from "./replyRendering";
import { useOptionalAgentDocument } from "../../context/AgentDocumentContext";
import { errorMessage } from "../../services/agent";
import { openMarkdownLink } from "../../services/files";
import {
  isAllowedExternalUrl,
  isLocalDocumentLink,
  restoreAgentLinkHref,
  transformAgentLinkUrl,
} from "../../lib/links";
import { renderableSpec, splitReply } from "../../lib/agent/ui/content";
import { AgentSpec } from "./ui/AgentSpec";

const controls = { code: { copy: true, download: false } };
/** Replies never load remote images; the CSP would block them anyway. */
const disallowedElements = ["img"];

function setCopyLabel(button: HTMLButtonElement, label: string) {
  if (button.isConnected) button.textContent = label;
}

function Prose({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const plugins = useMemo(() => ({ code, mermaid: diagramRenderer() }), []);
  const doc = useOptionalAgentDocument();
  const basePathRef = useRef<string | null>(doc?.currentNote?.path ?? null);
  basePathRef.current = doc?.currentNote?.path ?? null;

  /** Links and Copy go through Tauri commands; the webview's own handling is unreliable. */
  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const toggle = event.target.closest<HTMLButtonElement>("[data-diagram-toggle]");
    if (toggle) {
      const figure = toggle.closest(".reply-figure")!;
      const image = figure.querySelector("img")!;
      image.hidden = !image.hidden;
      figure.querySelector("pre")!.hidden = !image.hidden;
      toggle.textContent = image.hidden ? "Diagram" : "Source";
      toggle.setAttribute("aria-pressed", String(image.hidden));
      return;
    }
    const link = event.target.closest("a[href]");
    if (link) {
      event.preventDefault();
      const rawHref = link.getAttribute("href") ?? "";
      const target = restoreAgentLinkHref(rawHref).trim();
      if (!target) return;
      if (isAllowedExternalUrl(target)) {
        void invoke("open_url_safe", { url: target }).catch((error) =>
          toast.error(errorMessage(error)),
        );
      } else if (isLocalDocumentLink(target)) {
        void openMarkdownLink(target, basePathRef.current).catch((error) =>
          toast.error(errorMessage(error)),
        );
      }
      return;
    }
    const button = event.target.closest<HTMLButtonElement>(
      'button[data-code-action="copy"]',
    );
    if (!button) return;
    event.stopPropagation();
    const block = button.closest<HTMLElement>('[data-markdown="code-block"]');
    const codeText =
      block?.dataset.code ?? block?.querySelector("pre code")?.textContent ?? "";
    void invoke("copy_to_clipboard", { text: codeText })
      .then(() => {
        setCopyLabel(button, "Copied");
        window.setTimeout(() => setCopyLabel(button, "Copy"), 1500);
      })
      .catch((error) => toast.error(errorMessage(error)));
  }, []);

  return (
    <Markdown
      className="agent-panel-prose"
      mode={streaming ? "streaming" : "static"}
      isAnimating={streaming}
      animated={false}
      plugins={plugins}
      components={inlineComponents}
      controls={controls}
      lineNumbers={false}
      disallowedElements={disallowedElements}
      urlTransform={transformAgentLinkUrl}
      math
      onClickCapture={handleClick}
    >
      {text}
    </Markdown>
  );
}
/** User-written markdown (a selection, say): rendered as written, with no UI blocks. */
export const MarkdownPreview = memo(function MarkdownPreview({
  text,
}: {
  text: string;
}) {
  return (
    <div className="agent-panel-markdown">
      <Prose text={text} />
    </div>
  );
});
export const AgentMarkdown = memo(function AgentMarkdown({
  text,
  streaming = false,
  stopped = false,
  caret = streaming,
}: {
  text: string;
  streaming?: boolean;
  stopped?: boolean;
  caret?: boolean;
}) {
  const content = useMemo(
    () =>
      splitReply(text, streaming || stopped).map((segment, index, segments) => {
        if (segment.type === "text")
          return (
            <Prose
              key={index}
              text={segment.text}
              streaming={(streaming || stopped) && index === segments.length - 1}
            />
          );
        if (stopped) return null;
        const spec = renderableSpec(segment.spec);
        if (spec)
          return (
            <div key={index} inert={streaming || !segment.complete}>
              <AgentSpec spec={spec} loading={!segment.complete} />
            </div>
          );
        return segment.complete ? (
          <p key={index} className="text-xs text-text-muted">
            This view couldn't be displayed.
          </p>
        ) : null;
      }),
    [text, streaming, stopped],
  );
  return (
    <div className="agent-panel-markdown">
      <div className="agent-reply-body" data-pending={streaming || stopped || undefined}
        onClickCapture={streaming || stopped ? event => {
          if (event.target instanceof Element && event.target.closest("a,button,input,select,textarea")) {
            event.preventDefault();
            event.stopPropagation();
          }
        } : undefined}>{content}</div>
      {caret && <span className="agent-panel-caret" aria-label="Writing" />}
    </div>
  );
});
