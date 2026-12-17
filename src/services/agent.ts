import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { listen } from "@tauri-apps/api/event";
import type { MeetingContext, MeetingRead } from "../lib/agent/moments";

export interface ChatGptAccount {
  email: string;
  planUsage: boolean;
  planNoticeSeen: boolean;
}
export interface AgentStatus {
  status: "ready" | "signed_out" | "error";
  detail: string | null;
  account: ChatGptAccount | null;
}
export interface ServiceTierInfo {
  id: string;
  name: string;
  description: string;
}
export type AgentProvider = "chatgpt" | "antigravity" | "engineroom";
export type PermissionMode = "read_only" | "ask" | "auto" | "full_access";
export interface PermissionModeOption {
  id: PermissionMode;
  label: string;
  shortLabel: string;
  description: string;
  codexSummary: string;
  antigravitySummary: string;
}
export const DEFAULT_PERMISSION_MODE: PermissionMode = "ask";
export const PERMISSION_MODES: readonly PermissionModeOption[] = [
  {
    id: "read_only",
    label: "Read-only",
    shortLabel: "Read-only",
    description: "Disable shell commands and native tools. Tracked note editing still works.",
    codexSummary: "Read-only sandbox, shell disabled",
    antigravitySummary: "Default mode, native tools denied",
  },
  {
    id: "ask",
    label: "Ask before running",
    shortLabel: "Ask",
    description: "Workspace sandbox; asks in ChatGSD before running shell commands or native tools.",
    codexSummary: "Workspace sandbox, approval on request",
    antigravitySummary: "Default mode, prompts before commands",
  },
  {
    id: "auto",
    label: "Auto-approve",
    shortLabel: "Auto",
    description: "Workspace sandbox; approves safe commands automatically.",
    codexSummary: "Workspace sandbox, no command prompts",
    antigravitySummary: "Auto mode, asks only for irreversible actions",
  },
  {
    id: "full_access",
    label: "Full access",
    shortLabel: "Full access",
    description: "Runs commands without sandboxing or confirmation prompts.",
    codexSummary: "Danger full access, no approval prompts",
    antigravitySummary: "Auto mode, all tool requests auto-approved",
  },
] as const;
export function parsePermissionMode(value: unknown): PermissionMode {
  return value === "read_only" || value === "ask" || value === "auto" || value === "full_access"
    ? value
    : DEFAULT_PERMISSION_MODE;
}
export function permissionModeInfo(mode: PermissionMode): PermissionModeOption {
  return PERMISSION_MODES.find((item) => item.id === mode) ?? PERMISSION_MODES[1];
}
export interface ModelInfo {
  id: string;
  label: string;
  provider?: AgentProvider;
  efforts?: string[];
  defaultEffort?: string;
  serviceTiers?: ServiceTierInfo[];
}
export interface AntigravityStatus {
  status: "ready" | "signed_out" | "unavailable" | "error";
  detail: string | null;
  binaryPath: string | null;
}
export interface AntigravityLoginStart {
  authUrl: string | null;
  status: AntigravityStatus | null;
}
export interface AntigravityInstallProgress {
  stage: string;
  detail: string;
  percent: number | null;
}
export type LensLabeller = "vote" | "assisted" | "local";
export const DEFAULT_LENS_LABELLER: LensLabeller = "assisted";
export const parseLensLabeller = (value: string | null | undefined): LensLabeller =>
  value === "vote" || value === "assisted" || value === "local"
    ? value
    : DEFAULT_LENS_LABELLER;
export interface LensModelStatus {
  installed: boolean;
  version: string;
  source: "installed" | "override" | "none";
  archiveBytes: number;
}
export interface LensModelProgress {
  stage: string;
  detail: string;
  percent: number | null;
}
export const isAntigravityModel = (id: string | null | undefined): boolean =>
  typeof id === "string" && id.startsWith("agy:");
export const isEngineRoomModel = (id: string | null | undefined): boolean =>
  typeof id === "string" && id.startsWith("er:");
