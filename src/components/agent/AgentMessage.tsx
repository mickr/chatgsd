import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { QuestionAnswer, TranscriptItem } from "../../context/AgentContext";
import { AgentMarkdown } from "./AgentMarkdown";
import { LensContext, type LensSettings } from "./lens/LensContext";
import { LensPopover } from "./lens/LensPopover";
import { LensSummary } from "./lens/LensSummary";
import { useReadingLens, type MarkHit } from "./lens/useReadingLens";
import { AgentQuestion } from "./AgentQuestion";
import { TraceRecordCard } from "./TraceRecordCard";
import { SelectionQuote } from "./SelectionCard";
import { SkillOfferCard, sourceHost } from "./SkillOfferCard";
import { SwarmTree } from "./SwarmTree";
import { CONTEXT_READ, REFERENCE_READ, type AttachedContext } from "../../lib/agent/context";
import "./ContextCenter.css";
/** " (lines 120–260)" for a ranged read, otherwise nothing. */
function lineRange(input: Record<string, unknown>) {
  const start = typeof input.start_line === "number" ? input.start_line : null;
  const end = typeof input.end_line === "number" ? input.end_line : null;
  if (start === null && end === null) return "";
  return ` (lines ${start ?? 1}–${end ?? "end"})`;
}
export function toolLabel(item: Extract<TranscriptItem, { type: "tool" }>) {
  const input =
    item.input && typeof item.input === "object"
      ? (item.input as Record<string, unknown>)
      : {};
  if (item.name === "remember_work") return item.ok === false ? "Couldn’t save memory" : item.ok ? "Saved for this note" : "Saving for this note";
  if (item.name === "read_document") return `Read note${lineRange(input)}`;
  if (item.name === "replace_selection")
    return item.ok ? "Edited selection" : "Edit selection";
  if (item.name === "edit_document") {
    const count = Array.isArray(input.edits) ? input.edits.length : 1;
    return `${item.ok ? "Edited" : "Edit"} ${count} ${count === 1 ? "place" : "places"}`;
  }
  if (item.name === "edit_note")
    return `${item.ok ? "Edited" : "Edit"} note: ${String(input.id ?? "")}`;
  if (item.name === "search_notes")
    return `Search: ${String(input.query ?? "notes")}`;
  if (item.name === "list_notes")
    return input.folder ? `Listed notes in ${String(input.folder)}` : "Listed notes";
  if (item.name === "list_projects")
    return input.path ? `Looked in ${String(input.path)}` : "Looked at projects";
  if (item.name === "search_projects")
    return `Search ${input.project ? String(input.project) : "projects"}: ${String(input.query ?? "")}`;
  if (item.name === "read_notes") {
    const ids = Array.isArray(input.ids) ? input.ids.map(String) : [];
    return ids.length
      ? `Read: ${ids.join(", ")}${lineRange(input)}`
      : "Read notes";
  }
  if (item.name === "find_in_note")
    return `Find “${String(input.query ?? "")}”${input.id ? ` in ${String(input.id)}` : ""}`;
  if (item.name === "note_links")
    return input.id ? `Links: ${String(input.id)}` : "Links for this note";
  if (item.name === "research")
    return `Research: ${String(input.question ?? "the web")}`;
  if (item.name === "web_search") {
    if (input.type === "open_page") return `Opened ${sourceHost(String(input.url ?? ""))}`;
    if (input.type === "find_in_page") return `Searched in ${sourceHost(String(input.url ?? ""))}`;
    const queries = Array.isArray(input.queries) ? input.queries.map(String) : [];
    return queries.length ? `Searched: ${queries.join("; ")}` : "Searched the web";
  }
  if (item.name === "web_fetch")
    return `Read ${sourceHost(String(input.url ?? ""))}${lineRange(input)}`;
  if (item.name === "mcp_tools")
    return `Checked what ${String(input.server ?? "a service")} can do`;
  if (item.name === "mcp_call")
    return `${String(input.server ?? "Service")}: ${String(input.tool ?? "").replace(/_/g, " ")}`;
  if (item.name === CONTEXT_READ && input.tool === REFERENCE_READ) {
    const lines = input.arguments && typeof input.arguments === "object" ? (input.arguments as Record<string, unknown>) : {};
    const title = item.output?.match(/^## (.+)$/m)?.[1] ?? String(lines.path ?? "a passage");
    return `Referenced ${title}${lineRange(lines)}`;
  }
  if (item.name === CONTEXT_READ)
    return `You quoted from ${String(input.server ?? "a service")}`;
  if (item.name === "semantic_search")
    return `Search ${input.scope === "notes" ? "notes" : input.scope === "projects" ? "projects" : "notes and projects"} by meaning: ${String(input.query ?? "")}`;
  if (item.name === "resolve_reference")
    return `Read reference ${String(input.token ?? input.id ?? "")}${lineRange(input)}`;
  if (item.name === "read_skill")
    return `Used skill: ${String(input.name ?? "")}`;
  if (item.name === "offer_skill")
    return item.ok === false ? "Couldn't offer a skill" : "Offered a skill";
  if (item.name === "shell_command" || item.name === "run_command") {
    const cmd = typeof input.command === "string"
      ? input.command
      : typeof input.CommandLine === "string"
        ? input.CommandLine
        : "";
    const short = cmd.replace(/\s+/g, " ").trim();
    return short ? `Run: ${short.length > 64 ? `${short.slice(0, 63)}…` : short}` : "Run command";
  }
  if (item.name === "fast_edit") {
    const count = Array.isArray(input.steps) ? input.steps.length : 1;
    const goal = typeof input.goal === "string" && input.goal.trim() ? `: ${input.goal.trim()}` : "";
    return `${item.ok ? "Fast edited" : "Fast editing"} ${count} ${count === 1 ? "section" : "sections"}${goal}`;
  }
  if (item.name === "spawn_subagents") {
    const count = Array.isArray(input.workers) ? input.workers.length : 1;
    const goal = typeof input.goal === "string" && input.goal.trim() ? `: ${input.goal.trim()}` : "";
    return `${item.ok ? "Fanned out" : "Fanning out"} ${count} ${count === 1 ? "agent" : "agents"}${goal}`;
  }
  if (item.name === "check_subagents")
    return item.ok ? "Checked on agents" : "Checking on agents";
  if (item.name === "drain_subagents")
    return item.ok ? "Drained agents" : "Draining agents";
  if (item.name === "stop_subagents")
    return input.cleanup ? "Cleaned up agents" : "Stopped agents";
  if (item.name === "swarm_message")
    return input.action === "post" ? "Posted to the swarm board" : "Read the swarm board";
  return item.name.replace(/_/g, " ");
}
/** Where a call went outside the notes: a command's folder, or the path an engine tool touched. */
export function toolPlace(item: Extract<TranscriptItem, { type: "tool" }>) {
  const input =
    item.input && typeof item.input === "object"
      ? (item.input as Record<string, unknown>)
      : {};
  for (const key of ["cwd", "Cwd", "AbsolutePath", "TargetFile", "file_path", "filePath", "uri"]) {
    if (typeof input[key] === "string" && input[key]) return input[key] as string;
  }
  // `path` is a project address for ChatGSD's own tools; for an engine's tool it's a file.
  return KNOWN_TOOLS.has(item.name) || typeof input.path !== "string" ? null : input.path;
}
const KNOWN_TOOLS = new Set(["list_projects", "search_projects", "read_notes", "list_notes", "find_in_note", "note_links", "semantic_search", "resolve_reference"]);
/** User messages longer than this start collapsed. */
const USER_CLAMP_CHARS = 1200;
const USER_CLAMP_LINES = 14;
/** What the writer picked from outside the note, as it went with their message. */
export function AttachedChips({ attached }: { attached: AttachedContext[] }) {
  return (
    <ul className="context-chips" aria-label="Sent with">
      {attached.map((item, index) => (
        <li key={index} className="context-chip" title={`${item.title} · ${item.source}`}>
          <span className="truncate">{item.noun === "quote" ? `“${item.title}”` : item.key ?? item.title}</span>
          <i>{item.noun}</i>
        </li>
      ))}
    </ul>
  );
}

function UserMessage({ text, selection, attached }: { text: string; selection?: string; attached?: AttachedContext[] }) {
  const long =
    text.length > USER_CLAMP_CHARS ||
    text.split("\n", USER_CLAMP_LINES + 1).length > USER_CLAMP_LINES;
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      className="agent-panel-user"
      data-clamped={(long && !expanded) || undefined}
    >
      {selection && <SelectionQuote markdown={selection} />}
      <p>{text}</p>
      {attached?.length ? <AttachedChips attached={attached} /> : null}
      {long && (
        <button
          type="button"
          className="agent-panel-link agent-panel-link-quiet"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : `Show all ${text.length.toLocaleString()} characters`}
        </button>
      )}
    </div>
  );
}
const EMPTY_ITEMS: TranscriptItem[] = [];

