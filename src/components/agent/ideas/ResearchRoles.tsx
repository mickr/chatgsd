import { useRef } from "react";
import { useAgent } from "../../../context/AgentContext";
import { isLocalResearchModel, isPiResearchModel, localResearchId, modelProvider, type ModelInfo } from "../../../services/agent";
import { CheckIcon, MinusIcon, PlusIcon, SearchIcon, ShieldIcon, SpinnerIcon, WorkflowIcon } from "../../icons";
import type { ResearchAssignment, ResearchWorker, Source, WorkerReport } from "../../../lib/agent/ideas/types";
import { MAX_WORKERS, MAX_TASK_LENGTH, workerTasks } from "../../../lib/agent/ideas/swarm";
import type { ResearchProgress } from "../../../lib/agent/ideas/research";
import { sourceLabel } from "./ResearchSources";

const providers = { omlx: "Direct to oMLX", pi: "Pi via oMLX", chatgpt: "Codex", antigravity: "Antigravity", engineroom: "Engine Room" };
export const researchProvider = (id: string) => isPiResearchModel(id) ? "pi" : isLocalResearchModel(id) ? "omlx" : modelProvider(id);

export function assignmentPath({ researcher, reviewer, workers }: ResearchAssignment) {
  const author = providers[researchProvider(researcher)];
  const critic = providers[researchProvider(reviewer)];
  if (workers?.length) return [...new Set([...workers.map(w => providers[researchProvider(w.model)]), author, critic])].join(" + ");
  return author === critic ? author : author + " → " + critic;
}

export function modelName(models: ModelInfo[], id: string) {
  if (!id) return "";
  const model = models.find(item => item.id === id)?.label ?? localResearchId(id).replace(/^(agy|er):/, "");
  return providers[researchProvider(id)] + " · " + model;
}

