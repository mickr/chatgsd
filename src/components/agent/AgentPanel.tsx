import { AgentFace } from "./AgentFace";
import { useChatResearch } from "./ideas/useChatResearch";
import { useReplyScroll } from "./useReplyScroll";
import { watchReply } from "./replyTiming";
import { replyActivity } from "./ReplyActivity";
import { WorkingMemory } from "./WorkingMemory";
import { HypothesisCard } from "./HypothesisCard";
import { ChatSources, SourceButton, useReportDraft, reportModels } from "./ideas/ChatSources";
import { ReportPanel } from "./ideas/ReportPanel";
import { excludesWeb, reportIntent, type ReportOptions } from "../../lib/agent/ideas/chatScope";
import { isLocalResearchModel } from "../../services/agent";
import { serializeSelection } from "../../lib/agent/documentTools";
import { McpServices } from "./McpServices";
import { ContextCenter } from "./ContextCenter";
import type { AttachedContext, ContextRead } from "../../lib/agent/context";
import { AntigravitySignIn } from "./AntigravitySignIn";
import { EngineRoomSignIn } from "./EngineRoomSignIn";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
} from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  useAgent,
  PANEL_DEFAULT,
  PANEL_MAX,
  PANEL_MIN,
  clampPanelWidth,
  type QuestionAnswer,
} from "../../context/AgentContext";
import { useAgentDocument } from "../../context/AgentDocumentContext";
import { useSkills } from "../../context/SkillsContext";
import { completeSkill, invokedSkill, matchSkills, skillQuery } from "../../lib/agent/skillCommand";
import { SkillMenu, skillOptionId } from "./SkillMenu";
import { MentionMenu, MentionPills, mentionOptionId } from "./MentionMenu";
import { useMentions } from "./useMentions";
import { resolvedReferencesToContext, unverifiedReferenceAttached } from "../../lib/agent/mentionToken";
import { resolveNoteReferences, type ReferenceToken } from "../../services/semantic";
import { isProjectFileId, openFile } from "../../services/projects";
import {
  activeFocusRange,
  attachedRange,
  detachSelection,
  scrollPositionIntoView,
  useAgentChanges,
} from "../editor/AgentChanges";
import {
  summarizeRange,
  type SelectionSummary,
} from "../../lib/agent/selection";
import {
  AntigravityIcon,
  ChatGPTIcon,
  CheckIcon,
  ChevronDownIcon,
  EngineRoomIcon,
  BookIcon,
  ArrowUpToLineIcon,
  EyeIcon,
  FileDescriptionIcon,
  FoldIcon,
  ListOrderedIcon,
  HelpCircleIcon,
  HistoryIcon,
  SearchIcon,
  ShieldIcon,
  WorkflowIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  PlusIcon,
  SpinnerIcon,
  StopIcon,
  XIcon,
} from "../icons";
import { IconButton, Tooltip } from "../ui";
import { formatDate } from "../../lib/utils";
import { AgentMessage } from "./AgentMessage";
import { ContinueWithChatGPT, ManageUsage, PlanNotice } from "./ChatGPTAccount";
import { AgentTurnChanges, conversationTurns } from "./AgentTurnChanges";
import { OpenNoteContext, SuggestionContext } from "./ui/registry";
import { ComputerPermissions } from "./ComputerPermissions";
import { SelectionCard } from "./SelectionCard";
import { AgentActions, type AgentAction } from "./AgentActions";
import { WritingOfferCard, WritingOfferContext, hasWritingOfferCard, type WritingOfferControls } from "./WritingOfferCard";
import { surfaceFromRecord, TraceLookupContext, TraceReopenContext } from "./ui/writingOfferContext";
import { mapStepBlock, writingOfferChatText, type WritingRequest } from "../../lib/agent/writingOffers";
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  modelProvider,
  permissionModeInfo,
  type AgentProvider,
  type PermissionMode,
} from "../../services/agent";
import { chatDecision, classifyWithBudget, confidentIntent, conversationalTurn, inlineAgentPrompt, leavesRequestOpen, quickReplyPrompt, quickWordingTurn, type ResponseMode } from "../../lib/agent/inlineDecision";
import { agentPresence, displayInstruction } from "./InlineAgentActivity";
import { ModelPicker } from "./ModelPicker";
import { WritingCompanionPointer } from "./WritingCompanionPointer";
import { AgentWorking, useLingering } from "./AgentWorking";
import { droppedFacts, noteMap } from "../../lib/agent/noteMap";
import { ArgumentMapOverlay } from "./ArgumentMapOverlay";
import { argumentMapFor } from "../editor/ArgumentMap";

/** Work the main agent carries out from its own instructions: what the writer is shown as asking, and the mode that says how. */
const AGENT_REQUESTS = {
  interview: { request: "Ask me a few questions about this passage, then improve it with my answers.", mode: "interview" },
  tighten: { request: "Tighten this passage without losing what the rest of the note relies on.", mode: "tighten" },
  review: { request: "Read the whole note through and tell me what would most improve it.", mode: "review" },
  lead: { request: "Restructure the note so it leads with its point.", mode: "lead" },
  "tighten-note": { request: "Tighten the whole note without losing its argument.", mode: "tighten-note" },
  summary: { request: "Add a short summary at the top of the note.", mode: "summary" },
} satisfies Record<string, { request: string; mode: ResponseMode }>;
type AgentRequest = keyof typeof AGENT_REQUESTS;
const isAgentRequest = (kind: string): kind is AgentRequest => kind in AGENT_REQUESTS;
/** Edits that cut or restructure, whose names and numbers code checks once they land. */
const FACT_CHECKED: ReadonlySet<AgentRequest> = new Set(["tighten", "tighten-note", "lead"]);

