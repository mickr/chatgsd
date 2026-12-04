import { useEffect, useMemo, useState } from "react";
import {
  mentionQuery,
  pickMention,
  sameReference,
} from "../../lib/agent/mentionToken";
import { semanticSearch, type ReferenceToken, type SemanticMatch } from "../../services/semantic";

/** How long typing after `@` pauses before the search runs. */
const SEARCH_DELAY_MS = 80;
const RESULTS = 8;
const NO_MENTIONS: ReferenceToken[] = [];

/**
 * The composer's `@` references for the draft of note `noteId`: the menu the
 * writer is typing into, and the reference pills attached to that note's draft.
 * Picked pills outlive a note switch, as drafts do, and leave no `@[...]` text
 * inside the textarea.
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
  const [pickedByNote, setPickedByNote] = useState<Record<string, ReferenceToken[]>>({});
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
  const mentions = useMemo(() => (noteId ? pickedByNote[noteId] ?? NO_MENTIONS : NO_MENTIONS), [noteId, pickedByNote]);
  return {
    trigger,
    matches,
    searching: search !== null && results?.query !== search,
    highlighted,
    /** The reference pills attached to the current draft, in pick order. */
    mentions,
    highlight: setIndex,
    move: (step: 1 | -1) => setIndex((highlighted + step + matches.length) % matches.length),
    pick: (at: number) => {
      const match = matches[at];
      if (!noteId || !trigger || !match) return;
      const next = pickMention(draft, trigger, match, mentions);
      setDraft(next.text);
      setPickedByNote((previous) => ({ ...previous, [noteId]: next.mentions }));
      setIndex(0);
      setDismissedAt(null);
      placeCaret(next.caret);
    },
    remove: (target: ReferenceToken) => {
      if (!noteId) return;
      setPickedByNote((previous) => ({
        ...previous,
        [noteId]: (previous[noteId] ?? NO_MENTIONS).filter((item) => !sameReference(item, target)),
      }));
      placeCaret(caret);
    },
    clear: (id: string) => {
      setPickedByNote((previous) => (previous[id]?.length ? { ...previous, [id]: NO_MENTIONS } : previous));
    },
    restore: (id: string, saved: ReferenceToken[]) => {
      if (!saved.length) return;
      setPickedByNote((previous) => (previous[id]?.length ? previous : { ...previous, [id]: saved }));
    },
    /** Closes the menu for the `@` being typed; another `@` opens it again. */
    dismiss: () => setDismissedAt(trigger?.start ?? null),
    /** After the writer typed: highlight the first row, and forget a dismissal once the draft is empty. */
    typed: (text: string) => {
      setIndex(0);
      if (!text) setDismissedAt(null);
    },
  };
}