// Local models belong to Research. Chat, the companion and editing workers use their own catalogues.
export const isPiResearchModel = (id: string | undefined) => !!id?.startsWith("pi-omlx:");
export const isLocalResearchModel = (id: string | undefined) => !!id?.startsWith("omlx:") || isPiResearchModel(id);
export const localResearchId = (id: string) => id.replace(/^(?:pi-)?omlx:/, "");
export async function localResearchModels(scopeToken: string): Promise<ModelInfo[]> {
  const [labels, pi] = await Promise.all([
    invoke<string[]>("agent_local_research_models", { scopeToken }),
    invoke<boolean>("agent_pi_research_available", { scopeToken }).catch(() => false),
  ]);
  return [
    ...labels.map(label => ({ id: "omlx:" + label, label })),
    ...(pi ? labels.map(label => ({ id: "pi-omlx:" + label, label })) : []),
  ];
}
export const modelProvider = (id: string | null | undefined): AgentProvider =>
  isEngineRoomModel(id) ? "engineroom" : isAntigravityModel(id) ? "antigravity" : "chatgpt";
export interface EngineRoomAccount {
  name: string;
  email: string;
}
export interface EngineRoomStatus {
  status: "ready" | "signed_out" | "error";
  /** The gateway signed in to, or the one the next sign-in goes to. */
  serverUrl: string;
  account: EngineRoomAccount | null;
  webSearch: boolean;
  detail: string | null;
}
export interface EngineRoomSignUpChallenge {
  email: string;
  expiresInSeconds: number;
}
export interface RunContext {
  noteId: string;
  noteTitle: string;
  selection: string | null;
  computerAccess?: boolean;
  webAccess?: boolean;
}
export const getWorkspaceProfile = (folder: string) =>
  invoke<import("../lib/agent/workspaceProfile").WorkspaceProfile>("agent_workspace_profile", { folder });
export const onWorkspaceChanged = (handler: () => void) => listen("agent:workspace-changed", handler);

export interface StartRunRequest {
  scopeToken: string;
  investigation?: boolean;
  /** Only the supplied sources, plus public research if explicitly enabled. */
  researchTask?: boolean;
  /** Optional in-memory text for the Pi attachment search tool. */
  piSources?: string[];
  /** Evaluate only the supplied claim and citations in a fresh turn with no tools. */
  citationReview?: boolean;
  /** Background writing check-ins can read the note but cannot edit or use other apps. */
  readOnly?: boolean;
  /** A reply in the current chat, limited to reading the live draft. */
  quickReply?: boolean;
  /** Small, unsaved read_document snapshot at Send. Never part of a prewarm. */
  quickDraft?: string;
  /** Only the immediately preceding completed reply on this unchanged draft. */
  previousReplyRunId?: string;
  /** Local harness permission mode for Codex and Antigravity runs. */
  permissionMode?: PermissionMode;
  model: string | null;
  effort?: string | null;
  serviceTier?: string | null;
  /** Scratch UI block guide, generated from the json-render catalog. */
  uiGuide: string;
  sessionId: string | null;
  prompt: string;
  computerAccess: boolean;
  /** Internet access: the research role and skill offers. */
  webAccess: boolean;
  /** Model for the research role; null runs it on `model`. */
  researchModel: string | null;
  /** The user's brief for the research role; null uses the built-in one. */
  researchBrief: string | null;
  /** The skill the user invoked with `/name`, loaded into the request. */
  skill?: string;
  /** Engine Room model that editing subagents run on; null keeps edits with the planner. */
  fastEditorModel?: string | null;
  context: RunContext;
}
export type AgentErrorKind = "auth" | "usage_limit" | "not_eligible" | "other";
export type ComputerPermission = "accessibility" | "screen_recording";
export interface ComputerUnavailable { message: string; permissions: ComputerPermission[] }
export type SubagentStatus =
  | "spawning"
  | "running"
  | "checking"
  | "draining"
  | "completed"
  | "failed"
  | "stopped"
  | "cleaned_up";
export interface SubagentEvent {
  swarmId: string;
  goal?: string | null;
  workerId: string;
  name: string;
  role: string;
  color?: string;
  canEdit?: boolean;
  section?: string | null;
  model?: string | null;
  status: SubagentStatus;
  activity?: string | null;
  outcome?: string | null;
  output?: string | null;
  steps: number;
  checkedAt?: number | null;
  updatedAt: number;
}
/** One entry on a run's shared swarm board. */
export interface SwarmBoardEntry {
  from: string;
  role: string;
  color?: string;
  kind: "decision" | "handoff" | "question" | "update";
  message: string;
  timestampMs: number;
}
export type AgentEvent =
  | ({ type: "computer_unavailable" } & ComputerUnavailable)
  | { type: "session"; sessionId: string }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "reply_text"; messageId: string; text: string; complete: boolean }
  | { type: "tool_call"; callId: string; name: string; input: unknown }
  | { type: "tool_result"; callId: string; ok: boolean; output: string }
  | { type: "file_change"; callId: string; path: string; edit: FileEdit }
  | ({ type: "skill_offer" } & SkillOffer)
  | ({ type: "subagent" } & SubagentEvent)
  | { type: "swarm_board"; entries: SwarmBoardEntry[] }
  | { type: "done"; stopReason: "completed" | "cancelled" }
  | { type: "error"; kind: AgentErrorKind; message: string };
