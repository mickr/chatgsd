import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMcp } from "../../context/McpContext";
import type { WorkspaceProfile } from "../../lib/agent/workspaceProfile";
import { errorMessage, openExternalUrl, readMeeting } from "../../services/agent";
import * as mcp from "../../services/mcp";
import * as projects from "../../services/projects";
import { readNote, searchNotes } from "../../services/notes";
import {
  KIND_LABELS,
  actionsFor,
  attach,
  browseScopes,
  detailCall,
  itemSource,
  projectItems,
  itemNoun,
  quoteItem,
  meetingRead,
  meetingsIn,
  noteItems,
  readRecords,
  scopeArguments,
  type AttachedContext,
  type ContextRead,
  type ContextItem,
  type ContextKind,
  type ContextScope,
} from "../../lib/agent/context";
import { readTranscript, type Transcript, type Turn } from "../../lib/agent/transcript";
import { MOMENT_PROMPTS, meetingContext, stretchesOf, takeOf, type MeetingTake, type Moment, type MomentAction } from "../../lib/agent/moments";
import { SearchIcon, XIcon } from "../icons";
import { TranscriptView, type TakeState } from "./TranscriptView";
import { AgentMarkdown } from "./AgentMarkdown";
import "./ContextCenter.css";

const SEARCH_DELAY_MS = 250;
// A document previews its opening; the agent reads it whole.
const MAX_DOC_CHARS = 20_000;
const KIND_ORDER: ContextKind[] = ["conversation", "pull_request", "ticket", "document", "record"];
const PROJECTS = "projects";
const PROJECT_MEETINGS = "project-meetings";
const NOTES = "notes";

type Listing =
  | { state: "loading" }
  | { state: "done"; items: ContextItem[] }
  | { state: "text"; text: string }
  | { state: "error"; message: string };
type Detail = { state: "loading" } | { state: "done"; text: string } | { state: "error"; message: string };

type Read = (serverId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
interface Reads {
  /** A tool on a connected service. */
  tool: Read;
  /** An item's whole text: the service's full answer, a project file, or a note. Null when nothing more can be read. */
  whole: (item: ContextItem) => Promise<string> | null;
  /** What the decision model makes of a meeting, asked once per meeting. */
  take: (item: ContextItem, transcript: Transcript) => Promise<MeetingTake>;
}
/** The note the agent is working in. */
type OpenNote = { id: string; title: string; content: string };
/**
 * Reads for one opening of the center: going back to something already read
 * shows it again without asking twice, and opening the center afresh asks
 * again, so it shows what the agent just created or changed.
 */
function useReads(note: OpenNote | null): Reads {
  const [reads] = useState<Reads>(() => {
    const kept = new Map<string, Promise<unknown>>();
    const once = <T,>(key: string, load: () => Promise<T>): Promise<T> => {
      let value = kept.get(key) as Promise<T> | undefined;
      if (!value) {
        value = load();
        kept.set(key, value);
        value.catch(() => kept.delete(key));
      }
      return value;
    };
    const tool: Read = (serverId, name, args) =>
      once(`${serverId}\u0000${name}\u0000${JSON.stringify(args)}`, () => mcp.readTool(serverId, name, args));
    const whole = (item: ContextItem) => {
      const { origin } = item;
      if (origin.type === "project") return once(item.id, () => projects.readFile(`project:${origin.address}`));
      if (origin.type === "note") return once(item.id, () => readNote(origin.noteId).then((note) => note.content));
      const call = detailCall(item);
      return call ? tool(call.serverId, call.tool, call.args) : null;
    };
    const take = (item: ContextItem, transcript: Transcript) => once(`take\u0000${item.id}`, async () => {
      const stretches = stretchesOf(transcript.turns);
      return takeOf(await readMeeting(meetingContext(item.title, transcript, stretches, note)), stretches);
    });
    return { tool, whole, take };
  });
  return reads;
}

function useDebounced<T>(value: T, delay: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/** Each scope's listing for `query`, kept current as the writer types. */
function useListings(scopes: ContextScope[], query: string, readTool: Read, noteId: string | null, includeProjects: boolean) {
  const [listings, setListings] = useState<Record<string, Listing>>({});
  useEffect(() => {
    let live = true;
    const settle = (id: string, listing: Listing) => live && setListings((all) => ({ ...all, [id]: listing }));
    const next: Record<string, Listing> = {};
    for (const scope of scopes) {
      const args = scopeArguments(scope, query);
      if (!args) continue;
      next[scope.id] = { state: "loading" };
      readTool(scope.serverId, scope.tool, args).then(
        (output) => {
          const items = readRecords(output, scope);
          settle(scope.id, items ? { state: "done", items } : { state: "text", text: output });
        },
        (reason) => settle(scope.id, { state: "error", message: errorMessage(reason) }),
      );
    }
    // The sidebar already lists notes, so they come up only for a search; projects show what changed lately.
    if (query.trim()) {
      next[NOTES] = { state: "loading" };
      searchNotes(query).then(
        (results) => settle(NOTES, { state: "done", items: noteItems(results, noteId) }),
        (reason) => settle(NOTES, { state: "error", message: errorMessage(reason) }),
      );
    }
    if (includeProjects) {
      next[PROJECTS] = { state: "loading" };
      projects.search(query).then(
        (hits) => settle(PROJECTS, { state: "done", items: projectItems(hits) }),
        (reason) => settle(PROJECTS, { state: "error", message: errorMessage(reason) }),
      );
    }
    setListings(next);
    return () => {
      live = false;
    };
  }, [scopes, query, readTool, noteId, includeProjects]);
  return listings;
}

/** A field name as a heading: `action_items` reads "Action items". */
const heading = (name: string) => {
  const words = name.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const LONG_TEXT = 80;
const MAX_FIELDS = 14;
const MAX_LIST = 8;
const MAX_PLAIN = 4000;
const entryText = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const name of ["title", "text", "name", "summary", "description", "content"])
      if (typeof record[name] === "string" && record[name]) return record[name] as string;
  }
  return null;
};