function RolePicker({ label, model, models, onChange, disabled }: {
  label: string; model: string; models: ModelInfo[]; onChange: (model: string) => void; disabled: boolean;
}) {
  const grouped = Object.entries(providers).map(([id, name]) => ({
    name, items: models.filter(m => researchProvider(m.id) === id),
  }));
  return <label className="research-role">
    <span>{label}{model && <small>{providers[researchProvider(model)]}</small>}</span>
    <select aria-label={label} disabled={disabled || !models.length} value={model} title={modelName(models, model)}
      onChange={e => onChange(e.target.value)}>
      {!models.length && <option value="">No models connected</option>}
      {!!models.length && !models.some(item => item.id === model) &&
        <option disabled value={model}>{model ? model + " · Unavailable" : "Choose a model"}</option>}
      {grouped.map(({ name, items }) => items.length > 0 && <optgroup label={name} key={name}>
        {items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </optgroup>)}
    </select>
  </label>;
}

function SwarmEditor({ models, route, disabled, onChange }: {
  models: ModelInfo[]; route: ResearchAssignment; disabled: boolean; onChange: (route: ResearchAssignment) => void;
}) {
  const workers = route.workers ?? [];
  const paused = useRef<ResearchAssignment | undefined>(undefined);
  function toggleSwarm() {
    if (workers.length) {
      paused.current = route;
      onChange({ ...route, workers: undefined });
      return;
    }
    const resume = paused.current?.researcher === route.researcher &&
      paused.current?.reviewer === route.reviewer && paused.current?.workers;
    onChange({ ...route, workers: resume || workerTasks.slice(0, 3).map(task => ({ model: route.researcher, task })) });
  }
  const update = (next: ResearchWorker[]) => onChange({ ...route, workers: next });
  const edit = (index: number, changes: Partial<ResearchWorker>) =>
    update(workers.map((worker, i) => i === index ? { ...worker, ...changes } : worker));
  const flash = models.find(m => modelProvider(m.id) === "engineroom" && /deepseek.*flash/i.test(m.id + " " + m.label));
  const local = models.find(m => isLocalResearchModel(m.id) && !isPiResearchModel(m.id));
  const allLocal = [route.researcher, route.reviewer, ...workers.map(w => w.model)].every(isLocalResearchModel);
  function useLocal() {
    if (!local) return;
    const lead = isLocalResearchModel(route.researcher) ? route.researcher : local.id;
    const keepLocal = (model: string) => isLocalResearchModel(model) ? model : lead;
    onChange({ researcher: lead, reviewer: keepLocal(route.reviewer), web: false,
      workers: workers.map(w => ({ ...w, model: keepLocal(w.model) })) });
  }
  const repeated = workers.length && workers.every(w => w.model === workers[0].model) ? workers[0].model : route.researcher;
  const canUsePi = workers.some(w => isLocalResearchModel(w.model) && !isPiResearchModel(w.model) &&
    models.some(m => m.id === "pi-" + w.model));
  const uniform = (id: string) => onChange({ ...route, researcher: id, reviewer: id,
    workers: workers.map(w => ({ ...w, model: id })), web: !isLocalResearchModel(id) && route.web });
  return <div className="research-swarm">
    <div className="research-inline">
      <button type="button" className="research-tool" aria-pressed={!!workers.length} disabled={disabled || !route.researcher}
        onClick={toggleSwarm}>
        <WorkflowIcon className="size-4" /> Swarm
      </button>
      <span className="research-hint">{workers.length ? workers.length + " workers · up to 3 at once" : "Split the question into separate jobs"}</span>
    </div>
    {!!workers.length && <>
      <div className="research-inline">
        {(workers.some(w => w.model !== route.researcher) || route.reviewer !== route.researcher) &&
          <button type="button" className="research-action" disabled={disabled} onClick={() => uniform(route.researcher)}>Use lead for all</button>}
        {local && !allLocal &&
          <button type="button" className="research-action" title="Move hosted roles to oMLX and keep your existing local workers"
            disabled={disabled} onClick={useLocal}>All local</button>}
        {flash && <button type="button" className="research-action" title={flash.label + " via Engine Room"}
          disabled={disabled} onClick={() => uniform(flash.id)}>All on DeepSeek Flash</button>}
        {canUsePi && <button type="button" className="research-action" disabled={disabled}
          onClick={() => update(workers.map(w => models.some(m => m.id === "pi-" + w.model)
            ? { ...w, model: "pi-" + w.model } : w))}>Use Pi for local workers</button>}
      </div>
      {workers.some(w => isPiResearchModel(w.model)) && <p className="research-hint">
        Pi can search the text of attached sources on this Mac. No shell or workspace tools.
      </p>}
      {workers.map((worker, i) => <div className="research-job" key={i}>
        <div>
          <RolePicker label={"Worker " + (i + 1)} models={models} model={worker.model} disabled={disabled}
            onChange={model => edit(i, { model })} />
          {workers.length > 2 && <button type="button" className="research-tool" aria-label={"Remove worker " + (i + 1)}
            disabled={disabled} onClick={() => update(workers.filter((_, index) => index !== i))}><MinusIcon className="size-3.5" /></button>}
        </div>
        <textarea rows={2} value={worker.task} aria-label={"Task for worker " + (i + 1)} disabled={disabled}
          maxLength={MAX_TASK_LENGTH} onChange={event => edit(i, { task: event.target.value })} />
      </div>)}
      {workers.length < MAX_WORKERS && <button className="research-tool" type="button" disabled={disabled}
        onClick={() => update([...workers, { model: repeated,
          task: workerTasks.find(task => !workers.some(w => w.task === task)) ?? "" }])}>
        <PlusIcon className="size-3.5" /> Add worker
      </button>}
    </>}
  </div>;
}

export function ResearchRoles({ models, route, disabled, onChange, onCheck, evidence, onConnect }: {
  models: ModelInfo[]; route: ResearchAssignment; disabled: boolean;
  onChange: (route: ResearchAssignment) => void; onCheck: () => void; evidence?: boolean; onConnect: () => void;
}) {
  const agent = useAgent();
  const localLens = agent.lensModelStatus?.installed;
  const lensActive = agent.readingLens && agent.lensLabels && agent.lensLabeller === "local";
  const primary = models.filter(m => !isPiResearchModel(m.id));
  const readers = route.workers?.length ? route.workers.map(w => w.model) : [route.researcher];
  return <>
    <section aria-label="Agent assignments" className="research-roles">
      <div className="research-inline">
        <h3 className="research-label">Agents</h3>
        <button type="button" className="research-tool research-web" disabled={disabled} onClick={onConnect}
          title="Use local models from oMLX on 127.0.0.1:8000">
          {models.some(m => isLocalResearchModel(m.id)) ? "Refresh oMLX" : "Connect oMLX"}
        </button>
      </div>
      <RolePicker label={route.workers?.length ? "Lead writer" : "Researcher"} model={route.researcher} models={primary} disabled={disabled}
        onChange={researcher => onChange({ ...route, researcher })} />
      <RolePicker label="Citation reviewer" model={route.reviewer} models={primary} disabled={disabled}
        onChange={reviewer => onChange({ ...route, reviewer })} />
      <p className="research-hint">The reviewer gets claims and passages in a fresh session without tools.</p>
      <SwarmEditor models={models} route={route} onChange={onChange} disabled={disabled} />
      {route.web && readers.some(id => researchProvider(id) === "antigravity") &&
        <p className="research-hint">{agent.status?.status === "ready" ? "Antigravity uses Codex for web searches."
          : "Antigravity can read links. Sign in with ChatGPT to search the web."}</p>}
      {route.web && readers.some(id => researchProvider(id) === "engineroom") && !agent.engineRoomStatus?.webSearch &&
        <p className="research-hint">This Engine Room account can read links. Web search is unavailable.</p>}
    </section>
    <details className="research-local">
      <summary><ShieldIcon className="size-4" /> Local checks
        <span>{evidence == null ? "Check status" : (Number(evidence) + Number(!!localLens)) + " installed"}</span>
      </summary>
      <div className="research-local-row">
        <p>Evidence check<small>{evidence ? "Reviews eligible single quotes automatically" : "Compare one claim to a passage on your Mac"}</small></p>
        <button type="button" className="research-action" onClick={onCheck} disabled={disabled}>Local check</button>
      </div>
      <div className="research-local-row">
        <p>Reading lens<small>{!localLens ? "Install in Settings → Integrations" : lensActive
          ? "Guides research and highlights sentences" : "Guides research even with highlights off"}</small></p>
        {localLens && <button type="button" className="research-action" disabled={disabled} onClick={() => {
          if (!lensActive) { agent.setLensLabeller("local"); agent.setLensLabels(true); }
          agent.setReadingLens(!lensActive);
        }}>{lensActive ? "Hide highlights" : "Show highlights"}</button>}
      </div>
    </details>
  </>;
}

const activityNames: Record<string, string> = {
  research: "Consulting the web researcher", web_search: "Searching the web", web_fetch: "Reading a page",
  search_sources: "Searching attachments", retry_format: "Retrying response format",
};

export function WorkerNotes({ workers, sources, models }: { workers: WorkerReport[]; sources: Source[]; models: ModelInfo[] }) {
  const completed = workers.filter(w => !w.failed).length;
  const byId = new Map(sources.map(source => [source.id, source]));
  return <details className="research-worker-notes">
    <summary>Worker notes · {completed} of {workers.length} finished</summary>
    <p>These are individual leads. See Evidence for reviewed claims.</p>
    {workers.map((worker, i) => <details key={i}>
      <summary>{i + 1}. {worker.task}{worker.failed && " · Failed"}</summary>
      <p>{modelName(models, worker.model)} · {worker.web ? "Web enabled" : "Attachments only"}
        {!!worker.searches && " · " + worker.searches + (worker.searches === 1 ? " search" : " searches")}</p>
      {worker.findings.map((finding, index) => <div className="research-lead" key={index}>
        <p>{finding.text}</p>
        {finding.citations.length === 0 && <small>No matched quotation</small>}
        {finding.citations.map(({ sourceId, quote }, n) => {
          const source = byId.get(sourceId);
          return source?.text.includes(quote) && <details key={n}>
            <summary>{source.title}</summary><blockquote>{quote}</blockquote>
          </details>;
        })}
      </div>)}
      {worker.gaps.map((gap, index) => <p className="research-worker-gap" key={index}>{gap}</p>)}
    </details>)}
  </details>;
}

export function ResearchRun({ progress, route, models, question, sources }: {
  progress: ResearchProgress; route: ResearchAssignment; models: ModelInfo[]; question: string; sources: Source[];
}) {
  const reads = progress.sources ?? sources;
  const workers = progress.workers;
  const collecting = workers?.some(w => w.status === "working" || w.status === "queued");
  const verifying = progress.stage === "verify";
  const phase = collecting ? -1 : progress.local ? 2 : verifying ? 1 : 0;
  const counts = (["working", "queued", "ready", "failed"] as const).flatMap(status => {
    const n = workers?.filter(w => w.status === status).length;
    return n ? [n + " " + (status === "ready" ? "finished" : status)] : [];
  });
  const message = progress.lens === "read" ? "Finding assumptions and claims to check"
    : progress.lens === "challenge" ? "Looking for counterevidence in the sources"
    : progress.lens === "decision" ? "Checking whether the proposed test justifies the decision"
    : progress.lens === "narrow" ? "Narrowing an overstatement to match the evidence"
    : progress.lens === "revisit" ? "Checking a stronger passage against the original claim"
    : collecting ? counts.join(" · ") : progress.local ? "Checking quotes on this Mac"
    : verifying ? "Checking citations against the original text" : progress.stage === "revise" ? "Revising the draft"
    : workers ? "Comparing worker notes against the sources" : activityNames[progress.activity ?? ""] ?? "Investigating the question";
  return <div className="research-run">
    <p className="research-label">Assignment</p>
    <h2>{question}</h2>
    <p role="status">{message}</p>
    <ol aria-label="Agent progress">
      {workers?.map((worker, i) => <li key={i} className={worker.status === "working" ? "current" : ""}>
        {worker.status === "working" ? <SpinnerIcon className="size-4 animate-spin" />
          : worker.status === "ready" ? <CheckIcon /> : <MinusIcon className="size-4" />}
        <span>{worker.task}<small className="research-model" title={modelName(models, worker.model)}>
          {worker.status === "queued" ? "Queued" : worker.status === "working"
            ? activityNames[worker.activity ?? ""] ?? "Reading" : worker.status === "failed" ? "Failed · left a gap"
            : "Finished · " + worker.count + (worker.count === 1 ? " finding" : " findings")}
          {" · " + modelName(models, worker.model)}</small>
        </span>
      </li>)}
      {[[workers ? "Write the draft" : "Research", modelName(models, route.researcher)], ["Check citations", modelName(models, route.reviewer)],
        ...(progress.local ? [["Evidence check", "On this Mac"]] : [])].map(([role, name], i) =>
        <li key={role} className={phase === i ? "current" : ""} aria-current={phase === i ? "step" : undefined}>
          {phase === i ? <SpinnerIcon className="size-4 animate-spin" /> : phase > i ? <CheckIcon /> : <SearchIcon />}
          <span>{role}<small className="research-model" title={name}>{name}</small></span>
        </li>)}
    </ol>
    {reads.length > 0 && <>
      <p className="research-label">Sources so far · {reads.length}</p>
      <ul className="research-attachments">{reads.map(s => <li key={s.id}>
        <CheckIcon /><span title={s.title}>{s.title}<small>{sourceLabel(s)}</small></span>
      </li>)}</ul>
    </>}
  </div>;
}
