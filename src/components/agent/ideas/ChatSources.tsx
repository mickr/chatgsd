import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAgent } from "../../../context/AgentContext";
import { excludesWeb, reportIntent, sourceScope, type ReportOptions } from "../../../lib/agent/ideas/chatScope";
import { swarmProblem } from "../../../lib/agent/ideas/swarm";
import { canContinue } from "../../../lib/agent/ideas/research";
import { capture, library, type CaptureInput } from "../../../lib/agent/ideas/sources";
import type { Artifact, ResearchAssignment, Source } from "../../../lib/agent/ideas/types";
import { errorMessage, isLocalResearchModel, localResearchModels, modelProvider, type ModelInfo } from "../../../services/agent";
import { evidenceModelStatus } from "../../../services/evidence";
import { PlusIcon, XIcon } from "../../icons";
import { formats } from "./formats";
import { LocalCheck } from "./LocalCheck";
import { assignmentPath, ResearchRoles } from "./ResearchRoles";
import { ResearchSources } from "./ResearchSources";
import { selectionText, type ReportDocument } from "./reportDocument";
import "./Research.css";

export type SourceMenu = "sources" | "attach" | null;
const empty: ReportOptions = {};

export function useReportDraft(doc: ReportDocument | null) {
  const [menu, setMenu] = useState<SourceMenu>(null);
  const [drafts, setDrafts] = useState<Record<string, ReportOptions>>({});
  const [local, setLocal] = useState<ModelInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify([doc?.profile.token, doc?.noteId]);
  const options = drafts[key] ?? empty;
  const setOptions = (next: ReportOptions) => setDrafts(old => ({ ...old, [key]: next }));
  useLayoutEffect(() => { setMenu(null); setBusy(false); }, [key]);
  useLayoutEffect(() => { setLocal([]); setDrafts({}); }, [doc?.profile.token]);
  return { menu, setMenu, options, setOptions, local, setLocal, busy, setBusy };
}
type Draft = ReturnType<typeof useReportDraft>;

export function SourceButton({ draft, disabled }: { draft: Draft; disabled: boolean }) {
  return <button type="button" className="chat-sources-trigger" disabled={disabled || draft.busy}
    aria-expanded={!!draft.menu} aria-keyshortcuts="Meta+Shift+K Control+Shift+K"
    title="Choose sources or attach a passage (⌘⇧K)" onClick={() => draft.setMenu(draft.menu ? null : "sources")}>
    <PlusIcon className="size-3.5" />Sources
  </button>;
}

interface Props {
  doc: ReportDocument;
  draft: Draft;
  question: string;
  references: number;
  selection: boolean;
  disabled: boolean;
  onHistory: () => void;
}

function scopeFor({ doc, draft, question, references, selection }: Props) {
  const { options } = draft;
  const intent = reportIntent(question, options);
  const count = (options.picked?.length ?? options.parent?.sources.length ?? 0) + references;
  try {
    return sourceScope(question, options, selection, intent ?? "research", count, !doc.editor.isEmpty);
  } catch {
    // Leave the controls available to resolve conflicts. Send explains the
    // missing material before starting a model or public lookup.
    return { draft: "none", web: false };
  }
}

export function ChatSources(props: Props) {
  const { draft, doc, question, disabled, references } = props;
  const { menu, options, setOptions } = draft;
  const agent = useAgent();
  const scope = scopeFor(props);
  const web = agent.webAccess && doc.profile.research && scope.web;
  const picked = options.picked ?? [];
  const intent = reportIntent(question, options);
  if (menu) return <Picker {...props} web={web} includeDraft={scope.draft === "document"} />;
  if (!intent && !picked.length && !options.route && !options.artifact) return null;
  const labels = [
    options.parent ? "Follow-up" : intent && intent !== "research" ? "Idea" : null,
    !options.parent && scope.draft === "document" ? "This note" : null,
    ...picked.map(s => s.title),
    references ? references + (references === 1 ? " reference" : " references") : null,
  ].filter(Boolean);
  const route = options.route && assignmentPath(options.route);
  return <div className="chat-source-summary">
    <button type="button" disabled={disabled} onClick={() => draft.setMenu("sources")}
      title={labels.join(" + ")}><span>{labels.join(" + ") || (props.selection ? "Selection" : "Sources")}</span>
      <small>{route && route + " · "}Web {web ? "on" : "off"}</small>
    </button>
    {options !== empty && Object.keys(options).length > 0 && <button type="button" aria-label="Clear report options" disabled={disabled}
      onClick={() => setOptions(empty)}><XIcon className="size-3.5" /></button>}
  </div>;
}

