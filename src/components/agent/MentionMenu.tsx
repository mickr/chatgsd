import { memo, useEffect, useRef } from "react";
import type { ReferenceToken, SemanticMatch } from "../../services/semantic";
import { lineBadge } from "../../lib/passage";

export const mentionOptionId = (listId: string, index: number) => `${listId}-${index}`;

/** Where a match lives: a note, or the project its file is in. */
const sourceName = (match: SemanticMatch) => (match.source === "project" ? match.projectName ?? "Project" : "Note");

/**
 * The passages an `@` in the composer can reference: the latest changed files
 * before the writer types, then the best matches by meaning. Rendered inside
 * the composer container so it rises directly out of it without stealing focus.
 */
export const MentionMenu = memo(function MentionMenu({
  id,
  query,
  matches,
  active,
  searching,
  onHighlight,
  onPick,
}: {
  id: string;
  query: string;
  matches: SemanticMatch[];
  active: number;
  /** A search for the current query is still out. */
  searching: boolean;
  onHighlight: (index: number) => void;
  onPick: (index: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
  }, [active, matches]);
  const label = query.trim() ? "Semantic matches" : "Reference note or project";
  return (
    <div className="agent-skill-menu agent-mention-menu">
      <div className="agent-skill-menu-label" aria-hidden="true">{label}</div>
      <div ref={list} id={id} role="listbox" aria-label={label} aria-busy={searching || undefined} className="agent-skill-menu-list">
        {matches.length === 0 ? (
          <p className="agent-skill-menu-empty">
            {searching ? "Searching notes and projects…" : query.trim() ? `Nothing in your notes or projects matches “${query.trim()}”` : "No notes or project files yet."}
          </p>
        ) : matches.map((match, index) => (
          <div
            key={`${match.docId}#${match.startLine}`}
            id={mentionOptionId(id, index)}
            role="option"
            aria-selected={index === active}
            className="agent-skill-menu-item agent-mention-item"
            // Keeps focus, and the caret, in the composer.
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => { if (index !== active) onHighlight(index); }}
            onClick={() => onPick(index)}
          >
            <span className="agent-mention-head">
              <span className="agent-mention-title">{match.title}</span>
              <span className="agent-mention-source" data-source={match.source}>{sourceName(match)}</span>
              <span className="agent-mention-lines">{lineBadge(match.startLine, match.endLine)}</span>
            </span>
            {match.section && <span className="agent-mention-section">§ {match.section}</span>}
            {match.snippet && <span className="agent-mention-snippet">{match.snippet}</span>}
          </div>
        ))}
      </div>
    </div>
  );
});

/**
 * The draft's references as pills above the message: each opens its file, and
 * × removes the pill from the draft.
 */
export function MentionPills({ mentions, onOpen, onRemove }: {
  mentions: ReferenceToken[];
  onOpen: (docId: string) => void;
  onRemove: (mention: ReferenceToken) => void;
}) {
  if (!mentions.length) return null;
  return (
    <ul className="agent-mention-pills" aria-label="Referenced passages">
      {mentions.map((mention) => {
        const title = mention.title ?? mention.docId;
        return (
          <li key={`${mention.docId}#${mention.startLine}-${mention.endLine}`} className="agent-mention-pill">
            <button
              type="button"
              className="agent-mention-pill-open"
              title={`Open ${title}`}
              // Keeps focus, and the caret, in the composer.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onOpen(mention.docId)}
            >
              <span className="agent-mention-pill-at" aria-hidden="true">@</span>
              <span className="agent-mention-pill-title">{title}</span>
              {mention.section && <span className="agent-mention-pill-section">§ {mention.section}</span>}
              <span className="agent-mention-pill-lines">{lineBadge(mention.startLine, mention.endLine)}</span>
            </button>
            <button
              type="button"
              className="agent-mention-pill-remove"
              aria-label={`Remove reference to ${title}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onRemove(mention)}
            >
              ×
            </button>
          </li>
        );
      })}
    </ul>
  );
}