/** A file an engine changed with its own tools, as it reported the change. */
export type FileEdit =
  | { format: "patch"; kind: "add" | "delete" | "update"; diff: string }
  | { format: "text"; before: string | null; after: string };
export interface AgentEventPayload {
  runId: string;
  seq?: number;
  event: AgentEvent;
}
export interface ToolRequest {
  requestId: string;
  runId: string;
  name: string;
  args: unknown;
}
/** An installed skill: a SKILL.md the user saved for the agent. */
export interface Skill {
  name: string;
  description: string;
  /** The address it was saved from, when it came from the web. */
  source: string | null;
  /** Unix milliseconds; 0 when unknown. */
  installedAt: number;
  enabled: boolean;
  content: string;
  /** Paths of the files saved beside SKILL.md. */
  files: string[];
  /** `sha256:<hex>` of the instructions and files saved; null when added by hand. */
  digest: string | null;
}
/** A skill that was found, not yet saved. */
export interface SkillOffer {
  name: string;
  description: string;
  /** The web address it was found at; null for one read from this Mac. */
  source: string | null;
  /** The file or folder on this Mac it was read from. */
  path?: string | null;
  content: string;
  /** Paths of the text files it brings along. */
  files: string[];
  /** `sha256:<hex>` of the instructions and files offered. */
  digest: string;
  /** More than a lone SKILL.md, so saving reads it again for its files. */
  archive: boolean;
}
/** The skills found in one place, and a line for each that couldn't be read. */
export interface FoundSkills {
  offers: SkillOffer[];
  skipped: string[];
}
export type RegistryView = "all-time" | "trending" | "hot";
/** A skill listed on skills.sh. */
export interface RegistrySkill {
  name: string;
  /** `owner/repo` on GitHub, or the domain of the site that publishes it. */
  source: string;
  installs: number;
  official: boolean;
  /** Its page on skills.sh, which `findSkills` reads it from. */
  url: string;
}
export interface RegistryListing {
  skills: RegistrySkill[];
  hasMore: boolean;
}
export interface ConversationSummary {
  id: string;
  documentId: string;
  title: string;
  /** Unix milliseconds. */
  createdAt: number;
  updatedAt: number;
}

export type InlineIntent = "discuss" | "suggest" | "edit" | "research" | "clarify";
export type ModelRoute = "fast" | "deep";
export interface InlineDecision { intent: InlineIntent; confidence: number; route: ModelRoute }
export interface InlineContext {
  title: string;
  selection: string;
  before: string;
  after: string;
  message: string;
  history: Array<{ role: string; text: string }>;
}
export const classifyInlineContext = (context: InlineContext) =>
  invoke<InlineDecision>("agent_classify_inline", { context });

export interface MemoryEntry {
  key: string;
  /** insight: what an argument trace learned, recorded by the app as the agent's reading. */
  kind: "assignment" | "thought" | "choice" | "insight";
  status: "open" | "waiting" | "done";
  summary: string;
  quote: string | null;
  next: string | null;
}
export interface NoteMemory { documentId: string; revision: number; entries: MemoryEntry[] }
export const getNoteMemory = (folder: string, noteId: string, email: string) =>
  invoke<NoteMemory>("agent_note_memory", { folder, noteId, email });
export const returnThought = (folder: string, documentId: string, email: string, revision: number, key: string, result: string) =>
  invoke<void>("agent_return_thought", { folder, documentId, email, revision, key, result });
export const observeWording = (folder: string, documentId: string, email: string,
  observation: { kept: string; proposed: string; restored: boolean }) =>
  invoke<void>("agent_observe_wording", { folder, documentId, email, ...observation });
/** What an argument trace leaves in memory: the writer's meaning at a step, its updated quote, or what the trace learned. */
export type TraceMemory =
  | { kind: "meaning"; key?: string; quote: string; meant: string; read_as: string }
  | { kind: "reanchor"; key: string; quote: string }
  | { kind: "insight"; quote: string | null; outcome: string; learned: string };
