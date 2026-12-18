pub mod antigravity;
mod bridge;
pub mod capture;
pub mod codex;
mod compaction;
mod computer;
pub mod computer_permissions;
pub mod conversations;
pub mod engineroom;
pub mod evidence;
pub mod events;
pub mod hypotheses;
pub mod lens;
pub mod lens_feedback;
pub mod lens_filter;
pub mod lens_model;
pub mod note_edits;
pub mod omlx;
pub mod pi;
pub mod profile;
pub mod projects;
pub mod prompt;
pub mod memory;
pub mod mcp;
mod reading;
pub mod scope;
pub mod skills;
pub mod skills_sh;
pub mod subagents;
pub mod tools;
mod web;
pub(crate) mod workspace;
use events::{emit, AgentEvent};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Manager, State};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    #[default]
    Ask,
    Auto,
    FullAccess,
}

#[derive(Clone)]
#[cfg_attr(test, derive(Default))]
pub struct RunContext {
    pub scope: scope::WorkspaceProfile,
    pub run_id: String,
    pub note_id: String,
    pub note_title: String,
    pub selection: Option<String>,
    /// A saved chat answer. Only the live draft may be read, even in an
    /// otherwise auto-approved editing conversation.
    pub quick_reply: bool,
    /// Ephemeral turn with no chat history, native shell, or document edits.
    pub read_only: bool,
    /// User-initiated investigation with scoped source reads and a JSON reply.
    pub investigation: bool,
    /// An independent investigation confined to the supplied evidence.
    pub citation_review: bool,
    /// Editor research uses only supplied passages and optional public reads.
    pub research_task: bool,
    /// Harness permission mode for interactive turns; forced to `ReadOnly` on check-ins.
    pub permission_mode: PermissionMode,
    pub computer_access: bool,
    /// Internet access for this message: research and skill offers.
    pub web_access: bool,
    /// Model for the research role; `None` runs it on the conversation's model.
    pub research_model: Option<String>,
    /// The user's brief for the research role; `None` uses the default.
    pub research_brief: Option<String>,
    pub notes_folder: PathBuf,
    /// Scratch UI block guide from the frontend, generated from its component catalog.
    pub ui_guide: String,
    /// The skill the user invoked with `/name`, loaded into their request.
    pub skill: Option<String>,
    /// Parent run's model and service tier, inherited by subagents when unset.
    pub model: Option<String>,
    pub service_tier: Option<String>,
    /// Engine Room model that editing subagents run on when the planner names
    /// none. Set only for a Codex or Antigravity run with Engine Room ready.
    pub fast_editor_model: Option<String>,
    /// Engine Room credentials pinned when the planner run started, so a mid-run
    /// gateway switch cannot redirect handoff workers to a different server.
    pub fast_editor_credentials: Option<engineroom::auth::Credentials>,
}

/// The engine a model ID runs on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Provider {
    Codex,
    Antigravity,
    EngineRoom,
    Omlx,
}

pub(super) fn provider_for(model: Option<&str>) -> Provider {
    if model.is_some_and(|id| id.starts_with(omlx::PREFIX) || id.starts_with(pi::PREFIX)) {
        Provider::Omlx
    } else if engineroom::is_model(model) {
        Provider::EngineRoom
    } else if antigravity::is_model(model) {
        Provider::Antigravity
    } else {
        Provider::Codex
    }
}

/// Opt-in native timings. Never print prompts, identifiers or model output.
struct ChatTiming {
    start: Option<std::time::Instant>,
    sent: Option<std::time::Instant>,
    first_delta: Option<std::time::Instant>,
    prepared: bool,
    continued: bool,
}

impl ChatTiming {
    fn new(ctx: &RunContext) -> Self {
        let enabled = cfg!(debug_assertions) && !ctx.read_only && std::env::var_os("CHATGSD_CHAT_TIMING").is_some();
        Self { start: enabled.then(std::time::Instant::now), sent: None, first_delta: None, prepared: false, continued: false }
    }