export function reportModels(agent: ReturnType<typeof useAgent>, local: ModelInfo[]) {
  return agent.models.filter(model => {
    switch (modelProvider(model.id)) {
      case "chatgpt": return agent.status?.status === "ready";
      case "antigravity": return agent.antigravityEnabled && agent.antigravityStatus?.status === "ready";
      case "engineroom": return agent.engineRoomStatus?.status === "ready";
    }
  }).concat(local);
}

function accessDescription(route: ResearchAssignment, sources: boolean) {
  if (route.workers?.length) return swarmProblem(route.workers, route.web, sources) || swarmAccess(route);
  if (isLocalResearchModel(route.researcher)) return isLocalResearchModel(route.reviewer)
    ? "Both agents use oMLX on this Mac. No web search or hosted model."
    : "Drafts in oMLX. Sends claims and passages to a hosted reviewer.";
  if (isLocalResearchModel(route.reviewer)) return "Uses a hosted researcher. Reviews citations in oMLX on this Mac.";
  return sources ? "Only the chosen passages and your question go to these models." : "Starts with your question only. No notes attached.";
}

function swarmAccess({ workers = [], researcher, reviewer, web }: ResearchAssignment) {
  const hosted = workers.filter(w => !isLocalResearchModel(w.model)).length;
  const localLead = isLocalResearchModel(researcher);
  const localReview = isLocalResearchModel(reviewer);
  if (!hosted && localLead && localReview) return "All roles run on this Mac. No web search or hosted model.";
  const roles = hosted === workers.length && !localLead && !localReview
    ? "All roles use hosted models. The lead reads source excerpts and worker notes."
    : [
      hosted > 0 && (hosted === 1 ? "1 hosted worker reads" : hosted + " hosted workers read") + " selected excerpts.",
      !localLead && "The hosted lead reads source excerpts and worker notes.",
      !localReview && "The hosted reviewer reads claims and passages.",
    ].filter(Boolean).join(" ");
  return roles + (web ? " Hosted workers can search the web." : " No web search.");
}

