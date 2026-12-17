import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceProfile } from "../../../lib/agent/workspaceProfile";
import { relatedCaptures, relatedNotes, type CaptureInput } from "../../../lib/agent/ideas/sources";
import { passageSearch } from "../../../lib/agent/ideas/passages";
import type { Source } from "../../../lib/agent/ideas/types";
import { errorMessage } from "../../../services/agent";
import { BookIcon, CheckIcon, LinkIcon, PlusIcon, QuoteIcon, SearchIcon, XIcon } from "../../icons";
import { SourcePreview } from "./SourcePreview";
import { sourceUrl } from "./IdeaReportView";

const kinds: Record<Source["kind"], string> = {
  paste: "Pasted text", url: "Web page", note: "Note", pdf: "PDF", project: "Project", service: "Service",
};

export function sourceLabel(source: Source) {
  const url = sourceUrl(source);
  const host = url && new URL(url).hostname.replace(/^www\./, "");
  const kind = source.kind === "url" && host ? host : [kinds[source.kind], host].filter(Boolean).join(" · ");
  return source.truncated ? kind + " · Excerpt" : kind;
}

function CaptureForm({ web, busy, onAdd, onEnable }: {
  web: boolean; busy: boolean; onAdd: (input: CaptureInput) => Promise<boolean>; onEnable?: () => void;
}) {
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const value = text.trim();
  const link = /^https?:\/\/\S+$/i.test(value);
  async function add() {
    if (busy || !value || (link && !web)) return;
    const input: CaptureInput = link ? { kind: "url", url: value, webAccess: web }
      : url.trim() ? { kind: "clip", text: value, title: title.trim(), url: url.trim() }
      : { kind: "paste", text: value, title: title.trim() || value.split("\n")[0].slice(0, 80) };
    if (await onAdd(input)) { setText(""); setUrl(""); setTitle(""); }
  }
  return <div className="research-capture" onKeyDown={e => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.stopPropagation(); e.preventDefault(); void add();
    }
  }}>
    <textarea rows={3} aria-label="Link or source text" placeholder="Paste a link, post or passage…" value={text}
      disabled={busy} onChange={e => setText(e.target.value)} />
    {!link && value && <>
      <input aria-label="Author or source title" placeholder="Author or source title (optional)" value={title}
        disabled={busy} maxLength={200} onChange={e => setTitle(e.target.value)} />
      <input aria-label="Original source link" placeholder="Original link (optional)" type="url" value={url}
        disabled={busy} maxLength={4096} onChange={e => setUrl(e.target.value)} />
      {url.trim() && <p className="research-hint">Keeps the link with your excerpt without opening it.</p>}
    </>}
    {link && !web && <p className="research-hint">
      {onEnable && <button type="button" className="agent-panel-link" disabled={busy} onClick={onEnable}>Enable web for folder</button>}
      {onEnable ? " to open a URL, or paste the passage instead." : "Web access is off. Paste a passage instead."}
    </p>}
    {link && web && <p className="research-hint">Opens this public page and saves its text in your library.</p>}
    <div className="research-inline">
      <button type="button" className="research-action" disabled={busy} onClick={() => void onAdd({ kind: "pdf" })}>
        Choose PDF
      </button>
      <button type="button" className="research-action" disabled={!value || busy || (link && !web)}
        onClick={() => void add()}>{link ? "Open & attach" : "Save & attach"}</button>
    </div>
  </div>;
}

interface Props {
  initialTab?: "attach";
  web: boolean;
  busy: boolean;
  shelf: Source[];
  picked: Source[];
  noteId: string;
  profile: WorkspaceProfile;
  question: string;
  onPick: (source: Source, include: boolean) => void;
  onAdd: (input: CaptureInput) => Promise<boolean>;
  onEnable?: () => void;
  onForget?: (source: Source) => void;
}