    fn dispatch(&mut self) {
        if self.start.is_some() && self.sent.is_none() {
            self.sent = Some(std::time::Instant::now());
        }
    }

    fn delta(&mut self) {
        if self.start.is_some() && self.first_delta.is_none() {
            self.first_delta = Some(std::time::Instant::now());
        }
    }

    fn answer(&mut self, ctx: &RunContext, text: &str) {
        let (Some(start), Some(sent)) = (self.start, self.sent) else { return };
        if text.trim().is_empty() { return; }
        let first = std::time::Instant::now();
        let provider = provider_for(ctx.model.as_deref());
        eprintln!("[chat:{provider:?}] quick={} prepared={} setup_ms={} prompt_to_delta_ms={} prompt_to_text_ms={} continued={} model={:?}",
            ctx.quick_reply, self.prepared, (sent - start).as_millis(), (self.first_delta.unwrap_or(first) - sent).as_millis(),
            (first - sent).as_millis(), self.continued, ctx.model.as_deref().unwrap_or("default"));
        self.start = None;
    }
}

/// Background check-ins always stay read-only regardless of the requested mode.
fn effective_permission_mode(requested: PermissionMode, read_only: bool) -> PermissionMode {
    if read_only {
        PermissionMode::ReadOnly
    } else {
        requested
    }
}