function Picker({ doc, draft, question, disabled, selection, web, onHistory, references, includeDraft }: Props & { web: boolean; includeDraft: boolean }) {
  const agent = useAgent();
  const { profile, noteId, editor } = doc;
  const { options, setOptions, local, setLocal, setMenu, busy, setBusy } = draft;
  const [shelf, setShelf] = useState<Source[]>([]);
  const [notice, setNotice] = useState("");
  const [check, setCheck] = useState(false);
  const [evidence, setEvidence] = useState<boolean>();
  const mounted = useRef(false);
  const picked = options.picked ?? [];
  const connected = reportModels(agent, local);
  const main = agent.model;
  const route = options.route ?? { researcher: main, reviewer: main, web };
  const readers = route.workers?.length ? route.workers.map(w => w.model) : [route.researcher];
  const localOnly = readers.every(isLocalResearchModel);
  const blocked = disabled || busy;
  const missing = [...readers, route.researcher, route.reviewer].some(id => !connected.some(model => model.id === id));
  const selectedText = selection ? selectionText(editor) : "";
  const token = profile.token;
  useEffect(() => {
    mounted.current = true;
    let live = true;
    void library(token, { kind: "library" }).then(list => { if (live) setShelf(list); })
      .catch(e => { if (live) setNotice(errorMessage(e)); });
    return () => { mounted.current = false; live = false; setBusy(false); };
  }, [token, setBusy]);

  function selectRoute(next: ResearchAssignment) {
    const localReaders = next.workers?.length ? next.workers.every(w => isLocalResearchModel(w.model)) : isLocalResearchModel(next.researcher);
    // Changing a model never opts the writer into a web search.
    setOptions({ ...options, route: { ...next, web: !localReaders && next.web },
      web: localReaders ? false : options.web });
  }

  async function connect() {
    setBusy(true);
    setNotice("");
    try {
      const list = await localResearchModels(token);
      if (!mounted.current) return;
      if (!list.length) throw new Error("No models listed by oMLX.");
      setLocal(list);
      if (!local.length && ![...readers, route.reviewer, route.researcher].some(isLocalResearchModel)) {
        const model = list[0].id;
        selectRoute({ researcher: model, reviewer: model, web: false,
          workers: route.workers?.map(worker => ({ ...worker, model })) });
      }
    } catch (e) { if (mounted.current) setNotice(errorMessage(e)); }
    finally { if (mounted.current) setBusy(false); }
  }

  function choose(source: Source, include: boolean) {
    const picked = (options.picked ?? []).filter(item => item.id !== source.id);
    if (include) picked.push(source);
    const next = { ...options, picked };
    if (next.parent && !canContinue(next.parent, picked)) {
      next.parent = undefined;
      setNotice("Removed the previous report too. It may quote that source.");
    }
    setOptions(next);
  }

  async function forget(source: Source) {
    setBusy(true);
    try {
      const list = await library(token, { kind: "forget", id: source.id });
      if (!mounted.current) return;
      setShelf(list);
      choose(source, false);
      setNotice("Removed from the library. Earlier reports keep their source snapshots.");
    } catch (e) { if (mounted.current) setNotice(errorMessage(e)); }
    finally { if (mounted.current) setBusy(false); }
  }

  async function add(input: CaptureInput) {
    setBusy(true);
    setNotice("");
    try {
      const source = await capture(token, input);
      if (!mounted.current) return false;
      const list = await library(token, { kind: "capture", source });
      if (!mounted.current) return false;
      setShelf(list);
      choose(source, true);
      if (source.truncated) setNotice("Saved a partial excerpt.");
      return true;
    } catch (e) {
      if (mounted.current) setNotice(errorMessage(e));
      return false;
    } finally { if (mounted.current) setBusy(false); }
  }

  const enable = () => {
    agent.setWebAccess(true);
    setOptions({ ...options, web: true });
  };
  if (check) return <div className="chat-sources"><LocalCheck token={token} initialClaim={question || selectedText}
    onClose={() => setCheck(false)} /></div>;
  return <section className="chat-sources research-panel" aria-label="Sources and report options"
    onKeyDown={event => {
      if (event.key === "Escape" && !blocked) { event.stopPropagation(); setMenu(null); }
    }}>
    <div className="research-inline">
      <h3 className="research-label">Sources</h3>
      <button className="agent-panel-link ml-auto" type="button" disabled={blocked} onClick={onHistory}>Past reports</button>
      <button className="research-action" type="button" disabled={blocked} onClick={() => setMenu(null)}>Done</button>
    </div>
    <div className="research-inline">
      {selection && !options.includeDraft ? <span>Selected passage</span> : <label className="research-inline">
        <input type="checkbox" checked={includeDraft} disabled={blocked || !!options.parent}
          onChange={e => setOptions({ ...options, includeDraft: e.target.checked })} />This note
      </label>}
      {localOnly || !profile.research || excludesWeb(question) ? <span className="research-hint research-web">Web off</span>
        : agent.webAccess ? <label className="research-web">
          <input type="checkbox" disabled={blocked} checked={web} onChange={e => setOptions({ ...options, web: e.target.checked })} />
          Search the web
        </label> : <button type="button" className="research-tool research-web" disabled={blocked} onClick={enable}>Enable web for folder</button>}
    </div>
    <ResearchSources noteId={noteId} profile={profile} busy={blocked} web={profile.research && agent.webAccess && !excludesWeb(question)}
      initialTab={draft.menu === "attach" ? "attach" : undefined}
      shelf={shelf} picked={picked} question={question || selectedText} onPick={choose} onAdd={add} onForget={source => void forget(source)}
      onEnable={profile.research && !agent.webAccess && !excludesWeb(question) ? enable : undefined} />
    {notice && <p className="research-warning" role="status">{notice}</p>}
    <details className="chat-source-settings" onToggle={event => {
      if (event.currentTarget.open && evidence === undefined) {
        void evidenceModelStatus().then(status => setEvidence(status.installed)).catch(() => setEvidence(false));
      }
    }}>
      <summary>Report settings</summary>
      <label className="research-inline">Format
        <select aria-label="Report format" disabled={blocked} value={options.artifact ?? (reportIntent(question, options) && reportIntent(question, options) !== "research" ? "brief" : "research")}
          onChange={e => setOptions({ ...options, artifact: e.target.value as Artifact })}>
          {Object.entries(formats).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <p className="research-hint">{!connected.length ? "Connect oMLX or sign in to use a model."
        : missing ? "Choose a connected model for each role."
        : accessDescription({ ...route, web }, !!(picked.length || selectedText || references || includeDraft))}</p>
      <ResearchRoles models={connected} route={{ ...route, web }} disabled={blocked} onChange={selectRoute}
        evidence={evidence} onCheck={() => setCheck(true)} onConnect={() => void connect()} />
    </details>
  </section>;
}
