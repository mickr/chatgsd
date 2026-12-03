import { useMemo } from "react";
import { useEditorState } from "@tiptap/react";
import { codeToTokens, isSupportedLanguage } from "@pierre/highlights";
import pierreDark from "@pierre/highlights/themes/pierre-dark";
import pierreLight from "@pierre/highlights/themes/pierre-light";
import { useAgent } from "../../../context/AgentContext";
import { useAgentDocument } from "../../../context/AgentDocumentContext";
import type { TranscriptItem } from "../../../context/AgentContext";
import {
  noteFindingsProps,
  quoteInNote,
  type NoteFindings as Findings,
} from "../../../lib/agent/ui/noteView";
import { peekLines, readHolding } from "../../../lib/agent/citations";
import { toolLabel } from "../AgentMessage";
import "./NoteView.css";

type Finding = Findings["findings"][number];

/** The file and its folder; the full path stays on hover. */
function shortPath(path: string) {
  return path.split("/").filter(Boolean).slice(-2).join("/");
}

/** Per-line tokens colored for both themes, or plain lines for a language the highlighter lacks. */
function highlight(lines: string[], path: string) {
  const lang = path.split(".").pop()?.toLowerCase() ?? "";
  if (!isSupportedLanguage(lang))
    return lines.map((content) => [{ content, htmlStyle: undefined }]);
  return codeToTokens(lines.join("\n"), {
    lang,
    themes: { light: pierreLight, dark: pierreDark },
    defaultColor: false,
  }).tokens;
}

/** An editor-style peek at the cited lines, taken from the read that backs them. */
function Peek({
  source,
  items,
}: {
  source: NonNullable<Finding["source"]>;
  items: TranscriptItem[];
}) {
  const read = readHolding(items, source.excerpt);
  const lines = useMemo(
    () => peekLines(read?.output ?? null, source.excerpt, source.line),
    [read?.output, source.excerpt, source.line],
  );
  const tokens = useMemo(
    () =>
      highlight(
        lines.map((line) => line.text),
        source.path,
      ),
    [lines, source.path],
  );
  const where = source.line ? `:${source.line}` : "";
  return (
    <div className="note-peek">
      <div className="note-peek-head">
        <b title={`${source.path}${where}`}>{shortPath(source.path)}</b>
        {read ? (
          <span title={`Found in: ${toolLabel(read)}`}>read in this chat</span>
        ) : (
          <span className="unread">not in anything this chat read</span>
        )}
      </div>
      <div className="note-peek-lines">
        {lines.map((line, index) => (
          <div
            className={`note-peek-line${line.cited ? " cited" : ""}`}
            key={index}
          >
            <span>{line.number ?? ""}</span>
            <code>
              {(tokens[index] ?? []).map((token, t) => (
                <span key={t} style={token.htmlStyle}>
                  {token.content}
                </span>
              ))}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * The agent's account of what a note settles. Every claim shows its basis, and the
 * app checks each one: a quote against the live note, a source excerpt against
 * what this conversation's tools actually returned.
 */
export function NoteFindingsView({
  findings,
  items,
  located,
  onShow,
}: {
  findings: Finding[];
  items: TranscriptItem[];
  located: (quote: string) => boolean;
  onShow: (quote: string) => void;
}) {
  return (
    <section className="note-findings">
      {findings.map((finding, index) => (
        <div className="note-finding" key={index}>
          <p>{finding.claim}</p>
          {finding.quote &&
            (located(finding.quote) ? (
              <div
                className="note-finding-quote"
                role="button"
                tabIndex={0}
                title="Show in note"
                onClick={() => onShow(finding.quote!)}
                onKeyDown={(event) =>
                  event.key === "Enter" && onShow(finding.quote!)
                }
              >
                {finding.quote}
              </div>
            ) : (
              <>
                <div className="note-finding-quote missing">
                  {finding.quote}
                </div>
                <div className="note-finding-warning">
                  No longer in the note
                </div>
              </>
            ))}
          {finding.source && <Peek source={finding.source} items={items} />}
          {!finding.quote && !finding.source && (
            <div className="note-finding-open text-amber-600 dark:text-amber-400">
              Not settled by the note
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

export function ChatNoteFindings({ props }: { props: unknown }) {
  const { editor, conversation } = useAgent();
  const { currentNote } = useAgentDocument();
  const parsed = noteFindingsProps.safeParse(props);
  const doc = useEditorState({
    editor,
    selector: ({ editor: ed }) => ed?.state.doc ?? null,
  });
  const current =
    !!doc && editor?.storage.scratchDocument.noteId === currentNote?.id;
  if (!parsed.success) return null;
  const located = (quote: string) =>
    current && quoteInNote(doc!, quote) !== null;
  // Scrolls to the passage without touching the selection, document, or undo history.
  const show = (quote: string) => {
    const pos = doc && quoteInNote(doc, quote);
    const node =
      pos === null || pos === undefined ? null : editor?.view.nodeDOM(pos);
    if (node instanceof HTMLElement)
      node.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  return (
    <NoteFindingsView
      findings={parsed.data.findings}
      items={conversation.items}
      located={located}
      onShow={show}
    />
  );
}