export const recordTraceMemory = (folder: string, documentId: string, email: string, record: TraceMemory) =>
  invoke<void>("agent_record_trace_memory", { folder, documentId, email, record });
/** Starts a saved conversation for a note, returning its session ID. */
export const beginConversation = (noteId: string, title: string, reportScope?: string) =>
  invoke<string>("agent_begin_conversation", { noteId, title, reportScope });
export const forgetMemory = (folder: string, documentId: string, email: string, revision: number, key: string) =>
  invoke<void>("agent_forget_memory", { folder, documentId, email, revision, key });

export interface WritingReviewContext {
  noteId?: string;
  folder?: string;
  title: string;
  passage: string;
  paragraphCount: number;
  recent: string[];
  dismissed: string[];
  /** Also ask whether the user's edit lets an earlier edit request continue. */
  openRequest?: boolean;
}
/** `continue` runs the request, `done` closes it, `open` leaves it waiting. */
export type RequestState = "continue" | "open" | "done";
export type WritingFocus = "clarity" | "evidence" | "development";
export type WritingScores = Record<WritingFocus, number>;
export const reviewWriting = (context: WritingReviewContext) =>
  invoke<{ revisit?: boolean; focus: WritingFocus | null; anchor: number | null; route: ModelRoute; request?: RequestState | null; scores?: WritingScores }>("agent_review_writing", { context });

/** The decision model's read of a meeting: what kind it is, and where it says something that matters. */
export const readMeeting = (meeting: MeetingContext) => invoke<MeetingRead>("agent_read_meeting", { meeting });

export const getStatus = (refresh = true) => invoke<AgentStatus>("agent_status", { refresh });
export const getAntigravityStatus = () => invoke<AntigravityStatus>("antigravity_status");
export const antigravityInstall = () => invoke<AntigravityStatus>("antigravity_install");
export const antigravitySignIn = () => invoke<AntigravityLoginStart>("antigravity_sign_in");
export const antigravitySignInComplete = (code: string) =>
  invoke<AntigravityStatus>("antigravity_sign_in_complete", { code });
export const antigravitySignInCancel = () => invoke<void>("antigravity_sign_in_cancel");
export const antigravityShutdown = () => invoke<void>("antigravity_shutdown");
export const onAntigravityInstallProgress = (
  handler: (progress: AntigravityInstallProgress) => void,
) =>
  listen<AntigravityInstallProgress>("antigravity:install-progress", ({ payload }) =>
    handler(payload),
  );
export const getLensModelStatus = () => invoke<LensModelStatus>("lens_model_status");
export const installLensModel = () => invoke<LensModelStatus>("lens_model_install");
export const removeLensModel = () => invoke<LensModelStatus>("lens_model_remove");
export const onLensModelProgress = (
  handler: (progress: LensModelProgress) => void,
) =>
  listen<LensModelProgress>("lens:model-progress", ({ payload }) =>
    handler(payload),
  );
export const setupComputerPermissions = (permission: ComputerPermission) =>
  invoke<string>("agent_computer_permissions", { permission });
export const listModels = (includeAntigravity = false, includeEngineroom = false) =>
  invoke<ModelInfo[]>("agent_list_models", { includeAntigravity, includeEngineroom });
/** Opens a blank, single-use Codex thread. No note or composer text. */
export const prepareReply = (scopeToken: string, model: string) =>
  invoke<void>("agent_prepare_reply", { scopeToken, model });
/** `refresh` asks the gateway for the account and its capabilities; otherwise the saved session answers. */
export const getEngineRoomStatus = (refresh = false) =>
  invoke<EngineRoomStatus>("engineroom_status", { refresh });
export const engineRoomSignIn = (email: string, password: string, serverUrl: string | null = null) =>
  invoke<EngineRoomStatus>("engineroom_sign_in", { email, password, serverUrl });
/** Emails a verification code; `engineRoomSignUpVerify` finishes the account with it. */
export const engineRoomSignUpStart = (
  name: string,
  email: string,
  password: string,
  inviteCode: string | null = null,
  serverUrl: string | null = null,
) => invoke<EngineRoomSignUpChallenge>("engineroom_sign_up_start", { name, email, password, inviteCode, serverUrl });
export const engineRoomSignUpVerify = (email: string, code: string, serverUrl: string | null = null) =>
  invoke<EngineRoomStatus>("engineroom_sign_up_verify", { email, code, serverUrl });
