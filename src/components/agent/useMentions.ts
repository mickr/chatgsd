import { useEffect, useMemo, useState } from "react";
import {
  activeMentions,
  atomicMentionEdit,
  insertMention,
  mentionQuery,
  removeMentionFromText,
  type MentionRegistry,
} from "../../lib/agent/mentionToken";
import { semanticSearch, type SemanticMatch } from "../../services/semantic";

/** How long typing after `@` pauses before the search runs. */
const SEARCH_DELAY_MS = 80;
const RESULTS = 8;

/**
 * The composer's `@` references for the draft of note `noteId`: the menu the
 * writer is typing into, and the tokens the draft holds with what each names.
 * Registries outlive a note switch, as drafts do.
 */
export function useMentions({ draft, caret, noteId, enabled, setDraft, placeCaret }: {
  draft: string;
  caret: number;
  noteId: string | null;
  /** Whether a menu may open now. */
  enabled: boolean;
  setDraft: (text: string) => void;
  placeCaret: (position: number) => void;
}) {
  const [index, setIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [results, setResults] = useState<{ query: string; matches: SemanticMatch[] } | null>(null);
  const [registries, setRegistries] = useState<Record<string, MentionRegistry>>({});
  const trigger = enabled ? mentionQuery(draft, caret, dismissedAt) : null;
  const search = trigger ? trigger.query.trim() : null;
  useEffect(() => {
    if (search === null) {
      setResults(null);
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      semanticSearch(search, { limit: RESULTS })
        .catch(() => [])
        .then((matches) => { if (current) setResults({ query: search, matches }); });
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [search]);
  // The last results stay up while the next search runs, so the list doesn't flicker.
  const matches = trigger ? (results?.matches ?? []) : [];
  const highlighted = Math.min(index, Math.max(0, matches.length - 1));
  const registry = useMemo(() => (noteId ? registries[noteId] ?? {} : {}), [noteId, registries]);
  const mentions = useMemo(() => activeMentions(draft, registry), [draft, registry]);
  return {
    trigger,
    matches,
    searching: search !== null && results?.query !== search,
    highlighted,
    registry,
    /** The references in the draft, in order. */
    mentions,
    highlight: setIndex,
    move: (step: 1 | -1) => setIndex((highlighted + step + matches.length) % matches.length),
    pick: (at: number) => {
      const match = matches[at];
      if (!noteId || !trigger || !match) return;
      const next = insertMention(draft, trigger, match, registry);
      setDraft(next.text);
      setRegistries((previous) => ({ ...previous, [noteId]: next.registry }));
      setIndex(0);
      placeCaret(next.caret);
    },
    remove: (token: string) => {
      const next = removeMentionFromText(draft, token);
      setDraft(next);
      placeCaret(Math.min(caret, next.length));
    },
    /** Closes the menu for the `@` being typed; another `@` opens it again. */
    dismiss: () => setDismissedAt(trigger?.start ?? null),
    /** After the writer typed: highlight the first row, and forget a dismissal once the draft is empty. */
    typed: (text: string) => {
      setIndex(0);
      if (!text) setDismissedAt(null);
    },
    /** Backspace or Delete on a token takes the whole token. Returns whether it did. */
    edit: (selectionStart: number, selectionEnd: number, key: "Backspace" | "Delete") => {
      const edited = atomicMentionEdit(draft, selectionStart, selectionEnd, key);
      if (!edited) return false;
      setDraft(edited.text);
      placeCaret(edited.caret);
      return true;
    },
  };
}