/// The fast editor a run hands edits to: an Engine Room model, for a planner
/// on another engine that can edit, while Engine Room is signed in.
fn fast_editor_for(requested: Option<String>, read_only: bool, planner: Provider, engine_room_ready: bool) -> Option<String> {
    requested.filter(|model| {
        engineroom::is_model(Some(model)) && !read_only && planner != Provider::EngineRoom && engine_room_ready
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentErrorKind {
    Auth,
    UsageLimit,
    Other,
}

#[derive(Debug)]
pub struct AgentError {
    pub kind: AgentErrorKind,
    pub message: String,
}
pub type RunResult = Result<(), AgentError>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatGptAccount {
    pub email: String,
    pub plan_usage: bool,
    pub plan_notice_seen: bool,
}
/// Whether the agent can run: signed in to ChatGPT with plan usage granted.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub status: String,
    pub detail: Option<String>,
    pub account: Option<ChatGptAccount>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceTierInfo {
    pub id: String,
    pub name: String,
    pub description: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_tiers: Vec<ServiceTierInfo>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestContext {
    note_id: String,
    note_title: String,
    selection: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunRequest {
    scope_token: String,
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    service_tier: Option<String>,
    ui_guide: String,
    session_id: Option<String>,
    prompt: String,
    #[serde(default)]
    quick_reply: bool,
    quick_draft: Option<String>,
    previous_reply_run_id: Option<String>,
    #[serde(default)]
    read_only: bool,
    #[serde(default)]
    investigation: bool,
    #[serde(default)]
    citation_review: bool,
    #[serde(default)]
    research_task: bool,
    #[serde(default)]
    pi_sources: Vec<String>,
    #[serde(default)]
    permission_mode: PermissionMode,
    #[serde(default)]
    computer_access: bool,
    #[serde(default)]
    web_access: bool,
    research_model: Option<String>,
    research_brief: Option<String>,
    #[serde(default)]
    skill: Option<String>,
    #[serde(default)]
    fast_editor_model: Option<String>,
    context: RequestContext,
}
impl StartRunRequest {
    fn restrict_capabilities(mut self) -> Self {
        if self.citation_review {
            self.web_access = false;
        }
        if self.citation_review || self.research_task {
            self.investigation = true;
            self.research_model = None;
            self.research_brief = None;
            self.context.note_title.clear();
            self.context.selection = None;
            self.ui_guide.clear();
        }
        if self.investigation || self.quick_reply {
            self.permission_mode = PermissionMode::ReadOnly;
            self.computer_access = false;
            self.fast_editor_model = None;
            self.skill = None;
        }
        if self.investigation {
            self.read_only = true;
            self.session_id = None;
        }
        if self.quick_reply {
            // A quick reply still belongs in history. Only its tools are restricted.
            self.web_access = false;
            self.research_model = None;
            self.research_brief = None;
            self.quick_draft = self.quick_draft.filter(|s| s.len() <= 64 * 1024 && s.contains("\n---\n"));
        } else {
            self.quick_draft = None;
            self.previous_reply_run_id = None;
        }
        self
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunResponse {
    run_id: String,
}
struct Run {
    window_label: String,
    /// Consumed once for the opening context. Explicit tool calls read live.
    quick_draft: Option<String>,
    task: tauri::async_runtime::JoinHandle<()>,
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
    context: RunContext,
    /// Messages the user sends while the run works reach Codex here. `None` on engines that don't support mid-turn steering.
    steer: Option<tokio::sync::mpsc::UnboundedSender<String>>,
}
#[derive(Default)]
pub struct AgentState {
    runs: Mutex<HashMap<String, Run>>,
    bridge: bridge::ToolBridge,
    pub subagents: subagents::SubagentManager,
}
impl AgentState {
    fn context(&self, run_id: &str) -> Option<RunContext> {
        self.runs
            .lock()
            .expect("agent runs mutex")
            .get(run_id)
            .map(|r| r.context.clone())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

/// Routes a native harness execution permission request (Codex shell command or
/// Antigravity tool call) to ChatGSD's approval card in the panel.
pub(super) async fn request_command_approval(
    app: &tauri::AppHandle,
    run_id: &str,
    question: String,
    server: &str,
    tool: &str,
    arguments: serde_json::Value,
) -> ApprovalDecision {
    const ALLOW_ONCE: &str = "Allow once";
    const ALLOW_SESSION: &str = "Allow for this chat";
    const DENY: &str = "Deny";
    let answer = app
        .state::<AgentState>()
        .bridge
        .execute(
            app,
            run_id,
            "mcp_approval",
            serde_json::json!({
                "question": question,
                "options": [ALLOW_ONCE, ALLOW_SESSION, DENY],
                "form": null,
                "call": {
                    "server": server,
                    "tool": tool,
                    "arguments": arguments,
                },
                "preview": null,
            }),
            None,
        )
        .await;
    if !answer.ok {
        return ApprovalDecision::Deny;
    }
    let choice = answer
        .text
        .strip_prefix("The user answered: ")
        .unwrap_or(&answer.text)
        .trim();
    match choice {
        ALLOW_ONCE => ApprovalDecision::AllowOnce,
        ALLOW_SESSION => ApprovalDecision::AllowSession,
        _ => ApprovalDecision::Deny,
    }
}

#[tauri::command]
pub async fn agent_status(app: tauri::AppHandle, refresh: Option<bool>) -> AgentStatus {
    codex::status(&app, refresh.unwrap_or(true)).await
}
#[tauri::command]
pub async fn agent_list_models(
    app: tauri::AppHandle,
    include_antigravity: Option<bool>,
    include_engineroom: Option<bool>,
) -> Result<Vec<ModelInfo>, String> {
    // The catalogues are independent. Keep provider order stable even when
    // the gateway finishes before the local runtimes.
    let (codex, antigravity, engine_room) = tokio::join!(
        codex::list_models(&app),
        async {
            if include_antigravity.unwrap_or(false) { antigravity::list_models(&app).await }
            else { Ok(Vec::new()) }
        },
        async {
            if include_engineroom.unwrap_or(false) { engineroom::client::list_models(&app).await }
            else { Ok(Vec::new()) }
        },
    );
    let mut models = Vec::new();
    let mut errors = Vec::new();
    for catalogue in [codex, antigravity, engine_room] {
        match catalogue {
            Ok(list) => models.extend(list),
            Err(error) => errors.push(error),
        }
    }
    if models.is_empty() {
        if let Some(error) = errors.into_iter().next() {
            return Err(error);
        }
    }
    Ok(models)
}
/// The research role's built-in brief, shown in settings until the user edits it.
#[tauri::command]
pub fn agent_research_brief_default() -> &'static str {
    prompt::DEFAULT_RESEARCH_BRIEF
}
/// The configured notes folder, canonicalized.
pub(crate) async fn notes_folder(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let folder = app
        .state::<crate::AppState>()
        .app_config
        .read()
        .expect("app config lock")
        .notes_folder
        .clone()
        .ok_or("Choose a notes folder first")?;
    tokio::fs::canonicalize(folder)
        .await
        .map_err(|e| format!("Cannot open notes folder: {e}"))
}
fn non_project_document_path(notes_folder: &std::path::Path, note_id: &str) -> Result<PathBuf, String> {
    if std::path::Path::new(note_id).is_absolute() {
        let path = crate::validate_preview_path(note_id, false)?;
        if !path.is_file() {
            return Err(format!("Not a file: {note_id}"));
        }
        return Ok(path);
    }
    crate::abs_path_from_id(notes_folder, note_id)
}

/// Resolves the open document: a note in the notes folder, a `project:` file,
/// or a standalone Markdown file identified by its absolute path.
pub(crate) async fn document_path(app: &tauri::AppHandle, notes_folder: &std::path::Path, note_id: &str) -> Result<PathBuf, String> {
    if note_id.starts_with(projects::ID_PREFIX) {
        projects::note_path(app, note_id).await
    } else {
        non_project_document_path(notes_folder, note_id)
    }
}

/// Runs and saved work must have the same access to the open document.
/// A linked project resolves inside its own folder, even in an isolated workspace.
async fn scoped_document_path(
    app: &tauri::AppHandle,
    root: &std::path::Path,
    note_id: &str,
    profile: &scope::WorkspaceProfile,
) -> Result<PathBuf, String> {
    let project = note_id.starts_with(projects::ID_PREFIX);
    if project && !profile.projects {
        return Err("Linked projects are disabled for this workspace.".into());
    }
    let path = document_path(app, root, note_id).await?;
    if profile.isolated && !project {
        scope::check_document(root, &path)?;
    }
    Ok(path)
}

pub(super) async fn check_memory_folder(app: &tauri::AppHandle, expected: &std::path::Path) -> Result<(), String> {
    let expected = tokio::fs::canonicalize(expected).await.map_err(|e| e.to_string())?;
    if notes_folder(app).await? != expected { return Err("The notes folder changed.".into()); }
    Ok(())
}
#[tauri::command]
pub async fn agent_start_run(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    request: StartRunRequest,
    state: State<'_, AgentState>,
) -> Result<StartRunResponse, String> {
    let request = request.restrict_capabilities();
    if request.prompt.trim().is_empty() {
        return Err("Enter a message first".into());
    }
    let notes_folder = notes_folder(&app).await?;
    let scope = scope::agent_workspace_profile(app.clone(), notes_folder.to_string_lossy().into_owned())?;
    if request.scope_token != scope.token { return Err("Workspace or account changed.".into()); }
    let note_id = &request.context.note_id;
    scoped_document_path(&app, &notes_folder, note_id, &scope).await?;
    if scope.isolated {
        if let Some(session) = request.session_id.as_deref() {
            conversations::validate_session(&app, &notes_folder, note_id, session).await?;
        }
    }
    let run_id = uuid::Uuid::new_v4().to_string();
    let model = request.model.filter(|m| !m.is_empty());
    let effort = request.effort.filter(|e| !e.is_empty());
    let service_tier = request.service_tier.filter(|tier| !tier.is_empty());
    let provider = provider_for(model.as_deref());
    if request.quick_reply && (provider == Provider::Omlx || request.read_only) {
        return Err("Quick replies require an interactive chat.".into());
    }
    if !request.pi_sources.is_empty() && !model.as_deref().is_some_and(|id| id.starts_with(pi::PREFIX)) {
        return Err("These sources are for a Pi worker only.".into());
    }
    if provider == Provider::Omlx && (!request.research_task || request.web_access) {
        return Err("oMLX is available for research with attached sources only.".into());
    }
    if scope.isolated && provider == Provider::Antigravity {
        return Err("Antigravity does not support isolated workspaces.".into());
    }
    let wants_fast_editor = !scope.isolated && request.fast_editor_model.as_deref().is_some_and(|m| engineroom::is_model(Some(m)));
    let fast_editor_creds = if wants_fast_editor {
        engineroom::auth::credentials(&app).await.ok()
    } else {
        None
    };
    let fast_editor_model = fast_editor_for(request.fast_editor_model, request.read_only, provider, fast_editor_creds.is_some());
    let fast_editor_credentials = if fast_editor_model.is_some() { fast_editor_creds } else { None };
    let permission_mode = effective_permission_mode(request.permission_mode, request.read_only);
    let ctx = RunContext {
        run_id: run_id.clone(),
        note_id: request.context.note_id,
        note_title: request.context.note_title,
        selection: request.context.selection,
        quick_reply: request.quick_reply,
        read_only: request.read_only,
        investigation: request.investigation,
        citation_review: request.citation_review,
        research_task: request.research_task,
        permission_mode,
        computer_access: scope.computer && request.computer_access && !request.read_only && provider != Provider::EngineRoom,
        web_access: scope.research && request.web_access,
        research_model: request.research_model.filter(|model| scope.research && !model.is_empty()),
        research_brief: request
            .research_brief
            .map(|brief| brief.trim().chars().take(prompt::MAX_BRIEF_CHARS).collect::<String>())
            .filter(|brief| scope.research && !brief.is_empty()),
        ui_guide: request.ui_guide,
        skill: request
            .skill
            .map(|name| name.trim().to_owned())
            .filter(|name| scope.skills && !name.is_empty() && !request.read_only),
        model: model.clone(),
        service_tier: service_tier.clone(),
        fast_editor_model,
        fast_editor_credentials,
        scope,
        notes_folder,
    };
    scope::check(&app, &ctx)?;
    let task_ctx = ctx.clone();
    let task_app = app.clone();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
    // The gate ensures tools cannot arrive before the run and its context are registered.
    let (start, ready) = tokio::sync::oneshot::channel();
    let (steer, steered) = tokio::sync::mpsc::unbounded_channel();
    let task = tauri::async_runtime::spawn(async move {
        if ready.await.is_err() {
            return;
        }
        if scope::check(&task_app, &task_ctx).is_err() {
            agent_cancel_run(task_app.clone(), task_ctx.run_id.clone(), task_app.state());
            return;
        }
        let computer = computer::start_for_run(&task_app, &task_ctx).await;
        let result = match provider {
            Provider::Omlx => omlx::run(&task_app, &task_ctx, &request.prompt, &request.pi_sources).await,
            Provider::EngineRoom => {
                engineroom::run(task_app.clone(), task_ctx.clone(), model, request.session_id, request.prompt, cancel_rx).await
            }
            Provider::Antigravity => {
                antigravity::run(
                    task_app.clone(),
                    task_ctx.clone(),
                    antigravity::TurnOptions { model, effort },
                    request.session_id,
                    request.prompt,
                    computer.clone(),
                    cancel_rx,
                )
                .await
            }
            Provider::Codex => {
                codex::run(
                    task_app.clone(),
                    task_ctx.clone(),
                    codex::TurnOptions {
                        model,
                        effort,
                        service_tier,
                        previous_reply_run_id: request.previous_reply_run_id,
                    },
                    request.session_id,
                    request.prompt,
                    computer.clone(),
                    steered,
                )
                .await
            }
        };
        computer::shutdown_shared(computer).await;
        let state = task_app.state::<AgentState>();
        // Removing under the same lock as cancellation chooses exactly one terminal owner.
        let removed = state
            .runs
            .lock()
            .expect("agent runs mutex")
            .remove(&task_ctx.run_id);
        if removed.is_none() {
            return;
        }
        state.subagents.cleanup_run(&task_app, &task_ctx.run_id);
        state.bridge.cleanup(&task_ctx.run_id);
        let event = match result {
            Ok(()) => AgentEvent::Done {
                stop_reason: "completed".into(),
            },
            Err(error) => AgentEvent::Error {
                kind: error.kind,
                message: error.message,
            },
        };
        emit(&task_app, &task_ctx.run_id, event);
    });
    state
        .runs
        .lock()
        .expect("agent runs mutex")
        .insert(
            run_id.clone(),
            Run {
                window_label: window.label().to_owned(),
                quick_draft: request.quick_draft,
                task,
                // Local HTTP and Codex stop by abort. Streaming engines use a signal.
                cancel: matches!(provider, Provider::Antigravity | Provider::EngineRoom).then_some(cancel_tx),
                context: ctx.clone(),
                steer: (provider == Provider::Codex && !ctx.quick_reply).then_some(steer),
            },
        );
    if let Err(error) = scope::check(&app, &ctx) {
        agent_cancel_run(app, run_id, state);
        return Err(error);
    }
    let _ = start.send(());
    Ok(StartRunResponse { run_id })
}
/// Hands the working agent a message from the user without stopping it. The
/// run delivers it between steps, or as its next turn if this one just ended.
#[tauri::command]
pub fn agent_steer_run(run_id: String, text: String, state: State<'_, AgentState>) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("Enter a message first".into());
    }
    let finished = || "The agent has already finished. Send this as a new message.".to_owned();
    let runs = state.runs.lock().expect("agent runs mutex");
    let run = runs.get(&run_id).ok_or_else(finished)?;
    if run.context.read_only {
        return Err("A background check can't be steered".into());
    }
    let Some(steer) = run.steer.as_ref() else {
        return Err("Steering isn't supported for this model. Stop the run and send a new message.".into());
    };
    steer.send(text.to_owned()).map_err(|_| finished())
}
#[tauri::command]
pub fn agent_cancel_run(app: tauri::AppHandle, run_id: String, state: State<'_, AgentState>) {
    let run = state.runs.lock().expect("agent runs mutex").remove(&run_id);
    if let Some(run) = run {
        if let Some(cancel) = run.cancel {
            let _ = cancel.send(());
        } else {
            run.task.abort();
        }
        state.subagents.cleanup_run(&app, &run_id);
        state.bridge.cleanup(&run_id);
        emit(
            &app,
            &run_id,
            AgentEvent::Done {
                stop_reason: "cancelled".into(),
            },
        );
    }
}
#[tauri::command]
pub fn agent_tool_respond(
    window: tauri::WebviewWindow,
    request_id: String,
    ok: bool,
    output: String,
    state: State<'_, AgentState>,
) {
    state
        .bridge
        .respond(window.label(), &request_id, tools::ToolOutput { ok, text: output });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn models_route_to_the_engine_their_prefix_names() {
        assert_eq!(provider_for(Some("er:glm-5p3-fast")), Provider::EngineRoom);
        assert_eq!(provider_for(Some(engineroom::DEFAULT_MODEL_ID)), Provider::EngineRoom);
        assert_eq!(provider_for(Some("agy:gemini-3-pro")), Provider::Antigravity);
        assert_eq!(provider_for(Some("omlx:demo")), Provider::Omlx);
        assert_eq!(provider_for(Some("pi-omlx:demo")), Provider::Omlx);
        assert_eq!(provider_for(Some("gpt-5.5")), Provider::Codex);
        assert_eq!(provider_for(None), Provider::Codex);
    }

    #[test]
    fn quick_replies_preserve_history_and_selection_but_cannot_enable_actions() {
        let wire = serde_json::json!({
            "scopeToken": "bound", "uiGuide": "", "prompt": "Does this sound right?", "sessionId": "saved",
            "permissionMode": "full_access", "computerAccess": true, "fastEditorModel": "er:default",
            "webAccess": true, "researchModel": "research", "researchBrief": "custom", "skill": "author",
            "quickReply": true, "model": "agy:gemini-4-hydrogen",
            "quickDraft": "Note: One\nSelection: none\n---\nDraft",
            "context": {"noteId":"one", "noteTitle":"One", "selection":"every team"}
        });
        let run = serde_json::from_value::<StartRunRequest>(wire).unwrap().restrict_capabilities();
        assert!(run.quick_reply && !run.read_only && !run.investigation);
        assert_eq!(run.quick_draft.as_deref(), Some("Note: One\nSelection: none\n---\nDraft"));
        assert_eq!(run.session_id.as_deref(), Some("saved"));
        assert_eq!(run.context.selection.as_deref(), Some("every team"));
        assert_eq!(run.permission_mode, PermissionMode::ReadOnly);
        assert!(!run.web_access && !run.computer_access);
        assert!(run.research_model.is_none() && run.research_brief.is_none());
        assert!(run.skill.is_none() && run.fast_editor_model.is_none());
    }

    #[test]
    fn investigation_cannot_inherit_chat_permissions_or_history() {
        let mut wire = serde_json::json!({
            "scopeToken": "bound", "uiGuide": "", "prompt": "Check this", "sessionId": "saved",
            "quickDraft": "Note: One\nSelection: none\n---\nDraft", "previousReplyRunId": "earlier",
            "permissionMode": "full_access", "computerAccess": true, "fastEditorModel": "er:default",
            "skill": "author", "context": {"noteId":"one", "noteTitle":"One"}
        });
        let parse = |wire| serde_json::from_value::<StartRunRequest>(wire).unwrap().restrict_capabilities();
        let normal = parse(wire.clone());
        assert!(normal.quick_draft.is_none() && normal.previous_reply_run_id.is_none());
        assert!(!normal.investigation && !normal.read_only && normal.computer_access);
        assert_eq!(normal.session_id.as_deref(), Some("saved"));

        wire["investigation"] = serde_json::json!(true);
        let run = parse(wire);
        assert!(run.read_only && !run.computer_access);
        assert_eq!(run.permission_mode, PermissionMode::ReadOnly);
        assert!(run.session_id.is_none() && run.skill.is_none() && run.fast_editor_model.is_none());
    }

    #[test]
    fn research_tasks_drop_ambient_context_and_inherit_only_the_web_grant() {
        let wire = serde_json::json!({
            "scopeToken": "s", "prompt": "Compare the sources", "sessionId": "chat",
            "researchTask": true, "webAccess": true, "computerAccess": true, "skill": "my-skill",
            "researchModel": "someone-else", "researchBrief": "private", "uiGuide": "custom",
            "context": {"noteId":"note", "noteTitle":"Private note", "selection":"unrelated text"}
        });
        let run = serde_json::from_value::<StartRunRequest>(wire).unwrap().restrict_capabilities();
        assert!(run.investigation && run.read_only && run.web_access && !run.citation_review);
        assert!(run.session_id.is_none() && run.skill.is_none() && !run.computer_access);
        assert!(run.context.note_title.is_empty() && run.context.selection.is_none());
        assert!(run.research_model.is_none() && run.research_brief.is_none());
    }

    #[test]
    fn citation_review_locks_down_a_request_even_when_the_caller_omits_investigation() {
        let wire = serde_json::json!({
            "scopeToken": "bound", "uiGuide": "custom", "prompt": "Check this", "sessionId": "saved",
            "permissionMode": "full_access", "computerAccess": true, "fastEditorModel": "er:default",
            "webAccess": true, "researchModel": "research", "researchBrief": "custom", "skill": "author",
            "citationReview": true, "model": "chosen", "context": {"noteId":"one", "noteTitle":"One", "selection":"private"}
        });
        let run = serde_json::from_value::<StartRunRequest>(wire).unwrap().restrict_capabilities();
        assert!(run.citation_review && run.investigation && run.read_only);
        assert_eq!(run.permission_mode, PermissionMode::ReadOnly);
        assert!(!run.web_access && !run.computer_access);
        assert!(run.session_id.is_none() && run.skill.is_none() && run.fast_editor_model.is_none());
        assert!(run.research_model.is_none() && run.research_brief.is_none());
        assert!(run.ui_guide.is_empty() && run.context.note_title.is_empty() && run.context.selection.is_none());
        assert_eq!(run.model.as_deref(), Some("chosen"));
        assert_eq!(run.context.note_id, "one");
    }

    #[test]
    fn permission_modes_serialize_and_lock_read_only_checkins() {
        for (wire, expected) in [
            ("\"read_only\"", PermissionMode::ReadOnly),
            ("\"ask\"", PermissionMode::Ask),
            ("\"auto\"", PermissionMode::Auto),
            ("\"full_access\"", PermissionMode::FullAccess),
        ] {
            let parsed: PermissionMode = serde_json::from_str(wire).unwrap();
            assert_eq!(parsed, expected);
            assert_eq!(serde_json::to_string(&parsed).unwrap(), wire);
            assert_eq!(effective_permission_mode(expected, true), PermissionMode::ReadOnly);
            assert_eq!(effective_permission_mode(expected, false), expected);
        }
        assert_eq!(PermissionMode::default(), PermissionMode::Ask);
    }

    #[test]
    fn only_an_editing_planner_on_another_engine_gets_a_ready_fast_editor() {
        let fast = || Some("er:glm-5p3-fast".to_owned());
        assert_eq!(fast_editor_for(fast(), false, Provider::Codex, true), fast());
        assert_eq!(fast_editor_for(fast(), false, Provider::Antigravity, true), fast());
        assert_eq!(fast_editor_for(fast(), true, Provider::Codex, true), None, "check-ins never edit");
        assert_eq!(fast_editor_for(fast(), false, Provider::EngineRoom, true), None, "Engine Room edits itself");
        assert_eq!(fast_editor_for(fast(), false, Provider::Codex, false), None, "signed out of Engine Room");
        assert_eq!(fast_editor_for(Some("gpt-5.5".into()), false, Provider::Codex, true), None);
        assert_eq!(fast_editor_for(None, false, Provider::Codex, true), None);
    }

    #[test]
    fn resolves_standalone_markdown_files_and_rejects_invalid_paths() {
        let base = std::env::temp_dir().join(format!("scratch-doc-path-{}", uuid::Uuid::new_v4()));
        let notes = base.join("notes");
        let standalone = base.join("standalone.md");
        let non_md = base.join("secret.txt");
        let md_dir = base.join("folder.md");
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::create_dir_all(&md_dir).unwrap();
        std::fs::write(&standalone, "# Standalone\n").unwrap();
        std::fs::write(&non_md, "not markdown").unwrap();

        let canonical_standalone = std::fs::canonicalize(&standalone).unwrap();
        assert_eq!(
            non_project_document_path(&notes, standalone.to_str().unwrap()).unwrap(),
            canonical_standalone
        );
        assert_eq!(
            non_project_document_path(&notes, "daily").unwrap(),
            notes.join("daily.md")
        );
        assert!(non_project_document_path(&notes, non_md.to_str().unwrap()).is_err());
        assert!(non_project_document_path(&notes, md_dir.to_str().unwrap()).is_err());
        assert!(non_project_document_path(&notes, base.join("missing.md").to_str().unwrap()).is_err());
        assert!(non_project_document_path(&notes, "../standalone").is_err());

        std::fs::remove_dir_all(&base).unwrap();
    }
}