type ActionDefinition = Omit<AgentAction, "onSelect"> & {
  /** A read-only writing offer, or work the main agent does from its own instructions. */
  kind: WritingRequest | AgentRequest;
  /** What the working indicator says while it's under way. */
  doing: string;
};
/** Work on the whole note, read through first; later ones give up their labels first. */
const NOTE_ACTIONS: ActionDefinition[] = [
  { label: "Read it through", title: "Read the whole note and say what would most improve it", icon: BookIcon, kind: "review", doing: "Reading it through" },
  { label: "Lead with the point", title: "Put the note's main point first and make headings say what they establish", icon: ArrowUpToLineIcon, kind: "lead", doing: "Leading with the point" },
  { label: "Tighten the note", title: "Tighten the whole note without losing its argument", icon: FoldIcon, kind: "tighten-note", doing: "Tightening the note" },
  { label: "Add a summary", title: "Add a short summary at the top, from what the note says", icon: FileDescriptionIcon, kind: "summary", doing: "Writing a summary" },
  { label: "Check the order", title: "Check whether anything belongs earlier", icon: ListOrderedIcon, kind: "move", doing: "Checking the order" },
];
/** How many of the agent's own next moves for a note sit under the whole-note actions. */
const SUGGESTED_MOVES = 2;
/** What the agent can do with a highlighted passage, tracing it first. */
const SELECTION_ACTIONS: ActionDefinition[] = [
  { label: "Trace argument", title: "Trace this argument", icon: WorkflowIcon, kind: "outcome", doing: "Tracing the argument" },
  { label: "Tighten", title: "Tighten it against the rest of the note", icon: FoldIcon, kind: "tighten", doing: "Tightening" },
  { label: "Ask me questions", title: "Ask me questions, then improve it", icon: HelpCircleIcon, kind: "interview", doing: "Thinking of questions" },
  { label: "Check claim", title: "Check a claim", icon: SearchIcon, kind: "evidence", doing: "Checking the claim" },
  { label: "Challenge", title: "Challenge this claim", icon: HelpCircleIcon, kind: "challenge", doing: "Challenging the claim" },
  { label: "Read back", title: "Read it back as your reader", icon: EyeIcon, kind: "readback", doing: "Reading as your reader" },
];
/** How long a reply may pause before the panel shows the agent working instead of a caret. */
const FLOW_PAUSE_MS = 1500;
/** The working indicator stays this long once shown, so a run trading tools and text doesn't blink. */
const WORKING_MIN_MS = 600;
/** And fades out over this long. */
const WORKING_EXIT_MS = 160;
function ResizeHandle() {
  const { width, setWidth } = useAgent();
  const drag = useRef<{ x: number; width: number; current: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);
  useEffect(
    () => () => {
      if (drag.current) setWidth(drag.current.width, false);
    },
    [setWidth],
  );
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize agent panel"
      aria-valuemin={PANEL_MIN}
      aria-valuemax={PANEL_MAX}
      aria-valuenow={width}
      tabIndex={0}
      className={`agent-panel-resize ${dragging ? "agent-panel-resizing" : ""}`}
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width, current: width };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        drag.current.current = clampPanelWidth(
          drag.current.width + drag.current.x - event.clientX,
        );
        setWidth(drag.current.current, false);
      }}
      onPointerUp={(event) => {
        if (!drag.current) return;
        const { current, width: initial } = drag.current;
        drag.current = null;
        setDragging(false);
        event.currentTarget.releasePointerCapture(event.pointerId);
        if (current !== initial) setWidth(current);
      }}
      onPointerCancel={() => {
        if (drag.current) setWidth(drag.current.width, false);
        drag.current = null;
        setDragging(false);
      }}
      onDoubleClick={() => setWidth(PANEL_DEFAULT)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 64 : 16;
        const next =
          event.key === "ArrowLeft"
            ? width + step
            : event.key === "ArrowRight"
              ? width - step
              : event.key === "Home"
                ? PANEL_MIN
                : event.key === "End"
                  ? PANEL_MAX
                  : null;
        if (next !== null) {
          event.preventDefault();
          setWidth(next);
        }
      }}
    >
      <span />
    </div>
  );
}
function PermissionModeOverride({
  provider,
  globalMode,
  overrideMode,
  disabled,
  onChange,
}: {
  provider: AgentProvider;
  globalMode: PermissionMode;
  overrideMode: PermissionMode | null;
  disabled: boolean;
  onChange: (mode: PermissionMode | null) => void;
}) {
  const effectiveMode = overrideMode ?? globalMode;
  const effectiveInfo = permissionModeInfo(effectiveMode);
  const globalInfo = permissionModeInfo(globalMode);
  const isOverride = overrideMode !== null;
  const tooltip = isOverride
    ? `Overriding global default (${globalInfo.shortLabel}) for this chat`
    : `Permissions: ${effectiveInfo.label} (global default). Click to override for this chat.`;
  return (
    <DropdownMenu.Root>
      <Tooltip content={tooltip}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="agent-panel-permission-trigger"
            data-mode={effectiveMode}
            data-override={isOverride ? "true" : undefined}
            disabled={disabled}
            aria-label={`Harness permissions: ${effectiveInfo.label}${isOverride ? " (chat override)" : " (global default)"}`}
          >
            <ShieldIcon className="w-3 h-3 shrink-0" />
            <span>{effectiveInfo.shortLabel}</span>
            {isOverride && <span className="agent-panel-permission-dot" aria-hidden="true" />}
            <ChevronDownIcon className="w-2.5 h-2.5 shrink-0 opacity-70" />
          </button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="agent-panel-history agent-panel-permission-menu"
          side="top"
          sideOffset={6}
          align="end"
        >
          <DropdownMenu.Label className="agent-panel-history-label">
            Permissions for this chat
          </DropdownMenu.Label>
          <DropdownMenu.Item
            className="agent-panel-history-item"
            data-current={!isOverride || undefined}
            onSelect={() => onChange(null)}
          >
            <CheckIcon className="agent-panel-history-check w-3.5 h-3.5" />
            <span className="min-w-0 flex-1 truncate">
              Use default ({globalInfo.shortLabel})
            </span>
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="agent-panel-services-separator" />
          {PERMISSION_MODES.map((option) => {
            const summary =
              provider === "antigravity" ? option.antigravitySummary : option.codexSummary;
            return (
              <DropdownMenu.Item
                key={option.id}
                className="agent-panel-history-item agent-panel-permission-item"
                data-current={(isOverride && effectiveMode === option.id) || undefined}
                onSelect={() => onChange(option.id)}
              >
                <CheckIcon className="agent-panel-history-check w-3.5 h-3.5" />
                <span className="agent-panel-permission-copy">
                  <span className="text-[12.5px] leading-tight">{option.label}</span>
                  <span className="agent-panel-permission-desc">{summary}</span>
                </span>
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * What the writer's `@` references go with the message as: each passage's
 * exact lines as they are now. A pill whose file couldn't be pre-read still
 * sends its ID and line range so the agent can look it up itself.
 */
async function referencesContext(tokens: ReferenceToken[]): Promise<{ attached?: AttachedContext[]; reads?: ContextRead[] }> {
  if (!tokens.length) return {};
  try {
    const resolved = await resolveNoteReferences(tokens);
    if (!resolved.length) return { attached: tokens.map(unverifiedReferenceAttached) };
    const found = resolvedReferencesToContext(resolved);
    const resolvedTokens = new Set(resolved.map((item) => item.token));
    const missing = tokens.filter((token) => !resolvedTokens.has(token.token)).map(unverifiedReferenceAttached);
    return {
      attached: [...found.attached, ...missing],
      ...(found.reads.length ? { reads: found.reads } : {}),
    };
  } catch {
    return { attached: tokens.map(unverifiedReferenceAttached) };
  }
}

type PanelProps = {
  visible: boolean;
  /** Opens settings on the MCP servers tab. */
  onManageServers?: () => void;
  /** A single-file window can open the main window's first-run folder picker. */
  onChooseWorkspace?: () => void;
};

export function AgentPanel(props: PanelProps) {
  const { workspaceProfile } = useAgent();
  // Drafts, picked references and pending context reads all belong to one scope.
  return <WorkspacePanel key={workspaceProfile?.token} {...props} />;
}

function WorkspacePanel({ visible, onManageServers, onChooseWorkspace }: PanelProps) {
  const agent = useAgent();
  const { currentNote, selectNote, notesFolder, standalone } = useAgentDocument();
  const tracker = useRef<{ track(): void }>(null);
  const changes = useAgentChanges(agent.editor);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<SelectionSummary | null>(null);
  const [reviewIndex, setReviewIndex] = useState(-1);
  const [sending, setSending] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [reportId, setReportId] = useState<string>();
  const hasReport = reportId !== undefined;
  const projectFile = currentNote && isProjectFileId(currentNote.id);
  const profile = agent.workspaceProfile;
  const accessNotice = projectFile && profile && !profile.projects
    ? "Linked projects are disabled for this workspace."
    : standalone && profile?.isolated ? "Open this file from an allowed project or the notes folder to check sources and save reports." : null;
  const ideaDocument = notesFolder && currentNote && profile && agent.editor && !accessNotice
    ? { noteId: currentNote.id, folder: notesFolder, profile, editor: agent.editor }
    : null;
  const draft = currentNote ? (drafts[currentNote.id] ?? "") : "";
  const reportDraft = useReportDraft(ideaDocument);
  const requestedReport = reportIntent(draft, reportDraft.options);
  const preparing = hasReport || !!reportDraft.menu || !!requestedReport;
  const search = useChatResearch(ideaDocument, setReportId, preparing);
  const canCheck = !!ideaDocument && !search.busy && !reportDraft.busy;
  useLayoutEffect(() => { setReportId(undefined); }, [currentNote?.id, profile?.token]);
  const startReport = (intent: "research" | "develop" | "attach") => {
    setReportId(undefined);
    setContextOpen(false);
    agent.prepareCompanionMessage();
    if (intent !== "attach") reportDraft.setOptions({ ...reportDraft.options, intent });
    reportDraft.setMenu(intent === "attach" ? "attach" : null);
    if (intent === "develop" && !draft.trim()) setDraft("Develop this idea.");
    agent.focusPanel();
  };
  useEffect(() => {
    const openTool = (event: KeyboardEvent) => {
      if (!canCheck || !(event.metaKey || event.ctrlKey) || !event.shiftKey ||
          event.altKey || event.repeat || event.isComposing || event.defaultPrevented) return;
      if (event.code !== "KeyR" && event.code !== "KeyK") return;
      event.preventDefault();
      event.stopPropagation();
      startReport(event.code === "KeyK" ? "attach" : "research");
    };
    window.addEventListener("keydown", openTool, true);
    return () => window.removeEventListener("keydown", openTool, true);
  });
  // ⌘⇧J opens the context center while the panel is open; ⌘J alone toggles the panel.
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.code === "KeyJ") {
        event.preventDefault();
        setContextOpen(true);
      }
    };
    window.addEventListener("keydown", open);
    return () => window.removeEventListener("keydown", open);
  }, []);
  const composer = useRef<HTMLTextAreaElement>(null);
  // The `/` skill and `@` reference menus: where the caret is, which row is
  // highlighted, and whether they're closed until the writer types again
  // (blur, or Escape on the skill menu). Escape on an `@` closes that one `@`.
  const [caret, setCaret] = useState(0);
  const [skillIndex, setSkillIndex] = useState(0);
  const [menusClosed, setMenusClosed] = useState(false);
  const skillListId = useId();
  const mentionListId = useId();
  const { skills } = useSkills();
  const { scroll, behind, latest } = useReplyScroll(visible, currentNote?.id, !hasReport, agent.conversation.items[0]?.id);
  const [quote, setQuote] = useState<{ item: string; text: string; picked: boolean }>();
  const [queue, setQueue] = useState<{ key: string; noteId: string; text: string; scope: string; sessionId?: string | null; options: ReportOptions; paused?: boolean }[]>([]);
  const dispatching = useRef(false);
  const timing = useRef<ReturnType<typeof watchReply> | undefined>(undefined);
  const status = agent.status;
  const conversation = agent.conversation;
  // A sent message carries note context for the model; show only what the user typed.
  const turns = useMemo(() => conversationTurns(conversation.items).map((turn) => ({
    ...turn,
    items: turn.items.map((item) => item.type === "user" ? { ...item, text: displayInstruction(item.text) } : item),
  })), [conversation.items]);
  const home = useRef<HTMLSpanElement>(null);
  const [pointerReplay, setPointerReplay] = useState(0);
  const offerInTranscript = useMemo(() => !!agent.writingOffer && hasWritingOfferCard(conversation.items, agent.writingOffer.id), [conversation.items, agent.writingOffer?.id]);
  const running = search.busy || conversation.runId !== null;
  // A background check-in keeps the conversation's earlier context (none on a
  // note just opened), so only the writer's own run owns the title and passage.
  const writerRun = running && !agent.companionChecking;
  const contextTitle = writerRun && !hasReport && !search.busy
    ? conversation.context?.noteTitle
    : currentNote?.title;
  const hasRunSelection = writerRun && !!conversation.context?.selection;
  const selectionSummary = writerRun && !hasRunSelection ? null : selection;
  const codexReady = status?.status === "ready";
  const antigravityReady = !!agent.antigravityEnabled && agent.antigravityStatus?.status === "ready";
  const engineRoomReady = agent.engineRoomStatus?.status === "ready";
  const anyReady = codexReady || antigravityReady || engineRoomReady;
  const provider = modelProvider(agent.model);
  const fastEditorLabel = engineRoomReady
    ? agent.engineRoomModels.find((model) => model.id === agent.fastEditorModel)?.label
    : undefined;
  const needsPlanNotice =
    provider === "chatgpt" && status?.account?.planUsage && !status.account.planNoticeSeen;
  const route = requestedReport && reportDraft.options.route;
  const reportRoles = route ? [route.researcher, route.reviewer, ...(route.workers ?? []).map(w => w.model)] : [];
  const localReport = !!reportRoles.length && reportRoles.every(isLocalResearchModel);
  const showChatGptSignIn = !localReport && status?.status === "signed_out" && !antigravityReady && !engineRoomReady;
  const selectedReady = provider === "chatgpt" ? codexReady : provider === "engineroom" ? engineRoomReady : antigravityReady;
  const reason = (() => {
    if (reportDraft.busy) return "Attaching sources…";
    if (search.busy) return null;
    if (search.pending) return "Retry saving the report or dismiss it before sending another message.";
    if (!currentNote) return "Open a note to start a conversation.";
    if (!profile) return "Loading workspace…";
    if (reportRoles.length) {
      if (reportRoles.some(id => isLocalResearchModel(id) && !reportDraft.local.some(m => m.id === id))) {
        return "Connect the assigned model in Sources → Report settings.";
      }
      const connected = reportModels(agent, reportDraft.local);
      if (reportRoles.some(id => !connected.some(m => m.id === id))) {
        return "Choose a connected model for each role in Sources.";
      }
      if (reportRoles.some(id => !isLocalResearchModel(id) && modelProvider(id) === "chatgpt") &&
          status?.account?.planUsage && !status.account.planNoticeSeen) return "Confirm ChatGPT plan use above to continue.";
      return null;
    }
    // Wait for the selected provider. Another account may be ready first.
    if (agent.statusLoading && (!anyReady || (provider === "chatgpt" && !status))) return "Checking your ChatGPT account…";
    if (agent.antigravityEnabled && agent.antigravityLoading && (!anyReady || (provider === "antigravity" && !agent.antigravityStatus))) return "Checking Antigravity…";
    if (agent.engineRoomLoading && (!anyReady || (provider === "engineroom" && !agent.engineRoomStatus))) return "Checking Engine Room…";
    if (!anyReady && !status) return agent.statusError ?? "ChatGPT is unavailable. Try again.";
    if (!anyReady) return status?.detail ?? (status?.status === "signed_out"
      ? "Sign in with ChatGPT to get started." : "Codex is unavailable. Try again.");
    if (needsPlanNotice) return "Confirm ChatGPT plan use above to continue.";
    if (agent.modelsLoading) return "Loading models…";
    if (agent.modelsError) return agent.modelsError;
    if (!selectedReady) return "Choose a model from a connected account.";
    return null;
  })();
  useLayoutEffect(() => {
    const editor = agent.editor;
    if (!editor) {
      setSelection(null);
      return;
    }
    let lastDoc: typeof editor.state.doc | undefined;
    let lastRange: SelectionSummary["range"] | null = null;
    const update = () => {
      let range = attachedRange(editor);
      if (hasRunSelection) {
        const focus = activeFocusRange(editor);
        range = focus?.cardDismissed ? null : focus;
      }
      const { doc } = editor.state;
      if (doc === lastDoc && range?.from === lastRange?.from && range?.to === lastRange?.to) return;
      lastDoc = doc;
      lastRange = range;
      setSelection(range ? summarizeRange(editor, range.from, range.to) : null);
    };
    update();
    editor.on("transaction", update);
    return () => { editor.off("transaction", update); };
  }, [agent.editor, currentNote?.id, hasRunSelection]);
  const revealSelection = useCallback(() => {
    if (agent.editor && selectionSummary)
      scrollPositionIntoView(agent.editor, selectionSummary.range.from);
  }, [agent.editor, selectionSummary]);
  const clearSelection = useCallback(() => {
    if (agent.editor) detachSelection(agent.editor);
  }, [agent.editor]);
  // Focus moves only on an explicit request (toggle, ⌘⌥→), never when the
  // account check, a send or a run settles after the user has moved on.
  // Returning to the note before the frame withdraws the request.
  const { composerFocusRequest, takeComposerFocus } = agent;
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (takeComposerFocus()) {
        const source = composer.current?.closest(".agent-panel")?.querySelector<HTMLTextAreaElement>('.chat-sources textarea[aria-label="Link or source text"]');
        (reportDraft.menu === "attach" && source ? source : composer.current)?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [composerFocusRequest, takeComposerFocus]);
  useEffect(() => {
    setQuote(undefined);
  }, [currentNote?.id, conversation.sessionId]);
  useLayoutEffect(() => () => {
    timing.current?.cancel();
    timing.current = undefined;
  }, [currentNote?.id, visible, hasReport]);
  const readQuote = () => {
    if (quote?.picked) return;
    const selection = window.getSelection();
    const parent = selection?.anchorNode?.parentElement?.closest<HTMLElement>("[data-transcript-item]");
    const text = selection?.toString().trim();
    const item = parent?.dataset.transcriptItem;
    setQuote(item && text && text.length <= 4000 && parent?.contains(selection?.focusNode ?? null) &&
      conversation.items.some(row => row.id === item && row.type === "text")
      ? { item, text, picked: false } : undefined);
  };
  useEffect(() => {
    setReviewIndex(-1);
  }, [currentNote?.id]);
  const { pendingQuestion, answerQuestion } = agent;
  const waiting = !!pendingQuestion;
  // An edit sent during a read-only reply needs its own turn with editing tools.
  const steering = !requestedReport && !excludesWeb(draft) && !search.busy && running && !agent.companionChecking && !agent.quickReplyActive && !waiting && provider === "chatgpt";
  const queuing = writerRun && !waiting && !steering;
  const queueScope = JSON.stringify([currentNote?.id, agent.editor?.storage.scratchDocument.session, agent.model, profile?.token,
    agent.quickReplies?.enabled, agent.webAccess, agent.computerAccess, agent.permissionMode, conversation.permissionOverride, selection?.range]);
  const queued = queue.filter(entry => entry.noteId === currentNote?.id);
  // Text is flowing while the latest reply grew moments ago. A reply that has
  // stopped growing, or an older one under a new run, gets the working
  // indicator instead of a caret promising words that aren't coming.
  const lastItem = conversation.items[conversation.items.length - 1];
  const lastText = lastItem?.type === "text" ? lastItem.text : null;
  const stoppedReply = useMemo(() => {
    if (writerRun) return;
    for (let i = conversation.items.length - 1; i >= 0; i--) {
      const item = conversation.items[i];
      if (item.type === "user") break;
      if (item.type === "text") return item.stopped ? item : undefined;
    }
  }, [writerRun, conversation.items]);
  useLayoutEffect(() => {
    if (import.meta.env.DEV) timing.current?.update(conversation);
  });
  const seenText = useRef(lastText);
  const [flowing, setFlowing] = useState(false);
  useEffect(() => {
    const grew = running && !!lastText && lastText !== seenText.current;
    seenText.current = lastText;
    setFlowing(grew);
    if (!grew) return;
    const timer = setTimeout(() => setFlowing(false), FLOW_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [running, lastText]);
  // A background check shows only on the face in the header; the transcript
  // shows work the writer asked for.
  // Requested help shows from the click, before its run starts.
  const working = (running || sending || agent.companionRequested) && !waiting &&
    (!agent.companionChecking || agent.companionRequested);
  const workingPhase = useLingering(working && !flowing, WORKING_MIN_MS, WORKING_EXIT_MS);
  // A reply that paused mid-stream: the agent is between sentences or tools.
  const stalled = running && lastText !== null;
  const [workStart, setWorkStart] = useState(() => Date.now());
  useEffect(() => {
    if (working) setWorkStart(Date.now());
  }, [working]);
  // An edit that cuts or restructures is checked by code once it lands: names
  // and numbers it dropped are shown, with a one-click way to put them back.
  const factWatch = useRef<{ noteId: string; edited: string; before: string; keep: string[]; started: boolean } | null>(null);
  const [dropped, setDropped] = useState<{ noteId: string; facts: string[] } | null>(null);
  useEffect(() => {
    const watch = factWatch.current;
    if (!watch) return;
    if (running) {
      watch.started = true;
      return;
    }
    if (sending) return;
    factWatch.current = null;
    const editor = agent.editor;
    if (!watch.started || !editor || currentNote?.id !== watch.noteId) return;
    const { doc } = editor.state;
    const facts = droppedFacts(watch.edited, watch.before, doc.textBetween(0, doc.content.size, "\n"), watch.keep);
    if (facts.length) setDropped({ noteId: watch.noteId, facts });
  }, [running, sending, agent.editor, currentNote?.id]);
  // Another request the writer starts makes the check stale; a background check doesn't.
  useEffect(() => {
    if (running && !agent.companionChecking) setDropped(null);
  }, [running, agent.companionChecking]);
  // What the writer asked for from the highlight, named while it's prepared.
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => {
    if (asked && !agent.companionRequested && !sending) setAsked(null);
  }, [asked, agent.companionRequested, sending]);
  const sendLabel = pendingQuestion ? "Send answer" : steering ? "Steer agent" : queuing ? "Queue message" : "Send message";
  // A skill starts a request, so answers and steering stay plain text.
  const offersSkills = agent.workspaceProfile?.skills && visible && !!currentNote && !pendingQuestion && !writerRun && skills !== null;
  const typedSkill = offersSkills && !menusClosed ? skillQuery(draft, caret) : null;
  const skillMatches = useMemo(
    () => (typedSkill === null || !skills ? [] : matchSkills(skills, typedSkill)),
    [skills, typedSkill],
  );
  const skillMenuOpen = typedSkill !== null;
  const highlightedSkill = Math.min(skillIndex, Math.max(0, skillMatches.length - 1));
  const invoked = offersSkills ? invokedSkill(draft, skills) : null;
  const setDraft = (text: string) => {
    if (currentNote) setDrafts((previous) => ({ ...previous, [currentNote.id]: text }));
  };
  /** Puts the caret at `position` once the draft it belongs to has rendered. */
  const placeCaret = (position: number) => {
    setCaret(position);
    requestAnimationFrame(() => {
      composer.current?.focus({ preventScroll: true });
      composer.current?.setSelectionRange(position, position);
    });
  };
  // A reference goes with a request; answers and steering stay plain text.
  const mention = useMentions({
    draft,
    caret,
    noteId: currentNote?.id ?? null,
    enabled: !!agent.workspaceProfile && visible && !!currentNote && !pendingQuestion && !writerRun && !menusClosed && !skillMenuOpen,
    setDraft,
    placeCaret,
  });
  const mentionMenuOpen = mention.trigger !== null;
  const openReference = (docId: string) => {
    if (isProjectFileId(docId)) void openFile(docId).catch(() => {});
    else void selectNote(docId);
  };
  const pickSkill = (name: string) => {
    const next = completeSkill(draft, name);
    setDraft(next.text);
    setCaret(next.caret);
    // The value lands on the next render; put the caret after the command then.
    requestAnimationFrame(() => {
      composer.current?.focus({ preventScroll: true });
      composer.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const answer = useCallback(
    (value: QuestionAnswer) => {
      void answerQuestion(value);
    },
    [answerQuestion],
  );
  const openNote = useCallback(
    (id: string) => {
      void selectNote(id);
    },
    [selectNote],
  );
  const submit = async () => {
    if (!currentNote || reason || sending || !draft.trim()) return;
    const submitted = performance.now();
    const id = currentNote.id;
    if (pendingQuestion) {
      const text = draft.trim();
      setDrafts((previous) => ({ ...previous, [id]: "" }));
      await answerQuestion(text);
      return;
    }
    const options = reportDraft.options;
    if (requestedReport && (quote?.picked || invoked)) {
      search.setNotice("Clear the quoted reply or skill before starting a report with sources.");
      return;
    }
    reportDraft.setMenu(null);
    if (queuing) {
      setQueue(previous => [...previous, { key: crypto.randomUUID(), text: draft, noteId: id, scope: queueScope, sessionId: conversation.sessionId, options }]);
      reportDraft.setOptions({});
      setDraft("");
      return;
    }
    const text = draft;
    const skill = invoked;
    const references = mention.mentions;
    setDrafts((previous) => ({ ...previous, [id]: "" }));
    // A background writing check gives way to a message; any other run is steered by it.
    if (steering) {
      if (!(await agent.steer(text))) setDrafts((previous) => ({ ...previous, [id]: previous[id] || text }));
      return;
    }
    const reference = quote?.picked ? quote : undefined;
    setQuote(undefined);
    mention.clear(id);
    const restore = () => {
      setDrafts((previous) => ({ ...previous, [id]: previous[id] || text }));
      mention.restore(id, references);
      if (reference) setQuote(reference);
    };
    const investigation = !reference && !skill ? search.submit(text, references, options) : null;
    if (investigation) {
      reportDraft.setOptions({});
      const outcome = await investigation;
      if (outcome !== "completed") {
        pauseQueue(id);
        if (outcome === "failed") {
          restore();
          reportDraft.setOptions(options);
        }
      }
      return;
    }
    if (!references.length) {
      await deliver(text, restore, { skill, reference, submitted });
      return;
    }
    const editor = agent.editor;
    const session = editor?.storage.scratchDocument.session;
    const context = await referencesContext(references);
    // The note changed while the references were read: this message was never meant for the new one.
    if (editor && (editor.isDestroyed || editor.storage.scratchDocument.session !== session)) {
      restore();
      return;
    }
    await deliver(text, restore, { skill, reference, submitted, ...context });
  };
  /**
   * Route and send one message; `restore` puts it back if it never left. A
   * message invoking a skill skips routing: the skill, not the classifier,
   * says what kind of work it is, and it runs on the model the writer chose.
   * So does one sent in a mode the panel already knows, such as an interview.
   */
  const deliver = async (text: string, restore: () => void,
    { skill = null, mode, attached, reads, reference, submitted }: {
      submitted?: number;
      reference?: typeof quote;
      skill?: string | null; mode?: ResponseMode; attached?: AttachedContext[]; reads?: ContextRead[];
    } = {}) => {
    const editor = agent.editor;
    const session = editor?.storage.scratchDocument.session;
    const start = submitted ?? performance.now();
    setSending(true);
    try {
      const report = search.needsReportCheck(text) ? await search.allowFollowUp() : undefined;
      if (report === false) {
        restore();
        return false;
      }
      const limits = excludesWeb(text) || report?.noWeb ? { noWeb: true } : {};
      if (!editor) {
        const sent = await agent.send(text, undefined, "coedit", { attached, reads, ...limits });
        if (!sent) restore();
        return sent;
      }
      agent.prepareCompanionMessage();
      const continuation = !skill && !mode && !reference && !!stoppedReply &&
        /^continue(?: from where you stopped)?[.! ]*$/i.test(text.trim());
      if (continuation) {
        mode = "discuss";
        reference = { text: stoppedReply.text.slice(-4000), item: stoppedReply.id, picked: true };
      }
      const toneFollowUp = !skill && !mode && (reference || lastItem?.type === "text") &&
        /^(?:(?:make (?:that|it)|a (?:little|bit)|try) )*(?:less formal|more formal|shorter|warmer|friendlier|more direct|punchier|less wordy|more casual)[.!? ]*$/i.test(text.trim());
      const revisePrevious = !!toneFollowUp && !reference;
      if (toneFollowUp) {
        mode = "suggest";
        if (!reference && lastItem?.type === "text") reference = { text: lastItem.text, item: lastItem.id, picked: true };
      }
      // Only the opt-in Gemini shortcut changes models for short replies.
      const quickReply = !skill && !attached?.length && !reads?.length &&
        (provider !== "antigravity" || agent.quickReplies?.enabled) &&
        (toneFollowUp || (!reference && !mode && quickWordingTurn(text)));
      const plainReply = quickReply || provider === "antigravity" && !skill && !attached?.length &&
        (mode === "suggest" || continuation || (!mode && conversationalTurn(text) &&
          !/\b(?:search|research|sources?|table|compare|options|diagram|interactive|show|list|map|form)\b/i.test(text)));
      if (plainReply && !mode && provider !== "chatgpt") mode = "discuss";
      const decision = codexReady && provider === "chatgpt" && !skill && !mode
        ? chatDecision(text) ?? await classifyWithBudget(editor, text, conversation.items)
        : null;
      // The note changed while routing: this message was never meant for the new one.
      if (editor.isDestroyed || editor.storage.scratchDocument.session !== session) {
        restore();
        return false;
      }
      if (import.meta.env.DEV && scroll.current) {
        timing.current?.cancel();
        timing.current = watchReply(scroll.current, conversation, start);
      }
      const prompt = quickReply
        ? quickReplyPrompt(editor, text, reference?.text, revisePrevious)
        : inlineAgentPrompt(editor, text, mode ?? confidentIntent(decision), reference?.text, continuation);
      const sent = await agent.send(prompt, undefined, "coedit",
        { route: decision?.route, openRequest: mode === "suggest" || mode === "discuss" ? false : leavesRequestOpen(decision),
          ...(plainReply && { plainReply }), ...(quickReply && { quickReply }), ...limits, ...(skill ? { skill } : {}), attached, reads });
      if (!sent) {
        timing.current?.cancel();
        timing.current = undefined;
        restore();
      }
      return sent;
    } finally {
      setSending(false);
    }
  };
  function pauseQueue(noteId?: string) {
    setQueue(previous => previous.map(item => item.noteId === noteId ? { ...item, paused: true } : item));
  }
  // Only drain in the same conversation, document and access scope. A paused
  // entry must go back through the composer for review before it can run.
  useEffect(() => {
    if (!queue.length) return;
    // A report can start the first conversation. Bind the waiting messages to
    // that session only after its checked turn has made it to durable storage.
    const startsHere = lastItem?.type === "text" && lastItem.researchId && lastItem.researchId === search.savedId;
    const paused = (entry: (typeof queue)[number]) => entry.scope !== queueScope || (!search.busy && (
      search.interrupted || !!conversation.cancelled || !!conversation.error || !conversation.items.length ||
      (entry.sessionId !== conversation.sessionId && (entry.sessionId != null || !startsHere))
    ));
    if (queue.some(entry => !entry.paused && paused(entry))) {
      setQueue(previous => previous.map(entry => paused(entry) ? { ...entry, paused: true } : entry));
      return;
    }
    if (!search.busy && startsHere && conversation.sessionId && queued.some(item => !item.paused && !item.sessionId)) {
      setQueue(previous => previous.map(item => !item.paused && !item.sessionId ? { ...item, sessionId: conversation.sessionId } : item));
      return;
    }
    const next = queued[0];
    if (!next || next.paused || running || sending || waiting || reason || !visible || hasReport || dispatching.current) return;
    dispatching.current = true;
    setQueue(previous => previous.filter(entry => entry.key !== next.key));
    const investigation = search.submit(next.text, [], next.options);
    const finish = (completed: boolean) => {
      dispatching.current = false;
      setQueue(previous => completed ? [...previous] : [
        { ...next, paused: true },
        ...previous.map(item => item.noteId === next.noteId ? { ...item, paused: true } : item),
      ]);
    };
    if (investigation) void investigation.then(outcome => finish(outcome === "completed"), () => finish(false));
    else void deliver(next.text, () => {}).then(finish, () => finish(false));
  }, [queue, queueScope, search.busy, search.interrupted, search.savedId, conversation.sessionId, running, sending, waiting, reason, visible, hasReport, conversation.cancelled, conversation.error, conversation.items.length]);
  // A suggestion goes out as its own message and leaves a half-written draft alone.
  // A background check-in gives way to a suggestion click just as it does to a typed message.
  const sendSuggestion = !reason && !sending && !writerRun && !waiting
    ? (message: string) => { void deliver(message, () => {}); }
    : null;
  const lastReplyTurnIndex = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].items.some((item) => item.type !== "trace" && item.type !== "activity")) return i;
    }
    return turns.length - 1;
  }, [turns]);
  const selectionRange = selectionSummary?.range;
  const pointer = agent.writingTarget ?? (hasRunSelection && !search.busy ? selectionRange : undefined);
  // An edit or a review goes to the main agent in a mode it already knows;
  // the rest are read-only offers. With a highlight, each works on it, not on
  // the passage around the cursor; without one, on the whole note.
  const actionsFor = (definitions: ActionDefinition[], focus?: { from: number; to: number }): AgentAction[] =>
    definitions.map(({ kind, doing, ...action }) => ({
      ...action, onSelect: () => {
        setAsked(doing);
        setDropped(null);
        if (!isAgentRequest(kind)) {
          void agent.requestWritingHelp(kind, focus ? { focus } : { whole: true });
          return;
        }
        const editor = agent.editor;
        if (editor && currentNote && FACT_CHECKED.has(kind)) {
          const { doc } = editor.state;
          const before = doc.textBetween(0, doc.content.size, "\n");
          factWatch.current = {
            noteId: currentNote.id, before, started: false,
            edited: focus ? doc.textBetween(focus.from, focus.to, "\n") : before,
            keep: focus ? noteMap(doc, editor.storage.scratchDocument.title, focus).keep : [],
          };
        }
        void deliver(AGENT_REQUESTS[kind].request, () => {}, { mode: AGENT_REQUESTS[kind].mode });
      },
    }));
  const selectionActions = selectionRange && !reason ? actionsFor(SELECTION_ACTIONS, selectionRange) : [];
  // Local research, source capture and local checks work without a hosted account.
  if (canCheck && selectionRange)
    selectionActions.unshift(
      { label: "Research", title: "Research this selection", icon: SearchIcon, onSelect: () => startReport("research") },
      { label: "Develop", title: "Develop this idea", icon: FileDescriptionIcon, onSelect: () => startReport("develop") },
    );
  const passage = selectionRange && currentNote && !projectFile && !standalone ? () => {
    const editor = agent.editor;
    if (!editor || editor.isDestroyed || editor.storage.scratchDocument.noteId !== currentNote.id) return null;
    const range = attachedRange(editor);
    if (!range || range.from !== selectionRange.from || range.to !== selectionRange.to) return null;
    const { doc } = editor.state;
    const claim = doc.textBetween(range.from, range.to, "\n");
    // A slice within one marked text node invents opening and closing delimiters.
    const first = doc.nodeAt(range.from);
    const length = range.to - range.from;
    const withinText = first?.isText && length < first.nodeSize && doc.resolve(range.from).textOffset + length <= first.nodeSize;
    return {
      sourceId: currentNote.id,
      claim,
      quote: withinText ? claim : serializeSelection(editor, range),
    };
  } : null;
  if (notesFolder && passage) selectionActions.push({ label: "Track this hypothesis", title: "Track this hypothesis",
    icon: BookIcon, onSelect: () => tracker.current?.track() });
  const noteActions = actionsFor(NOTE_ACTIONS);
  // Where the agent's attention is: the passage a run was sent with, or the
  // highlight the writer asked about.
  const workTarget = selectionSummary ?? (agent.companionRequested ? selection : null);
  const workRange = workTarget?.range;
  const showWorkTarget = useCallback(() => {
    if (agent.editor && workRange) scrollPositionIntoView(agent.editor, workRange.from);
  }, [agent.editor, workRange]);
  const presence = agentPresence(agent, sending);
  const suggestion = preparing || search.busy ? null : agent.writingSuggestion;
  const navigate = (direction: number) => {
    const next =
      reviewIndex < 0
        ? direction > 0
          ? 0
          : changes.length - 1
        : (reviewIndex + direction + changes.length) % changes.length;
    setReviewIndex(next);
    agent.editor?.commands.scrollToAgentChange(changes[next].id);
  };
  const traceLookup = useCallback((offerId: string) => {
    for (let idx = conversation.items.length - 1; idx >= 0; idx--) {
      const item = conversation.items[idx];
      if (item.type === "trace" && (item.offerId === offerId || item.id === offerId))
        return surfaceFromRecord(item);
    }
    return null;
  }, [conversation.items]);
  const offer = preparing || search.busy ? null : agent.writingOffer;
  useEffect(() => {
    if (!visible || contextOpen || offer?.prepared.requested !== "challenge") return;
    // Selection actions can leave keyboard focus in the note or on the WebView body.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      const target = event.target;
      if (target !== document.body && !(target instanceof Element && target.closest(".ProseMirror, .agent-panel button"))) return;
      event.preventDefault();
      event.stopPropagation();
      agent.dismissWritingSuggestion();
    };
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [visible, contextOpen, offer, agent.dismissWritingSuggestion]);
  const offerControls: WritingOfferControls | null = offer ? {
    id: offer.id, offer: offer.prepared, stale: offer.stale,
    busy: writerRun || agent.companionRequested || sending || waiting || !!reason,
    draft: agent.writingOfferDraft, onDraftChange: agent.setWritingOfferDraft,
    onAccept: agent.acceptWritingOffer,
    onAnswer: (answer) => { void agent.requestWritingHelp("question", { answer }); },
    onShow: agent.showWritingOffer,
    onHighlight: agent.highlightWritingOffer,
    map: { open: !!agent.argumentMap, active: agent.argumentMap?.active ?? null,
      playing: !!agent.argumentMap?.playing, onPlay: agent.playArgumentMap, onToggle: agent.toggleArgumentMap,
      onFocus: agent.focusArgumentStep,
      onConfirm: agent.confirmArgumentStep,
      onCheckSource: (step) => { void agent.requestWritingHelp("evidence", { step }); },
      onRealign: (step, correction) => { void agent.requestWritingHelp("realign", { answer: correction, step }); } },
    onDismiss: agent.dismissWritingSuggestion,
    onAddToChat: () => {
      if (!currentNote) return;
      const context = writingOfferChatText(offer.prepared, agent.writingOfferDraft);
      setDrafts((previous) => ({ ...previous, [currentNote.id]: previous[currentNote.id]?.trim()
        ? `${previous[currentNote.id]}\n\n${context}` : context }));
      composer.current?.focus({ preventScroll: true });
    },
  } : null;
  return (
    <aside
      className={`agent-panel ${visible ? "agent-panel-open" : ""}`}
      style={{ width: visible ? agent.width : 0 }}
      aria-label="Agent"
      aria-hidden={!visible}
      inert={!visible}
    >
      {visible && <ResizeHandle />}
      {visible && agent.editor && pointer && (
        <WritingCompanionPointer
          key="writing-companion-pointer"
          editor={agent.editor} range={pointer} kind={agent.writingFocus ?? "clarity"}
          preparedOffer={offer && !offer.stale ? offer.prepared : null}
          originRef={home} replayTrigger={pointerReplay + agent.writingOfferReplay}
          followTarget={agent.argumentMap && offer && !offer.stale
            ? mapStepBlock(agent.editor.state.doc, offer.prepared, agent.argumentMap.active) : null} />
      )}
      {visible && agent.editor && offer && !offer.stale && agent.argumentMap && (
        <ArgumentMapOverlay editor={agent.editor} trace={offer.prepared.offer.trace}
          map={argumentMapFor(offer.prepared, agent.argumentMap.active)}
          onSelect={agent.focusArgumentStep} />
      )}
      <div className="agent-panel-inner" style={{ width: agent.width }}>
        <header className="agent-panel-header">
          {/* Where the writing pointer starts when it travels to a passage. */}
          <span ref={home} className="shrink-0" aria-hidden="true"><AgentFace looking={!!pointer} /></span>
          {hasReport ? <div className="research-heading">
            <SearchIcon className="size-4" />
            <span>Report</span>
            <small title={contextTitle}>{contextTitle}</small>
          </div> : <>
          <ModelPicker
            ready={anyReady}
            disabled={running}
            modelsLoading={agent.modelsLoading}
            model={agent.model}
            models={agent.models}
            onSelectModel={agent.setModel}
            effort={agent.effort ?? ""}
            efforts={agent.efforts ?? []}
            onSelectEffort={agent.setEffort}
            priorityMode={!!agent.priorityMode}
            supportsPriority={!!agent.supportsPriority}
            priorityDescription={agent.priorityDescription ?? null}
            onTogglePriority={agent.setPriorityMode}
            quickReplies={agent.quickReplies}
            onToggleQuickReplies={agent.setQuickReplies}
            fastEditor={fastEditorLabel ? { enabled: agent.fastEditorHandoff, label: fastEditorLabel } : null}
            onToggleFastEditor={agent.setFastEditorHandoff}
          />
          <Tooltip content="Your context (⌘⇧J)">
            <IconButton
              tabIndex={0}
              aria-label="Browse your context"
              aria-keyshortcuts="Meta+Shift+J"
              disabled={!currentNote}
              onClick={() => setContextOpen(true)}
            >
              <SearchIcon className="w-4 h-4" />
            </IconButton>
          </Tooltip>
          <DropdownMenu.Root>
            <Tooltip content="Earlier conversations">
              <DropdownMenu.Trigger asChild>
                <IconButton
                  tabIndex={0}
                  aria-label="Earlier conversations"
                  disabled={running || (!agent.history.length && !ideaDocument)}
                >
                  <HistoryIcon className="w-4 h-4" />
                </IconButton>
              </DropdownMenu.Trigger>
            </Tooltip>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="agent-panel-history"
                sideOffset={5}
                align="end"
              >
                <DropdownMenu.Label className="agent-panel-history-label">
                  Conversations about this note
                </DropdownMenu.Label>
                {ideaDocument && <DropdownMenu.Item className="agent-panel-history-item" onSelect={() => setReportId("")}>
                  Reports for this document
                </DropdownMenu.Item>}
                {agent.history.map((entry) => (
                  <DropdownMenu.Item
                    key={entry.id}
                    className="agent-panel-history-item"
                    data-current={entry.id === conversation.sessionId || undefined}
                    onSelect={() => void agent.openConversation(entry.id)}
                  >
                    <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                    <span className="shrink-0 text-xs text-text-muted">
                      {formatDate(entry.updatedAt / 1000)}
                    </span>
                    <CheckIcon className="agent-panel-history-check w-3.5 h-3.5" />
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
          <Tooltip content="New conversation">
            <IconButton
              tabIndex={0}
              aria-label="New conversation"
              disabled={running || !currentNote}
              onClick={agent.newConversation}
            >
              <PlusIcon className="w-4 h-4" />
            </IconButton>
          </Tooltip>
          </>}
          <IconButton
            tabIndex={0}
            title="Close agent panel"
            aria-label="Close agent panel"
            onClick={agent.close}
          >
            <XIcon className="w-4 h-4" />
          </IconButton>
        </header>
        {contextOpen && agent.workspaceProfile && (
          <ContextCenter
            profile={agent.workspaceProfile}
            note={currentNote}
            onClose={() => setContextOpen(false)}
            onSend={(message, attached, reads) => deliver(message, () => {}, { attached, reads })}
            // A background check-in gives way to a message, as it does from the composer.
            blocked={reason ?? (running && !agent.companionChecking ? "The agent is working on something. Wait for it, or pause it." : null)}
            onManage={onManageServers ? () => { setContextOpen(false); onManageServers(); } : undefined}
          />
        )}
        {!hasReport && <div className="agent-panel-context">
          <span className="truncate font-medium text-text" title={contextTitle}>
            {contextTitle || "No note selected"}
          </span>
          <span aria-hidden="true">·</span>
          <span role="status" aria-live="polite" className="min-w-0 truncate">
            {search.busy ? search.phase : !anyReady ? (localReport ? "On this Mac" : "Connect an agent") : presence.label}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2.5 self-center">
          {!search.busy && (agent.coediting || running || agent.canFollowAlong) && (
            <button
              type="button"
              className="agent-panel-link shrink-0"
              disabled={!running && !agent.coediting && !!reason}
              onClick={() => {
                if (agent.coediting || running) void agent.stop();
                else void agent.startCompanion();
              }}
            >
              {agent.coediting || running ? "Pause" : "Write with me"}
            </button>
          )}
          </span>
        </div>}
        {currentNote && !notesFolder && onChooseWorkspace && (
          <p className="mx-4 mb-2 text-xs text-text-muted">
            <button type="button" className="agent-panel-link" onClick={onChooseWorkspace}>Choose a notes folder</button>
            {" "}to check sources and save reports. This file stays where it is.
          </p>
        )}
        {accessNotice && <p className="mx-4 mb-2 text-xs text-text-muted">{accessNotice}</p>}
        {hasReport && ideaDocument ? (
          <ReportPanel key={ideaDocument.noteId} doc={ideaDocument} initialId={reportId}
            chat={search} visible={visible} onClose={() => setReportId(undefined)}
            compose={(options, text) => {
              reportDraft.setOptions(options);
              reportDraft.setMenu(null);
              if (text) setDraft(draft.trim() ? draft + "\n\n" + text : text);
              setReportId(undefined);
              requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }));
            }} />
        ) : <>
        <OpenNoteContext.Provider value={openNote}>
          <TraceLookupContext.Provider value={traceLookup}>
          <TraceReopenContext.Provider value={agent.reopenTrace}>
          <WritingOfferContext.Provider value={offerControls}>
          <div
            ref={scroll}
            onMouseUp={readQuote}
            onKeyUp={readQuote}
            className="agent-panel-messages"
            role="log"
            aria-label="Conversation"
            aria-busy={running}
          >
            <WorkingMemory />
            {!search.busy && !conversation.items.length && !offer && !suggestion && (
              <div className="agent-panel-empty">
                <h2 className="text-sm font-medium">A second pair of eyes.</h2>
                <p className="text-xs leading-relaxed text-text-muted">
                  Ask about the draft, develop an idea, or describe an edit. Use Sources to check a claim.
                </p>
              </div>
            )}
            {turns.map((turn, turnIndex) => (
              <SuggestionContext.Provider key={turn.id} value={turnIndex === lastReplyTurnIndex ? sendSuggestion : null}>
                {replyActivity(turn.items, (item, index) => (
                  // A wrapper that takes no box, so a map step can find the message it came from.
                  <div key={item.id} data-transcript-item={item.id} data-latest={item === lastItem || undefined} className="contents">
                  {item.type === "text" && item.researchId
                    ? search.view(item.researchId, item.text, item.id)
                    : <AgentMessage
                        item={item}
                        active={!search.busy && writerRun && turnIndex === turns.length - 1}
                        streaming={
                          !search.busy && writerRun &&
                          turnIndex === turns.length - 1 &&
                          (item.type === "text"
                            ? conversation.pendingReplies?.has(item.id) ?? index === turn.items.length - 1
                            : item.type === "thinking" && index === turn.items.length - 1)
                        }
                        flowing={flowing && item === lastItem}
                        onContinue={item === stoppedReply && sendSuggestion ? () => sendSuggestion("Continue from where you stopped.") : undefined}
                        pendingQuestionId={pendingQuestion?.id ?? null}
                        onAnswer={answer}
                        onDismissOffer={agent.dismissSkillOffer}
                        onStopSubagent={(runId, workerId) => void agent.stopSubagent(runId, workerId)}
                        onStopAllSubagents={(runId) => void agent.stopAllSubagents(runId)}
                        onDrainSubagents={(runId) => void agent.drainSubagents(runId)}
                        onCleanupSubagents={(runId, swarmId) => void agent.cleanupSubagents(runId, swarmId)}
                      />}
                  </div>
                ))}
                <AgentTurnChanges items={turn.items} changes={turn.changes} turn={turnIndex + 1} />
              </SuggestionContext.Provider>
            ))}
          {visible && notesFolder && <HypothesisCard key={notesFolder} ref={tracker} folder={notesFolder} passage={passage} send={sendSuggestion} />}
          {visible && offerControls && !offerInTranscript && <WritingOfferCard {...offerControls} />}
          {!offer && suggestion && (
            <section className="agent-panel-observation" aria-label="Suggestion for your writing">
              <p>{suggestion.applied ? `I changed this: ${suggestion.text}` : suggestion.text}</p>
              <div>
                {suggestion.applied && <button type="button" onClick={agent.undoAppliedSuggestion}>Undo</button>}
                {agent.editor && agent.writingTarget && (
                  <button type="button" onClick={() => {
                    // Settle the viewport before the cursor starts its gesture.
                    scrollPositionIntoView(agent.editor!, agent.writingTarget!.from + 1, "instant");
                    setPointerReplay((value) => value + 1);
                  }}>Show passage</button>
                )}
                {!suggestion.applied && <button type="button" disabled={!sendSuggestion} onClick={() => {
                  // Goes straight to the agent; the draft in the composer is left alone.
                  sendSuggestion?.(`Let's explore this suggestion: ${suggestion.text}\n\nOffer ideas or wording without editing the note.`);
                  agent.dismissWritingSuggestion();
                }}>Explore this</button>}
                <button type="button" onClick={agent.dismissWritingSuggestion}>{suggestion.applied ? "Keep" : "Dismiss suggestion"}</button>
              </div>
            </section>
          )}
          {dropped && dropped.noteId === currentNote?.id && !running && (
            <section className="agent-panel-observation" role="status" aria-label="What the edit dropped">
              <p>That edit dropped {dropped.facts.join(", ")} from the note.</p>
              <div>
                <button type="button" disabled={sending || !!reason} onClick={() => {
                  setDropped(null);
                  void deliver(`Put back what your last edit dropped: ${dropped.facts.join(", ")}. Keep the rest of that edit.`, () => {});
                }}>Put them back</button>
                <button type="button" onClick={() => setDropped(null)}>Keep the edit</button>
              </div>
            </section>
          )}
          {search.status}
          {!search.busy && workingPhase && (
            <AgentWorking
              state={agent.companionChecking ? "reading" : stalled ? "thinking" : presence.state}
              label={asked && (sending || agent.companionRequested) ? asked
                : stalled && !agent.companionChecking ? "Thinking" : presence.label}
              since={workStart}
              leaving={workingPhase === "leaving"}
              target={workRange ? { name: workTarget?.section ?? "your highlight", onShow: showWorkTarget } : null}
            />
          )}
          {conversation.cancelled && !stoppedReply && (
            <p className="text-xs text-text-muted">
              Paused. You can undo any changes in the note.
            </p>
          )}
          {conversation.computerUnavailable && (
            <details className="agent-panel-computer-notice">
              <summary>Computer access unavailable</summary>
              <p className="text-xs text-text-muted leading-relaxed">
                Chat and note editing are still available. {conversation.computerUnavailable.message}
              </p>
              <ComputerPermissions permissions={conversation.computerUnavailable.permissions} />
            </details>
          )}
          {conversation.error && (
            <section role="alert" className="agent-panel-error">
              <div className="flex items-center gap-2 text-xs font-medium">
                {provider === "antigravity" ? (
                  <>
                    <AntigravityIcon className="w-4 h-4 text-[#4f7cff] dark:text-[#7aa2ff]" />
                    Antigravity
                  </>
                ) : provider === "engineroom" ? (
                  <>
                    <EngineRoomIcon className="w-4 h-4 text-[#7c3aed] dark:text-[#a78bfa]" />
                    Engine Room
                  </>
                ) : (
                  <>
                    <ChatGPTIcon className="w-4 h-4" />
                    ChatGPT
                  </>
                )}
              </div>
              <h3 className="text-sm font-medium">
                {
                  {
                    auth: "Sign in again to continue",
                    usage_limit: "Usage limit reached",
                    not_eligible: "ChatGPT plan not eligible",
                    writing_review: "Writing check interrupted",
                    other: "Something went wrong",
                  }[conversation.error.kind]
                }
              </h3>
              <p className="text-xs text-text-muted leading-relaxed">
                {conversation.error.message}
              </p>
              {conversation.error.kind === "writing_review" ? (
                <button type="button" className="agent-panel-link" disabled={!!reason || running || agent.companionChecking} onClick={() => void agent.startCompanion()}>
                  Retry writing check
                </button>
              ) : conversation.error.kind === "usage_limit" ? (
                <ManageUsage primary />
              ) : conversation.error.kind === "auth" ? (
                provider === "antigravity" ? (
                  <AntigravitySignIn />
                ) : provider === "engineroom" ? (
                  <EngineRoomSignIn />
                ) : (
                  <ContinueWithChatGPT />
                )
              ) : conversation.error.kind === "not_eligible" ? (
                <button type="button" className="agent-panel-link" onClick={() => { void agent.refreshStatus(); }}>
                  Check account again
                </button>
              ) : (
                <p className="text-xs text-text-muted">Send another message to try again.</p>
              )}
            </section>
          )}
          <PlanNotice />
          </div>
          {behind && <button type="button" className="agent-panel-link jump-latest" onClick={latest}>Jump to latest</button>}
          </WritingOfferContext.Provider>
          </TraceReopenContext.Provider>
          </TraceLookupContext.Provider>
        </OpenNoteContext.Provider>
        {changes.length > 0 && (
          <div className="agent-panel-review" aria-label="Review external changes">
            <span className="mr-auto font-medium">
              {changes.length} external {changes.length === 1 ? "change" : "changes"}
            </span>
            <IconButton
              tabIndex={0}
              title="Previous change"
              aria-label="Previous change"
              onClick={() => navigate(-1)}
            >
              <ArrowUpIcon className="w-3.5 h-3.5" />
            </IconButton>
            <IconButton
              tabIndex={0}
              title="Next change"
              aria-label="Next change"
              onClick={() => navigate(1)}
            >
              <ArrowDownIcon className="w-3.5 h-3.5" />
            </IconButton>
            <button
              type="button"
              className="agent-panel-link"
              onClick={() => agent.editor?.commands.rejectAllAgentChanges()}
            >
              Reject all
            </button>
            <button
              type="button"
              className="agent-panel-primary"
              onClick={() => agent.editor?.commands.acceptAllAgentChanges()}
            >
              Accept all
            </button>
          </div>
        )}
        <div className="agent-panel-composer">
          {queued.length > 0 && <div className="reply-queue">
            {queued.map(entry => <div className="reply-stopped" key={entry.key}>
              <span className="truncate">{entry.paused ? "Paused" : "Queued"} · {entry.text}</span>
              <button type="button" className="agent-panel-link" disabled={!!draft.trim()} onClick={() => {
                setDraft(entry.text);
                reportDraft.setOptions(entry.options);
                setQueue(previous => previous.filter(item => item.key !== entry.key));
                composer.current?.focus();
              }}>Edit</button>
              <button type="button" className="agent-panel-link" onClick={() =>
                setQueue(previous => previous.filter(item => item.key !== entry.key))}>Remove</button>
            </div>)}
          </div>}
          {quote && !writerRun && !waiting && <div className="reply-stopped">
            <span className="truncate">“{quote.text}”</span>
            {quote.picked ? <button type="button" className="agent-panel-link" onClick={() => setQuote(undefined)}>Remove quote</button>
              : <button type="button" className="agent-panel-link" onClick={() => {
                setQuote({ ...quote, picked: true });
                composer.current?.focus();
              }}>Quote in chat</button>}
          </div>}
          {showChatGptSignIn && (
            <div className="mb-3 space-y-2">
              <p className="text-xs text-text-muted leading-relaxed">
                Sign in with ChatGPT to use Codex in ChatGSD. Your plan's Codex usage limits apply.
              </p>
              <ContinueWithChatGPT />
            </div>
          )}
          {!search.busy && reason && !showChatGptSignIn && (
            <p
              className="mb-2 flex items-center gap-2 text-xs text-text-muted"
              role="status"
            >
              {(agent.statusLoading || agent.modelsLoading) && (
                <SpinnerIcon className="w-3.5 h-3.5 animate-spin shrink-0" />
              )}
              {reason}
            </p>
          )}
          {((!anyReady &&
            (agent.statusError ||
              status?.status === "error" ||
              (!status && !agent.statusLoading))) ||
            agent.modelsError) && (
            <button
              type="button"
              className="agent-panel-link mb-2"
              onClick={() => {
                // Signed in but the model list failed: retry that request,
                // since a status refresh leaves readiness unchanged.
                if (anyReady && agent.modelsError)
                  agent.reloadModels();
                else {
                  void agent.refreshStatus();
                  if (agent.antigravityEnabled) void agent.refreshAntigravityStatus?.();
                  void agent.refreshEngineRoomStatus();
                }
              }}
            >
              Try again
            </button>
          )}
          {/* Work on the whole note; a highlight or reference brings its own focus instead. */}
          {!conversation.items.length && !writerRun && !reportDraft.menu && !requestedReport && !waiting && !draft && !mention.mentions.length && !offer && !reason && !selectionSummary && (
            <>
              {!agent.writingStarters.length && <AgentActions actions={noteActions} label="Work on the whole note"
                busy={sending || (running && !agent.companionChecking)} />}
              {/* Once the agent has read the note, a couple of its own next moves for it. */}
              {agent.writingStarters.length > 0 && (
                <div className="agent-panel-starters" aria-label="Suggested for this note">
                  {agent.writingStarters.slice(0, SUGGESTED_MOVES).map((starter) => (
                    <button type="button" key={starter} disabled={sending || (running && !agent.companionChecking)}
                      onClick={() => { void deliver(starter, () => {}); }}>{starter}</button>
                  ))}
                </div>
              )}
            </>
          )}
          {ideaDocument && !waiting && <ChatSources key={ideaDocument.noteId} doc={ideaDocument} draft={reportDraft}
            question={draft} disabled={sending} selection={!!selectionSummary} references={mention.mentions.length}
            onHistory={() => { reportDraft.setMenu(null); setReportId(""); }} />}
          <div className="agent-panel-input-wrap" data-holding={selectionSummary || mention.mentions.length ? "" : undefined}>
            {typedSkill !== null && (
              <SkillMenu
                id={skillListId}
                skills={skillMatches}
                query={typedSkill}
                active={highlightedSkill}
                empty={skills?.some((skill) => skill.enabled)
                  ? `No skill matches /${typedSkill}`
                  : "No skills are on. Add or turn one on in Settings → Skills."}
                onHighlight={setSkillIndex}
                onPick={pickSkill}
              />
            )}
            {mention.trigger !== null && (
              <MentionMenu
                id={mentionListId}
                query={mention.trigger.query}
                matches={mention.matches}
                active={mention.highlighted}
                searching={mention.searching}
                onHighlight={mention.highlight}
                onPick={mention.pick}
              />
            )}
            {selectionSummary && (
              <SelectionCard
                summary={selectionSummary}
                running={writerRun}
                onReveal={revealSelection}
                onClear={clearSelection}
                actions={selectionActions}
                busy={sending || agent.companionRequested || writerRun}
                compact={!!draft.trim()}
              />
            )}
            <MentionPills mentions={mention.mentions} onOpen={openReference} onRemove={mention.remove} />
            <textarea
              ref={composer}
              rows={selectionSummary || mention.mentions.length ? 2 : 3}
              aria-label="Message agent"
              aria-haspopup="listbox"
              aria-autocomplete="list"
              aria-controls={skillMenuOpen ? skillListId : mentionMenuOpen ? mentionListId : undefined}
              aria-activedescendant={skillMenuOpen && skillMatches.length
                ? skillOptionId(skillListId, highlightedSkill)
                : mentionMenuOpen && mention.matches.length
                  ? mentionOptionId(mentionListId, mention.highlighted)
                  : undefined}
              placeholder={
                pendingQuestion
                  ? "Type your answer…"
                  : steering
                    ? "Steer the agent…"
                    : queuing ? "Queue a follow-up…" : selectionSummary
                      ? "Ask about this passage…"
                      : mention.mentions.length
                        ? (mention.mentions.length === 1 ? "Ask about this reference…" : "Ask about these references…")
                        : "Ask or describe an edit…"
              }
              value={draft}
              readOnly={!currentNote}
              onFocus={() => agent.prepareReply?.()}
              onChange={(event) => {
                if (!draft) agent.prepareReply?.();
                setDraft(event.target.value);
                setCaret(event.target.selectionStart);
                setSkillIndex(0);
                setMenusClosed(false);
                mention.typed(event.target.value);
              }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onBlur={() => setMenusClosed(true)}
              onKeyDown={(event) => {
                const composing = event.nativeEvent.isComposing;
                if (mentionMenuOpen && !composing) {
                  const count = mention.matches.length;
                  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && count) {
                    event.preventDefault();
                    mention.move(event.key === "ArrowDown" ? 1 : -1);
                    return;
                  }
                  if (count && !event.shiftKey && (event.key === "Tab" || event.key === "Enter")) {
                    event.preventDefault();
                    mention.pick(mention.highlighted);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    mention.dismiss();
                    return;
                  }
                }
                if (skillMenuOpen && !event.nativeEvent.isComposing) {
                  const count = skillMatches.length;
                  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && count) {
                    event.preventDefault();
                    setSkillIndex((highlightedSkill + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
                    return;
                  }
                  const name = count ? skillMatches[highlightedSkill].name : null;
                  // Enter on a name typed in full sends it; otherwise Tab and Enter complete it.
                  if (name && !event.shiftKey && (event.key === "Tab" || (event.key === "Enter" && name !== typedSkill))) {
                    event.preventDefault();
                    pickSkill(name);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setMenusClosed(true);
                    return;
                  }
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (offer?.prepared.requested === "challenge") {
                    agent.dismissWritingSuggestion();
                    return;
                  }
                  clearSelection();
                  agent.editor?.commands.focus();
                } else if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="flex items-center justify-between gap-2 px-2.5 pb-2">
              {ideaDocument && !waiting && <SourceButton draft={reportDraft} disabled={sending} />}
              <span className="min-w-0 truncate text-[10px] text-text-muted">
                {skillMenuOpen && skillMatches.length
                  ? "↑↓ to choose · Tab to complete · Esc to close"
                  : mentionMenuOpen && mention.matches.length
                  ? "↑↓ to choose · Tab to reference · Esc to close"
                  : invoked
                  ? `Enter to run /${invoked} · ⇧ Enter for newline`
                  : pendingQuestion
                  ? "Enter to answer · ⇧ Enter for newline"
                  : steering
                    ? draft.trim()
                      ? "Enter to steer · ⇧ Enter for newline"
                      : "Type to steer, or keep editing."
                    : queuing ? "Enter to queue · ⇧ Enter for newline" : running
                      ? "You can keep editing."
                      : "Enter to send · ⇧ Enter for newline"}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                {running && !agent.companionChecking && (
                  <IconButton
                    tabIndex={0}
                    aria-label="Stop agent"
                    title="Stop the agent"
                    onClick={() => {
                      pauseQueue(currentNote?.id);
                      if (search.busy) search.stop();
                      else void agent.stop();
                    }}
                  >
                    <StopIcon className="w-4 h-4" />
                  </IconButton>
                )}
                {(!writerRun || waiting || !!draft.trim()) && (
                  <IconButton
                    tabIndex={0}
                    aria-label={sendLabel}
                    title={sendLabel}
                    disabled={!!reason || sending || !draft.trim()}
                    onClick={() => {
                      void submit();
                    }}
                  >
                    <ArrowUpIcon className="w-4 h-4" />
                  </IconButton>
                )}
              </div>
            </div>
          </div>
          {(() => {
            const globalMode = agent.permissionMode ?? DEFAULT_PERMISSION_MODE;
            const overrideMode = agent.chatPermissionMode ?? null;
            const showPermissionControl = anyReady && provider !== "engineroom";
            const planInfo =
              provider === "antigravity" ? (
                <span>Using Antigravity plan</span>
              ) : provider === "engineroom" ? (
                <span>Using Engine Room</span>
              ) : status?.account?.planUsage ? (
                <>
                  <span>Using ChatGPT plan</span>
                  {agent.supportsPriority && agent.priorityMode && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Priority</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <ManageUsage />
                </>
              ) : null;
            return (
              <div className="agent-panel-composer-meta mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10px] text-text-muted">
                {agent.workspaceProfile?.mcp && <McpServices onManage={onManageServers} />}
                {planInfo}
                {showPermissionControl && (
                  <span className="ml-auto">
                    <PermissionModeOverride
                      provider={provider}
                      globalMode={globalMode}
                      overrideMode={overrideMode}
                      disabled={running || !currentNote}
                      onChange={(mode) => agent.setChatPermissionMode?.(mode)}
                    />
                  </span>
                )}
              </div>
            );
          })()}
        </div>
        </>}
      </div>
    </aside>
  );
}
