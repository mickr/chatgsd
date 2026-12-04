import { memo, useEffect, useMemo, useRef, useState } from "react";
import { mentions, type Transcript, type Turn } from "../../lib/agent/transcript";
import { KIND_LABELS, MOMENT_LABELS, type MeetingTake, type Moment, type MomentAction, type MomentTag } from "../../lib/agent/moments";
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

/** The decision model's read of the meeting, while it comes and once it has. */
export type TakeState = { state: "loading" } | { state: "done"; take: MeetingTake } | { state: "error"; message: string };

const Tags = ({ tags }: { tags: MomentTag[] }) => (
  <span className="moment-tags">
    {tags.map((tag) => <span key={tag} data-tag={tag}>{MOMENT_LABELS[tag]}</span>)}
  </span>
);

const TurnRow = memo(function TurnRow({ turn, words, quoted, current, moment, onQuote }: {
  turn: Turn;
  words: string[];
  quoted: boolean;
  current: boolean;
  /** The moment this turn opens or belongs to, if any. */
  moment: { tags: MomentTag[]; first: boolean } | null;
  onQuote: () => void;
}) {
  return (
    <li className="transcript-turn" data-continued={turn.continued || undefined} data-current={current || undefined}
      data-moment={moment ? moment.tags[0] : undefined}>
      <span className="transcript-at">{turn.at}</span>
      <div className="min-w-0">
        {moment?.first && <Tags tags={moment.tags} />}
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

const SNIPPET_CHARS = 150;
// Shorter than this, a turn is an "Okay." or "Right, yes.", not what a moment is about.
const BACKCHANNEL_CHARS = 20;

/** What the meeting is and the moments in it that matter, each one a click from its place and from work on it. */
function Moments({ take, turns, disabled, onJump, onMoment }: {
  take: TakeState;
  turns: Turn[];
  disabled: boolean;
  onJump: (turn: number) => void;
  onMoment: (moment: Moment, action: MomentAction) => void;
}) {
  if (take.state === "loading") return <p className="moments-note">Finding what matters in it…</p>;
  if (take.state === "error") return <p className="moments-note">Couldn't find what matters in it: {take.message}</p>;
  const { kind, worthReading, leftOpen, bearsOnNote, moments } = take.take;
  return (
    <section className="moments" aria-label="What matters">
      <p className="moments-flags">
        {kind && <span>{KIND_LABELS[kind]}</span>}
        {worthReading && <span data-tone="good">Worth reading</span>}
        {leftOpen && <span data-tone="warn">Left open</span>}
        {bearsOnNote && <span data-tone="accent">Bears on your note</span>}
      </p>
      {moments.length ? (
        <ol className="moments-list">
          {moments.map((moment) => {
            // What was said in it, past the "Okay."s.
            const said = turns.slice(moment.from, moment.to);
            const snippet = (said.filter((turn) => turn.text.length >= BACKCHANNEL_CHARS).length ? said.filter((turn) => turn.text.length >= BACKCHANNEL_CHARS) : said)
              .map((turn) => `${turn.speaker}: ${turn.text}`).join(" · ");
            return (
              <li key={moment.from} className="moment">
                <button type="button" className="moment-jump" onClick={() => onJump(moment.from)}>
                  <span className="transcript-at">{moment.at}</span>
                  <span className="min-w-0">
                    <Tags tags={moment.tags} />
                    <span className="moment-text">{snippet.length > SNIPPET_CHARS ? `${snippet.slice(0, SNIPPET_CHARS - 1)}…` : snippet}</span>
                  </span>
                </button>
                <span className="moment-actions">
                  <button type="button" disabled={disabled} onClick={() => onMoment(moment, "ticket")}>Create ticket</button>
                  <button type="button" disabled={disabled} onClick={() => onMoment(moment, "note")}>Add to note</button>
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="moments-note">No decision, commitment, risk or open question stands out.</p>
      )}
    </section>
  );
}

/**
 * A meeting the way people read one: what matters in it first, then the
 * summary, then who said what, with the search's words marked and a way to
 * step through where they come up. Any turn can be quoted, so the agent gets
 * the words exactly as they were said.
 */
export function TranscriptView({ transcript, query, take, disabled = false, isQuoted, onQuote, onMoment }: {
  transcript: Transcript;
  query: string;
  /** Null when the meeting isn't being read for what matters. */
  take?: TakeState | null;
  /** Work can't be sent right now. */
  disabled?: boolean;
  isQuoted: (turn: Turn) => boolean;
  onQuote: (turn: Turn) => void;
  onMoment?: (moment: Moment, action: MomentAction) => void;
}) {
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const hits = useMemo(() => mentions(transcript.turns, query), [transcript, query]);
  const [hit, setHit] = useState(0);
  const [jumped, setJumped] = useState<number | null>(null);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    setHit(0);
    setJumped(null);
  }, [hits]);
  const moments = take?.state === "done" ? take.take.moments : [];
  const inMoment = useMemo(() => {
    const marks = new Map<number, { tags: MomentTag[]; first: boolean }>();
    for (const moment of moments)
      for (let at = moment.from; at < moment.to; at++) marks.set(at, { tags: moment.tags, first: at === moment.from });
    return marks;
  }, [moments]);
  const current = jumped ?? (hits.length ? hits[Math.min(hit, hits.length - 1)] : null);
  useEffect(() => {
    if (current === null) return;
    list.current?.children[current]?.scrollIntoView({ block: "center" });
  }, [current]);
  const step = (by: number) => {
    setJumped(null);
    setHit((at) => (at + by + hits.length) % hits.length);
  };
  const last = transcript.turns[transcript.turns.length - 1];

  return (
    <div className="transcript">
      {transcript.people.length > 0 && <p className="context-preview-meta">{transcript.people.join(", ")}</p>}
      {take && <Moments take={take} turns={transcript.turns} disabled={disabled} onJump={setJumped} onMoment={(moment, action) => onMoment?.(moment, action)} />}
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
        {moments.length > 0 && (
          <span className="transcript-timeline" aria-label="Where the moments are">
            {moments.map((moment) => (
              <button key={moment.from} type="button" data-tag={moment.tags[0]} style={{ left: `${(moment.from / transcript.turns.length) * 100}%` }}
                aria-label={`${moment.tags.map((tag) => MOMENT_LABELS[tag]).join(", ")}${moment.at ? ` at ${moment.at}` : ""}`}
                title={`${moment.tags.map((tag) => MOMENT_LABELS[tag]).join(", ")}${moment.at ? ` · ${moment.at}` : ""}`}
                onClick={() => setJumped(moment.from)} />
            ))}
          </span>
        )}
      </div>
      <ol ref={list} className="transcript-turns" aria-label="Transcript">
        {transcript.turns.map((turn, index) => (
          <TurnRow key={index} turn={turn} words={words} quoted={isQuoted(turn)} current={index === current}
            moment={inMoment.get(index) ?? null} onQuote={() => onQuote(turn)} />
        ))}
      </ol>
    </div>
  );
}