function sliceForReply(items: readonly TranscriptItem[], itemId: string) {
  const index = items.findIndex((entry) => entry.id === itemId);
  if (index < 0) return { itemsBefore: EMPTY_ITEMS, itemsOfTurn: EMPTY_ITEMS };
  const itemsBefore = items.slice(0, index);
  // Same turn boundary rule as `conversationTurns` in AgentTurnChanges.tsx.
  let turnStart = index;
  while (turnStart > 0) {
    const prev = items[turnStart - 1];
    if (prev.type === "user" || prev.type === "activity" || prev.type === "trace") {
      turnStart -= 1;
      break;
    }
    turnStart -= 1;
  }
  let turnEnd = index + 1;
  while (turnEnd < items.length) {
    const next = items[turnEnd];
    if (next.type === "user" || next.type === "activity" || next.type === "trace") break;
    turnEnd += 1;
  }
  return { itemsBefore, itemsOfTurn: items.slice(turnStart, turnEnd) };
}

/** A text reply with the reading lens on. With it off, `AgentMessage` renders plain markdown. */
function LensedReply({
  item,
  streaming,
  lens,
}: {
  item: Extract<TranscriptItem, { type: "text" }>;
  streaming: boolean;
  lens: LensSettings;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const readItems = lens.items;
  // Read once the reply is finished: what came before it no longer changes, so
  // later turns don't recompute its marks.
  const { itemsBefore, itemsOfTurn } = useMemo(
    () =>
      streaming
        ? { itemsBefore: EMPTY_ITEMS, itemsOfTurn: EMPTY_ITEMS }
        : sliceForReply(readItems(), item.id),
    [readItems, item.id, item.text, streaming],
  );
  const [popover, setPopover] = useState<{ hit: MarkHit; x: number; y: number } | null>(null);

  const { counts, meaning, hitAtPoint } = useReadingLens({
    ownerId: item.id,
    containerRef,
    text: item.text,
    streaming,
    itemsBefore,
    itemsOfTurn,
    enabled: true,
    labelsAllowed: lens.labelsAllowed,
    engineRoomReady: lens.engineRoomReady,
  });

  useEffect(() => {
    if (streaming) setPopover(null);
  }, [streaming, item.text]);

  const closePopover = useCallback(() => setPopover(null), []);

  const handleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target instanceof Element && event.target.closest("a, button")) return;
      if (window.getSelection()?.toString().trim()) return;
      const hit = hitAtPoint(event.clientX, event.clientY);
      setPopover(hit ? { hit, x: event.clientX, y: event.clientY } : null);
    },
    [hitAtPoint],
  );

  return (
    <div className="agent-panel-lensed" onClick={streaming ? undefined : handleClick}>
      {!streaming && (
        <LensSummary
          counts={counts}
          meaning={meaning}
          labelsAllowed={lens.labelsAllowed}
          engineRoomReady={lens.engineRoomReady}
          onEnableLabels={lens.enableLabels}
        />
      )}
      <AgentMarkdown ref={containerRef} text={item.text} streaming={streaming} />
      {popover && (
        <LensPopover
          hit={popover.hit}
          x={popover.x}
          y={popover.y}
          onClose={closePopover}
        />
      )}
    </div>
  );
}