export function ResearchSources({ web, busy, shelf, picked, question, noteId, profile, onPick, onAdd, onEnable, initialTab, onForget }: Props) {
  const [tab, setTab] = useState<"attach" | "library" | "notes" | undefined>(initialTab);
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<Source[]>([]);
  const [message, setMessage] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const query = search.trim();
  const matches = useMemo(() => {
    const q = query.toLowerCase();
    if (!q) {
      if (tab !== "library" || !question.trim()) return shelf;
      // Relevance changes display order only. Nothing is attached implicitly.
      const first = new Set(relatedCaptures(question, shelf).map(match => match.source));
      return [...first, ...shelf.filter(source => !first.has(source))];
    }
    return shelf.filter(s => s.title.toLowerCase().includes(q) ||
      s.origin?.toLowerCase().includes(q) || s.text.toLowerCase().includes(q));
  }, [shelf, query, tab, question]);
  const preview = useMemo(() => passageSearch(question, query), [question, query]);
  useEffect(() => {
    if (tab !== "notes") return;
    const terms = query || question.trim();
    setHits([]);
    setMessage(terms ? "Looking in your notes…" : "Type a few words to find a passage.");
    if (!terms) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void relatedNotes(terms, noteId, profile).then(sources => {
        if (!live) return;
        setHits(sources);
        setMessage(sources.length ? "" : "No matching notes.");
      }).catch(error => { if (live) setMessage(errorMessage(error)); });
    }, 210);
    return () => { live = false; window.clearTimeout(timer); };
  }, [tab, query, question, noteId, profile]);

  useEffect(() => {
    if (!tab) return;
    root.current?.querySelector<HTMLElement>(tab === "attach" ? "textarea" : 'input[type="search"]')?.focus();
  }, [tab]);

  const options = tab === "notes" ? hits : matches;
  return <div className="research-sources" ref={root} onKeyDown={e => {
    if (tab && e.key === "Escape") {
      e.stopPropagation(); setTab(undefined);
      root.current?.querySelector<HTMLButtonElement>("[aria-expanded=true]")?.focus();
    }
  }}>
    <div className="research-inline research-source-tabs">
      {([["attach", PlusIcon, "Attach"], ["library", BookIcon, "Library"], ["notes", SearchIcon, "Notes"]] as const).map(([id, Icon, label]) =>
        <button key={id} type="button" className="research-tool" disabled={busy}
          aria-expanded={tab === id} onClick={() => { setTab(tab === id ? undefined : id); setSearch(""); }}>
          <Icon className="size-3.5" />{label}
        </button>)}
    </div>
    <div hidden={tab !== "attach"}><CaptureForm web={web} busy={busy} onEnable={onEnable} onAdd={async input => {
      const added = await onAdd(input);
      if (added) setTab(undefined);
      return added;
    }} /></div>
    {(tab === "notes" || tab === "library") && <div className="research-search">
      <input type="search" aria-label={tab === "notes" ? "Find notes" : "Search saved sources"}
        placeholder={tab === "notes" ? "Find related notes…" : "Search saved sources…"}
        value={search} onChange={e => setSearch(e.target.value)} />
      {tab === "notes" && message && <p role="status" className="research-hint">{message}</p>}
      {tab === "library" && !options.length && <p className="research-hint">{query ? "No matches." : "Save a link, excerpt or PDF to use it here."}</p>}
      <div className="research-source-options">
        {options.map(source => {
          const active = picked.some(p => p.id === source.id);
          return <div key={source.id} className="research-option">
            <button type="button" aria-pressed={active} disabled={busy} onClick={() => onPick(source, !active)}>
              {active ? <CheckIcon /> : <PlusIcon />}
              <span>{source.title}<small>{sourceLabel(source)}</small></span>
            </button>
            <SourcePreview source={source} search={preview}>
              {tab === "library" && onForget && <button type="button" className="agent-panel-link" disabled={busy}
                onClick={() => onForget(source)}>Remove from library</button>}
            </SourcePreview>
          </div>;
        })}
      </div>
    </div>}
    {picked.length > 0 && <ul className="research-attachments" aria-label="Attached sources">
      {picked.map(source => <li key={source.id}>
        {source.kind === "paste" ? <QuoteIcon /> : <LinkIcon />}
        <span title={source.title}>{source.title}<small>{sourceLabel(source)}</small></span>
        <button type="button" aria-label={"Detach " + source.title} disabled={busy} onClick={() => onPick(source, false)}><XIcon /></button>
      </li>)}
    </ul>}
  </div>;
}
