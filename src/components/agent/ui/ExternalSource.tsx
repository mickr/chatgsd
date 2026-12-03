import { useState } from "react";
import { useAgent } from "../../../context/AgentContext";
import { useAgentDocument } from "../../../context/AgentDocumentContext";
import type { TranscriptItem } from "../../../context/AgentContext";
import { attachedRange } from "../../editor/AgentChanges";
import { insertIntoNote, momentMarkdown, momentsMarkdown, sourceLink } from "../../../lib/agent/bringBack";
import { outsideReadHolding } from "../../../lib/agent/citations";
import { openExternalUrl } from "../../../services/agent";
import { externalSourceProps, type ExternalSource, type Moment } from "../../../lib/agent/ui/externalSource";
import { toolLabel } from "../AgentMessage";
import "./ExternalSource.css";

const KIND_LABELS: Record<Moment["kind"], string> = {
  decision: "Decision",
  action: "Action",
  question: "Question",
  risk: "Risk",
  change: "Change",
  quote: "Quote",
};

function AddButton({ label, onAdd }: { label: string; onAdd: (() => void) | null }) {
  const [added, setAdded] = useState(false);
  return (
    <button
      type="button"
      className="external-source-add"
      disabled={!onAdd}
      data-added={added || undefined}
      onClick={() => {
        onAdd?.();
        setAdded(true);
      }}
    >
      {added ? "Added" : label}
    </button>
  );
}

/**
 * Something the agent read or produced outside the note, the moments in it that
 * matter, and one click to bring any of it into the note. The app vouches for
 * the source and each quote only when a call in this conversation returned them.
 */
export function ExternalSourceView({
  source,
  items,
  onAdd,
}: {
  source: ExternalSource;
  items: TranscriptItem[];
  /** Puts Markdown into the note; null when no note is open to receive it. */
  onAdd: ((markdown: string) => void) | null;
}) {
  const named = [source.title, source.key, source.url].filter((v): v is string => !!v);
  const read = outsideReadHolding(items, named);
  const quoted = (moment: Moment) => !!moment.quote && !!outsideReadHolding(items, [moment.quote]);
  const add = (markdown: string) => (onAdd && markdown ? () => onAdd(markdown) : null);
  const decisions = source.moments.filter((m) => m.kind === "decision").length;
  const actions = source.moments.filter((m) => m.kind === "action").length;
  const meta = [source.key && source.kind !== "conversation" ? source.key : null, source.status, source.when]
    .filter(Boolean)
    .join(" · ");
  return (
    <section className="external-source" data-kind={source.kind}>
      <header>
        {source.url && read ? (
          <button type="button" className="external-source-title" onClick={() => void openExternalUrl(source.url!)}>
            {source.title}
          </button>
        ) : (
          <span className="external-source-title">{source.title}</span>
        )}
        {meta && <span className="external-source-meta">{meta}</span>}
      </header>
      {(source.people?.length || !read) && (
        <div className="external-source-sub">
          {source.people?.length ? <span>{source.people.join(", ")}</span> : null}
          {read ? null : <span className="external-source-unread">not in anything this chat read</span>}
        </div>
      )}
      {source.moments.length > 0 && (
        <ol className="external-source-moments">
          {source.moments.map((moment, index) => {
            const vouched = quoted(moment);
            return (
              <li key={index} data-kind={moment.kind}>
                <span className="external-source-kind">{KIND_LABELS[moment.kind]}</span>
                <div className="external-source-body">
                  <p>
                    {moment.text}
                    {moment.owner && <span className="external-source-owner"> · {moment.owner}</span>}
                  </p>
                  {moment.quote && (
                    <blockquote data-unverified={!vouched || undefined}>
                      {moment.quote}
                      {(moment.speaker || moment.at) && (
                        <cite>{[moment.speaker, moment.at].filter(Boolean).join(" · ")}</cite>
                      )}
                      {!vouched && <cite className="external-source-unread">not in anything this chat read</cite>}
                    </blockquote>
                  )}
                </div>
                <AddButton
                  label="Add"
                  onAdd={moment.kind === "quote" && !vouched ? null : add(momentMarkdown(source, moment, vouched))}
                />
              </li>
            );
          })}
        </ol>
      )}
      <footer>
        <span className="external-source-from" title={read ? `Found in: ${toolLabel(read)}` : undefined}>
          {read ? `From ${toolLabel(read)}` : "Unchecked source"}
        </span>
        <span className="external-source-actions">
          {decisions > 0 && <AddButton label={`Add decisions (${decisions})`} onAdd={add(momentsMarkdown(source, ["decision"]))} />}
          {actions > 0 && <AddButton label={`Add actions (${actions})`} onAdd={add(momentsMarkdown(source, ["action"]))} />}
          <AddButton label="Link in note" onAdd={read ? add(sourceLink(source)) : null} />
        </span>
      </footer>
    </section>
  );
}

export function ChatExternalSource({ props }: { props: unknown }) {
  const { editor, conversation } = useAgent();
  const { currentNote } = useAgentDocument();
  const parsed = externalSourceProps.safeParse(props);
  if (!parsed.success) return null;
  const ready = !!editor && editor.storage.scratchDocument.noteId === currentNote?.id;
  const onAdd = ready
    ? (markdown: string) => {
        const pos = insertIntoNote(editor, markdown, attachedRange(editor));
        const node = editor.view.nodeDOM(pos);
        if (node instanceof HTMLElement) node.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    : null;
  return <ExternalSourceView source={parsed.data} items={conversation.items} onAdd={onAdd} />;
}