/** A service's full answer about one item, laid out by its own fields: prose as paragraphs, lists as lists. */
function DetailBody({ text }: { text: string }) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return <p className="context-preview-plain">{text.slice(0, MAX_PLAIN)}</p>;
  }
  const record = (Array.isArray(parsed) ? { items: parsed } : parsed) as Record<string, unknown>;
  if (!record || typeof record !== "object") return <p className="context-preview-plain">{text.slice(0, MAX_PLAIN)}</p>;
  // A wrapper with one object inside reads as that object.
  const inner = Object.values(record).filter((value) => value && typeof value === "object" && !Array.isArray(value));
  const fields = Object.keys(record).length === 1 && inner.length === 1 ? (inner[0] as Record<string, unknown>) : record;
  const facts: Array<[string, string]> = [];
  const blocks: ReactNode[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (blocks.length + facts.length >= MAX_FIELDS || /(^|_)(id|ids|uuid|url|version)$/i.test(name)) continue;
    if (Array.isArray(value)) {
      const entries = value.map(entryText).filter((entry): entry is string => !!entry);
      if (entries.length)
        blocks.push(
          <section key={name}>
            <h4>{heading(name)}</h4>
            <ul>{entries.slice(0, MAX_LIST).map((entry, index) => <li key={index}>{entry}</li>)}</ul>
            {entries.length > MAX_LIST && <p className="context-preview-more">and {entries.length - MAX_LIST} more</p>}
          </section>,
        );
      continue;
    }
    const entry = entryText(value);
    if (!entry) continue;
    if (entry.length > LONG_TEXT)
      blocks.push(
        <section key={name}>
          <h4>{heading(name)}</h4>
          <p>{entry.slice(0, MAX_PLAIN)}</p>
        </section>,
      );
    else facts.push([heading(name), entry]);
  }
  return (
    <>
      {facts.length > 0 && (
        <dl className="context-preview-facts">
          {facts.map(([name, value]) => (
            <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      )}
      {blocks}
    </>
  );
}

/** The decision model's take on the meeting being previewed, read once it is. */
function useTake(item: ContextItem, transcript: Transcript | null, read: Reads["take"]): TakeState | null {
  const [take, setTake] = useState<{ id: string; state: TakeState } | null>(null);
  useEffect(() => {
    if (!transcript?.turns.length) return;
    let live = true;
    const settle = (state: TakeState) => live && setTake({ id: item.id, state });
    settle({ state: "loading" });
    read(item, transcript).then(
      (done) => settle({ state: "done", take: done }),
      (reason) => settle({ state: "error", message: errorMessage(reason) }),
    );
    return () => {
      live = false;
    };
  }, [item, transcript, read]);
  return transcript?.turns.length && take?.id === item.id ? take.state : null;
}

function Preview({ item, detail, query, picks, disabled, readTake, onToggle, onMoment }: {
  item: ContextItem;
  detail: Detail | null;
  query: string;
  picks: ContextItem[];
  disabled: boolean;
  readTake: Reads["take"];
  onToggle: (item: ContextItem) => void;
  onMoment: (turns: Turn[], action: MomentAction) => void;
}) {
  const call = detailCall(item);
  const transcript = useMemo(() => (detail?.state === "done" ? readTranscript(detail.text) : null), [detail]);
  const take = useTake(item, transcript, readTake);
  const quotes = (turn: Turn) => quoteItem(item, turn);
  const address = item.origin.type === "project" ? item.origin.address : null;
  return (
    <div className="context-preview" aria-live="polite">
      <h3>
        {item.url ? (
          <button type="button" onClick={() => void openExternalUrl(item.url!)} title={item.url}>{item.key ? `${item.key} ` : ""}{item.title}</button>
        ) : (
          <>{item.key ? `${item.key} ` : ""}{item.title}</>
        )}
      </h3>
      <p className="context-preview-meta">
        {[item.when, item.status, transcript?.people.length ? null : item.people.join(", ")].filter(Boolean).join(" · ")}
      </p>
      {item.detail && !detail && <p>{item.detail}</p>}
      {detail?.state === "loading" && <p className="context-preview-muted">Reading…</p>}
      {detail?.state === "error" && <p className="context-preview-warn">Couldn't read it: {detail.message}</p>}
      {transcript ? (
        <TranscriptView
          transcript={transcript}
          query={query}
          take={take}
          disabled={disabled}
          isQuoted={(turn) => picks.some((pick) => pick.id === quotes(turn).id)}
          onQuote={(turn) => onToggle(quotes(turn))}
          onMoment={(moment: Moment, action) => onMoment(transcript.turns.slice(moment.from, moment.to), action)}
        />
      ) : detail?.state === "done" && item.origin.type !== "service" ? (
        <div className="context-preview-doc"><AgentMarkdown text={detail.text.slice(0, MAX_DOC_CHARS)} /></div>
      ) : (
        detail?.state === "done" && <DetailBody text={detail.text} />
      )}
      {item.origin.type === "project" && (
        <button type="button" className="context-link" onClick={() => void projects.openFile(`project:${address}`)}>
          Open file
        </button>
      )}
      <p className="context-preview-from">
        {call ? `Read from ${itemSource(item)} · ${call.tool}` : detail ? `Read from ${itemSource(item)}` : `Listed by ${itemSource(item)}`}
      </p>
    </div>
  );
}

/** One thing found. Clicking it previews it; the box, or Return, picks it. */
const Row = ({ item, focused, picked, onFocus, onToggle }: {
  item: ContextItem;
  focused: boolean;
  picked: boolean;
  onFocus: () => void;
  onToggle: () => void;
}) => (
  <li
    id={`context-${item.id}`}
    role="option"
    aria-selected={picked}
    data-focused={focused || undefined}
    className="context-row"
    onClick={onFocus}
  >
    <button
      type="button"
      tabIndex={-1}
      className="context-check"
      data-on={picked || undefined}
      aria-label={picked ? `Unpick ${item.title}` : `Pick ${item.title}`}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    />
    <span className="min-w-0">
      <span className="context-title">
        {item.key && <b>{item.key}</b>}
        {item.title}
      </span>
      {item.detail && <span className="context-sub">{item.detail}</span>}
    </span>
    <span className="context-when">
      {item.status && <span className="context-status">{item.status}</span>}
      {item.when}
    </span>
  </li>
);

/**
 * Browse what lives outside the note (meetings, pull requests, tickets, docs
 * on connected services and in linked projects), pick what matters, and send
 * the agent off to work from it. Browsing only runs tools the service says
 * change nothing; the work itself runs as an ordinary message.
 */
export function ContextCenter({ profile, onClose, onSend, blocked, onManage, note = null }: {
  profile: Pick<WorkspaceProfile, "projects" | "mcp">;
  onClose: () => void;
  /** Sends the writer's message with what they picked; false when it didn't go. */
  onSend: (message: string, attached: AttachedContext[], reads: ContextRead[]) => Promise<boolean>;
  /** Why work can't be sent right now. */
  blocked: string | null;
  onManage?: () => void;
  /** The note the agent is working in: left out of what the search finds, and what a meeting is checked against. */
  note?: OpenNote | null;
}) {
  const { servers } = useMcp();
  const scopes = useMemo(() => profile.mcp ? browseScopes(servers ?? []) : [], [servers, profile.mcp]);
  const [query, setQuery] = useState("");
  const settledQuery = useDebounced(query, SEARCH_DELAY_MS);
  const reads = useReads(note);
  const listings = useListings(scopes, settledQuery, reads.tool, note?.id ?? null, profile.projects);
  const [kind, setKind] = useState<ContextKind | "all">("all");
  const [picks, setPicks] = useState<ContextItem[]>([]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const [sending, setSending] = useState(false);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => search.current?.focus(), []);

  const groups = useMemo(() => {
    const sources = [
      ...scopes.map((scope) => ({ id: scope.id, kind: scope.kind, label: `${scope.label} · ${scope.serverName}`, scope })),
      { id: NOTES, kind: "document" as ContextKind, label: "Notes", scope: null },
      { id: PROJECT_MEETINGS, kind: "conversation" as ContextKind, label: "Meetings · Projects", scope: null },
      { id: PROJECTS, kind: "document" as ContextKind, label: "Docs · Projects", scope: null },
    ];
    // Project files come back together and are shown as meetings or docs by what each one is.
    const listingOf = (id: string, kind: ContextKind): Listing | undefined => {
      const listing = listings[id === PROJECT_MEETINGS ? PROJECTS : id];
      if (listing?.state !== "done" || (id !== PROJECTS && id !== PROJECT_MEETINGS)) return listing;
      return { state: "done", items: listing.items.filter((item) => item.kind === kind) };
    };
    return KIND_ORDER.flatMap((k) => sources.filter((source) => source.kind === k))
      .map((source) => ({ ...source, listing: listingOf(source.id, source.kind) }))
      // A search hides the places with nothing for it; browsing shows where typing would look.
      .filter((group) => group.listing
        ? !((settledQuery.trim() || !group.scope) && group.listing.state === "done" && !group.listing.items.length)
        : !settledQuery.trim() && group.scope && !group.scope.browses);
  }, [scopes, listings, settledQuery]);
  const counts = useMemo(() => {
    const totals = new Map<ContextKind, number>();
    for (const group of groups)
      if (group.listing?.state === "done") totals.set(group.kind, (totals.get(group.kind) ?? 0) + group.listing.items.length);
    return totals;
  }, [groups]);
  const shown = groups.filter((group) => kind === "all" || group.kind === kind);
  const visible = shown.flatMap((group) => (group.listing?.state === "done" ? group.listing.items : []));
  const focused = visible.find((item) => item.id === focusId) ?? visible[0] ?? null;
  const focusedId = focused?.id ?? null;

  // The focused item is read in full once the writer rests on it.
  const settledFocus = useDebounced(focused, SEARCH_DELAY_MS);
  useEffect(() => {
    const item = settledFocus;
    const read = item && !details[item.id] ? reads.whole(item) : null;
    if (!item || !read) return;
    setDetails((all) => ({ ...all, [item.id]: { state: "loading" } }));
    read.then(
      (text) => setDetails((all) => ({ ...all, [item.id]: { state: "done", text } })),
      (reason) => setDetails((all) => ({ ...all, [item.id]: { state: "error", message: errorMessage(reason) } })),
    );
  }, [settledFocus, details, reads]);

  useEffect(() => {
    if (focusedId) document.getElementById(`context-${focusedId}`)?.scrollIntoView({ block: "nearest" });
  }, [focusedId]);

  const isPicked = (item: ContextItem) => picks.some((pick) => pick.id === item.id);
  const toggle = (item: ContextItem) =>
    setPicks((all) => (all.some((pick) => pick.id === item.id) ? all.filter((pick) => pick.id !== item.id) : [...all, item]));
  const move = (step: number) => {
    if (!visible.length) return;
    const at = focused ? visible.indexOf(focused) : -1;
    setFocusId(visible[(at + step + visible.length) % visible.length].id);
  };
  // A note is a meeting once reading it shows a transcript; a service or project says so up front.
  const meetings = useMemo(() => new Set(Object.entries(details).flatMap(([id, detail]) =>
    detail.state === "done" && readTranscript(detail.text) ? [id] : [])), [details]);
  const isMeeting = (item: ContextItem) => item.kind === "conversation" || meetings.has(item.id);
  const actions = actionsFor(picks.map((item) => (isMeeting(item) ? { ...item, kind: "conversation" as const } : item)));
  const send = async (message: string, items = picks) => {
    if (!message.trim() || !items.length || blocked || sending) return;
    setSending(true);
    try {
      // Each meeting picked or quoted goes with the message as the app read it, so the agent has it whole.
      const read = await Promise.all(meetingsIn(items, isMeeting).map(async (meeting) => {
        const text = await (reads.whole(meeting) ?? Promise.resolve(null)).catch(() => null);
        return meetingRead(meeting, text, items, settledQuery);
      }));
      if (await onSend(message.trim(), items.map(attach), read.filter((done): done is ContextRead => !!done))) onClose();
    } finally {
      setSending(false);
    }
  };
  const nothingToBrowse = !scopes.length;
  const services = [...new Set(scopes.map((scope) => scope.serverName))];

  return createPortal(
    <div className="context-scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        className="context-center"
        role="dialog"
        aria-modal="true"
        aria-label="Context"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <div className="context-search">
          <SearchIcon className="w-4 h-4 shrink-0" />
          <input
            ref={search}
            value={query}
            placeholder={nothingToBrowse ? (profile.projects ? "Search your notes and projects…" : "Search your notes…") : "Search meetings, pull requests, tickets, notes, docs…"}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            autoComplete="off"
            aria-label="Search your context"
            aria-controls="context-list"
            aria-activedescendant={focusedId ? `context-${focusedId}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                move(event.key === "ArrowDown" ? 1 : -1);
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void send(instruction || actions[0]?.prompt || "");
              } else if (event.key === "Enter" && focused) {
                event.preventDefault();
                toggle(focused);
              }
            }}
          />
          <kbd>esc</kbd>
        </div>
        <div className="context-scopes" role="tablist" aria-label="Show">
          {(["all", ...KIND_ORDER] as const)
            .filter((k) => k === "all" || groups.some((group) => group.kind === k))
            .map((k) => (
              <button key={k} type="button" role="tab" aria-selected={kind === k} onClick={() => setKind(k)}>
                {k === "all" ? "All" : KIND_LABELS[k]}
                {k !== "all" && counts.get(k) ? <span>{counts.get(k)}</span> : null}
              </button>
            ))}
          <small>{services.length ? services.join(" · ") : null}</small>
        </div>
        <div className="context-body">
          <ul id="context-list" className="context-list" role="listbox" aria-multiselectable="true" aria-label="Found">
            {nothingToBrowse && !query && (
              <li className="context-empty">
                <p>{profile.projects ? "Type to search your notes and linked projects." : "Type to search your notes."}
                  {profile.mcp && " Connect a service, such as a meeting recorder, GitHub or Jira, to browse it here too."}</p>
                {profile.mcp && onManage && <button type="button" className="context-link" onClick={onManage}>Connect a service</button>}
              </li>
            )}
            {settledQuery.trim() && !shown.length && !nothingToBrowse && (
              <li className="context-empty"><p>Nothing matches “{settledQuery.trim()}”.</p></li>
            )}
            {shown.map((group) => (
              <li key={group.id} className="context-group">
                <div className="context-group-label">{group.label}</div>
                {!group.listing && group.scope && <p className="context-note">Type to search</p>}
                {group.listing?.state === "loading" && <p className="context-note">Looking…</p>}
                {group.listing?.state === "error" && <p className="context-note context-warn">Couldn't reach it: {group.listing.message}</p>}
                {group.listing?.state === "text" && <p className="context-note">{group.listing.text.slice(0, 240)}</p>}
                {group.listing?.state === "done" && !group.listing.items.length && <p className="context-note">Nothing found</p>}
                {group.listing?.state === "done" && group.listing.items.length > 0 && (
                  <ul>
                    {group.listing.items.map((item) => (
                      <Row
                        key={item.id}
                        item={item}
                        focused={item.id === focusedId}
                        picked={isPicked(item)}
                        // Keep the keys working: arrows move and Return picks from the search field.
                        onFocus={() => {
                          setFocusId(item.id);
                          search.current?.focus();
                        }}
                        onToggle={() => {
                          toggle(item);
                          search.current?.focus();
                        }}
                      />
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          {focused ? (
            <Preview item={focused} detail={details[focused.id] ?? null} query={settledQuery} picks={picks}
              disabled={!!blocked || sending} readTake={reads.take} onToggle={toggle}
              // A moment goes to the agent on its own, its turns quoted word for word.
              onMoment={(turns, action) => void send(MOMENT_PROMPTS[action], turns.map((turn) => quoteItem(focused, turn)))} />
          ) : (
            <div className="context-preview context-preview-muted">
              <p>Pick what the agent should work from. Arrows move, Return picks, ⌘Return sends.</p>
            </div>
          )}
        </div>
        <div className="context-foot">
          {picks.length > 0 && (
            <div className="context-picked">
            <span>With</span>
            <ul className="context-chips" aria-label="Picked">
              {picks.map((item) => (
                <li key={item.id} className="context-chip">
                  <span className="truncate">{item.origin.type === "quote" ? `“${item.title}”` : item.key ?? item.title}</span>
                  <i>{itemNoun(item)}</i>
                  <button type="button" aria-label={`Remove ${item.title}`} onClick={() => toggle(item)}>
                    <XIcon className="w-3 h-3" />
                  </button>
                </li>
              ))}
            </ul>
            </div>
          )}
          <form
            className="context-actions"
            onSubmit={(event) => {
              event.preventDefault();
              void send(instruction);
            }}
          >
            {actions.map((action) => (
              <button key={action.label} type="button" className="context-action" title={action.prompt}
                disabled={!!blocked || sending} onClick={() => void send(action.prompt)}>
                {action.label}
              </button>
            ))}
            <input
              className="context-instruction"
              value={instruction}
              aria-label="Tell the agent what to do"
              placeholder={picks.length ? "Or tell the agent what to do…" : "Pick something to work from"}
              disabled={!picks.length}
              onChange={(event) => setInstruction(event.target.value)}
            />
            <button type="submit" className="context-send" disabled={!picks.length || !instruction.trim() || !!blocked || sending}>
              Send
            </button>
          </form>
          {blocked && picks.length > 0 && <p className="context-blocked" role="status">{blocked}</p>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
