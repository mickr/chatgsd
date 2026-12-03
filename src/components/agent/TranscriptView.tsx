import { memo, useEffect, useMemo, useRef, useState } from "react";
import { mentions, type Transcript, type Turn } from "../../lib/agent/transcript";
import { AgentMarkdown } from "./AgentMarkdown";

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The turn's words with the searched ones marked. */
function Highlighted({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return <>{text}</>;
  const pattern = new RegExp(`(${words.map(escape).join("|")})`, "gi");
  return (
    <>
      {text.split(pattern).map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part))}
    </>
  );
}

const TurnRow = memo(function TurnRow({ turn, words, quoted, current, onQuote }: {
  turn: Turn;
  words: string[];
  quoted: boolean;
  current: boolean;
  onQuote: () => void;
}) {
  return (
    <li className="transcript-turn" data-continued={turn.continued || undefined} data-current={current || undefined}>
      <span className="transcript-at">{turn.at}</span>
      <div className="min-w-0">
        {!turn.continued && <b className="transcript-speaker">{turn.speaker}</b>}
        <p><Highlighted text={turn.text} words={words} /></p>
      </div>
      <button type="button" className="transcript-quote" data-on={quoted || undefined} aria-pressed={quoted}
        aria-label={quoted ? `Remove the quote from ${turn.speaker}` : `Quote ${turn.speaker}`} onClick={onQuote}>
        {quoted ? "Quoted" : "Quote"}
      </button>
    </li>
  );
});

/**
 * A meeting the way people read one: the summary first, then who said what,
 * with the search's words marked and a way to step through where they come up.
 * Any turn can be quoted, so the agent gets the words exactly as they were said.
 */
export function TranscriptView({ transcript, query, isQuoted, onQuote }: {
  transcript: Transcript;
  query: string;
  isQuoted: (turn: Turn) => boolean;
  onQuote: (turn: Turn) => void;
}) {
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const hits = useMemo(() => mentions(transcript.turns, query), [transcript, query]);
  const [hit, setHit] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => setHit(0), [hits]);
  const current = hits.length ? hits[Math.min(hit, hits.length - 1)] : null;
  useEffect(() => {
    if (current === null) return;
    list.current?.children[current]?.scrollIntoView({ block: "center" });
  }, [current]);
  const step = (by: number) => setHit((at) => (at + by + hits.length) % hits.length);
  const last = transcript.turns[transcript.turns.length - 1];

  return (
    <div className="transcript">
      {transcript.people.length > 0 && <p className="context-preview-meta">{transcript.people.join(", ")}</p>}
      {transcript.summary && (
        <details className="transcript-summary" open={!hits.length}>
          <summary>Summary</summary>
          <AgentMarkdown text={transcript.summary} />
        </details>
      )}
      <div className="transcript-bar">
        {words.length ? (
          hits.length ? (
            <>
              <span>{hits.length === 1 ? "Said once" : `Said ${hits.length} times`}</span>
              <span className="transcript-steps">
                <button type="button" aria-label="Previous mention" onClick={() => step(-1)}>‹</button>
                <span>{Math.min(hit, hits.length - 1) + 1}/{hits.length}</span>
                <button type="button" aria-label="Next mention" onClick={() => step(1)}>›</button>
              </span>
            </>
          ) : (
            <span>Not said in this meeting</span>
          )
        ) : (
          <span>{transcript.turns.length} turns{last?.at ? ` · ${last.at}` : ""}</span>
        )}
      </div>
      <ol ref={list} className="transcript-turns" aria-label="Transcript">
        {transcript.turns.map((turn, index) => (
          <TurnRow key={index} turn={turn} words={words} quoted={isQuoted(turn)} current={index === current} onQuote={() => onQuote(turn)} />
        ))}
      </ol>
    </div>
  );
}