function AgentTextMessage({
  item,
  streaming,
}: {
  item: Extract<TranscriptItem, { type: "text" }>;
  streaming: boolean;
}) {
  const lens = useContext(LensContext);
  if (!lens) return <AgentMarkdown text={item.text} streaming={streaming} />;
  return <LensedReply item={item} streaming={streaming} lens={lens} />;
}

export const AgentMessage = memo(function AgentMessage({
  item,
  streaming,
  active,
  pendingQuestionId,
  onAnswer,
  onDismissOffer,
  onStopSubagent,
  onStopAllSubagents,
  onDrainSubagents,
  onCleanupSubagents,
}: {
  item: TranscriptItem;
  streaming: boolean;
  active: boolean;
  pendingQuestionId: string | null;
  onAnswer: (answer: QuestionAnswer) => void;
  onDismissOffer: (id: string) => void;
  onStopSubagent?: (runId: string, workerId: string) => void;
  onStopAllSubagents?: (runId: string) => void;
  onDrainSubagents?: (runId: string) => void;
  onCleanupSubagents?: (runId: string, swarmId: string) => void;
}) {
  if (item.type === "changes") return null;
  if (item.type === "thinking")
    return (
      <details className="agent-panel-thinking" open={streaming || undefined}>
        <summary>
          <span
            className={`agent-panel-tool-dot ${streaming ? "bg-accent animate-pulse" : "bg-text-muted"}`}
          />
          <span>{streaming ? "Thinking…" : "Thought process"}</span>
        </summary>
        <div className="agent-panel-thinking-body">{item.text}</div>
      </details>
    );
  if (item.type === "swarm")
    return (
      <SwarmTree
        swarm={item}
        activeRun={active}
        onStopWorker={(runId, workerId) => onStopSubagent?.(runId, workerId)}
        onStopAll={(runId) => onStopAllSubagents?.(runId)}
        onDrain={(runId) => onDrainSubagents?.(runId)}
        onCleanup={(runId, swarmId) => onCleanupSubagents?.(runId, swarmId)}
      />
    );
  if (item.type === "question")
    return (
      <AgentQuestion
        item={item}
        pending={item.id === pendingQuestionId}
        onAnswer={onAnswer}
      />
    );
  if (item.type === "skill_offer")
    return (
      <SkillOfferCard
        offer={item}
        dismissed={item.dismissed}
        onDismiss={() => onDismissOffer(item.id)}
      />
    );
  if (item.type === "activity")
    return <p className="text-xs text-text-muted">{item.text}</p>;
  if (item.type === "trace") return <TraceRecordCard record={item} />;
  if (item.type === "tool")
    return (
      <details className="agent-panel-tool">
        <summary>
          <span
            className={`agent-panel-tool-dot ${item.ok === false ? "bg-red-500" : item.ok ? "bg-accent" : active ? "bg-text-muted animate-pulse" : "bg-text-muted"}`}
          />
          <span className="truncate">{toolLabel(item)}</span>
          {toolPlace(item) && <span className="agent-panel-tool-place">{toolPlace(item)}</span>}
          <span className="ml-auto flex-none text-[10px] text-text-muted">
            {item.ok === false
              ? "Failed"
              : item.output === undefined
                ? active ? "Running" : "Result not saved"
                : "Details"}
          </span>
        </summary>
        <pre>{item.output ?? (active
          ? JSON.stringify(item.input, null, 2)
          : "This turn ended before a tool result was saved. Any recorded edits are shown below.")}</pre>
      </details>
    );
  if (item.type === "user")
    return <UserMessage text={item.text} selection={item.selection} attached={item.attached} />;
  return <AgentTextMessage item={item} streaming={streaming} />;
});