export const engineRoomSignOut = () => invoke<EngineRoomStatus>("engineroom_sign_out");
export const onEngineRoomSessionChanged = (
  handler: (status: EngineRoomStatus) => void,
) =>
  listen<EngineRoomStatus>("engineroom:session-changed", ({ payload }) =>
    handler(payload),
  );
export const startRun = (request: StartRunRequest) =>
  invoke<{ runId: string }>("agent_start_run", { request });
/** Hands the working agent a message without stopping it. */
export const steerRun = (runId: string, text: string) =>
  invoke<void>("agent_steer_run", { runId, text });
export const cancelRun = (runId: string) =>
  invoke<void>("agent_cancel_run", { runId });
export const stopSubagent = (runId: string, workerId: string) =>
  invoke<boolean>("agent_stop_subagent", { runId, workerId });
export const stopAllSubagents = (runId: string) =>
  invoke<number>("agent_stop_all_subagents", { runId });
export const drainSubagents = (runId: string) =>
  invoke<number>("agent_drain_subagents", { runId });
export const cleanupSubagents = (runId: string) =>
  invoke<number>("agent_cleanup_subagents", { runId });
export const toolRespond = (requestId: string, ok: boolean, output: string) =>
  invoke<void>("agent_tool_respond", { requestId, ok, output });
export const researchBriefDefault = () =>
  invoke<string>("agent_research_brief_default");
/** What the writer says about themselves, sent with every agent request. */
export interface WriterProfile {
  name: string;
  about: string;
}
export const getProfile = () => invoke<WriterProfile>("agent_profile");
/** Resolves with the profile as saved: trimmed, the name on one line. */
export const setProfile = (profile: WriterProfile) =>
  invoke<WriterProfile>("agent_set_profile", { profile });
export const listSkills = () => invoke<Skill[]>("agent_list_skills");
/** Saves an offer as the user saw it; one with files must still match its digest. */
export const installSkill = (
  offer: Pick<SkillOffer, "content" | "source" | "path" | "digest" | "archive">,
) =>
  invoke<Skill>("agent_install_skill", {
    offer: {
      content: offer.content,
      source: offer.source,
      path: offer.path ?? null,
      digest: offer.digest,
      archive: offer.archive,
    },
  });
export const removeSkill = (name: string) =>
  invoke<void>("agent_remove_skill", { name });
export const setSkillEnabled = (name: string, enabled: boolean) =>
  invoke<Skill>("agent_set_skill_enabled", { name, enabled });
/**
 * Skills at an address: the SKILL.md or archive it points to, a skill's page
 * on skills.sh, or the ones its site publishes.
 */
export const findSkills = (url: string) =>
  invoke<FoundSkills>("agent_find_skills", { url });
/** Skills in a file or folder on this Mac: a SKILL.md, an archive, or a folder of them. */
export const readSkills = (path: string) =>
  invoke<FoundSkills>("agent_read_skills", { path });
/** A page of a skills.sh leaderboard, or the skills matching a query of two characters or more. */
export const browseSkills = (query: string, view: RegistryView, page: number) =>
  invoke<RegistryListing>("agent_browse_skills", { query, view, page });
/** The note's saved conversations, most recently updated first. */
export const listConversations = (noteId: string) =>
  invoke<ConversationSummary[]>("agent_list_conversations", { noteId });
export const loadConversation = (noteId: string, sessionId: string) =>
  invoke<unknown>("agent_load_conversation", { noteId, sessionId });
export const saveConversation = (
  sessionId: string,
  items: unknown[],
  report?: { noteId: string; scopeToken: string },
) => invoke<void>("agent_save_conversation", { sessionId, items, report });
export const signIn = () => invoke<ChatGptAccount>("chatgpt_sign_in");
export const cancelSignIn = () => invoke<void>("chatgpt_cancel_sign_in");
export const signOut = () => invoke<void>("chatgpt_sign_out");
export const ackPlanNotice = () => invoke<void>("chatgpt_ack_plan_notice");
export const onAgentEvent = (handler: (payload: AgentEventPayload) => void) =>
  listen<AgentEventPayload>("agent:event", ({ payload }) => handler(payload));
export const onToolRequest = (handler: (payload: ToolRequest) => void) =>
  getCurrentWebviewWindow().listen<ToolRequest>("agent:tool-request", ({ payload }) => handler(payload));
export const openUsage = () =>
  invoke<void>("open_url_safe", { url: "https://chatgpt.com/settings/usage" });
export const openExternalUrl = (url: string) =>
  invoke<void>("open_url_safe", { url });
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
