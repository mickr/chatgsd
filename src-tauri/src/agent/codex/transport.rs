use std::{collections::VecDeque, path::{Path, PathBuf}, process::Stdio, time::Duration};
use serde_json::{json, Value};
use tauri::Manager;
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader}, process::{Child, ChildStdin, ChildStdout, Command}, time::timeout};

const RPC_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_WARM_WORKERS: usize = 2;
const REPLY_TTL: Duration = Duration::from_secs(90);
const FOLLOW_UP_TTL: Duration = Duration::from_secs(60);
// Periodically rebuild from the saved chat to bound the number of draft
// snapshots in a thread, even in a long back-and-forth.
const MAX_REPLY_TURNS: u8 = 4;
static CONFIG_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// At most one worker holds a blank ephemeral thread. Its reservation also
/// counts while starting, so opening another panel cannot grow the pool.
struct ReplySlot {
    ticket: uuid::Uuid,
    scope: String,
    model: String,
    started: std::time::Instant,
    ready: Option<(Server, String)>,
}

impl ReplySlot {
    fn matches(&self, scope: &str, model: &str) -> bool {
        self.scope == scope && self.model == model && self.started.elapsed() < REPLY_TTL
    }
}

/// An occupied thread can ONLY serve the next turn of the same read-only
/// conversation. It never joins the general pool or the blank thread slot.
#[derive(PartialEq, Eq)]
pub(super) struct ReplyKey {
    pub scope: String,
    pub note: String,
    pub session: String,
    pub model: String,
    pub effort: Option<String>,
    pub tier: Option<String>,
}

struct FollowUp {
    key: ReplyKey,
    run: String,
    finished: std::time::Instant,
    turns: u8,
}

impl FollowUp {
    fn matches(&self, key: &ReplyKey, previous_run: Option<&str>) -> bool {
        previous_run == Some(&self.run) && self.key == *key &&
            self.finished.elapsed() < FOLLOW_UP_TTL && self.turns < MAX_REPLY_TURNS
    }
}

#[derive(Default)]
struct WarmPool {
    interactive: Option<Server>,
    workers: Vec<Server>,
    warming: Option<uuid::Uuid>,
    reply: Option<ReplySlot>,
    follow_up: Option<(FollowUp, Server, String)>,
}

impl WarmPool {
    fn worker_capacity(&self) -> usize {
        let reserved = self.reply.as_ref().is_some_and(|slot| slot.started.elapsed() < REPLY_TTL);
        MAX_WARM_WORKERS - usize::from(reserved) - usize::from(self.follow_up.is_some())
    }

    fn release_reply(&mut self, ticket: uuid::Uuid) {
        if self.reply.as_ref().is_some_and(|slot| slot.ticket == ticket) {
            self.reply = None;
        }
    }

    fn missing_workers(&self) -> usize {
        self.worker_capacity().saturating_sub(self.workers.len())
    }

    fn finish_warming(&mut self, ticket: uuid::Uuid, interactive: Option<Server>, workers: Vec<Server>) {
        // An account switch may have cleared the pool while these processes started.
        if self.warming != Some(ticket) { return; }
        self.warming = None;
        if self.interactive.is_none() {
            self.interactive = interactive;
        }
        self.workers.extend(workers.into_iter().take(self.missing_workers()));
    }
}

static WARM_POOL: tokio::sync::Mutex<WarmPool> = tokio::sync::Mutex::const_new(WarmPool {
    interactive: None,
    workers: Vec::new(),
    warming: None,
    reply: None,
    follow_up: None,
});

pub(super) async fn clear_pool() {
    *WARM_POOL.lock().await = WarmPool::default();
}

/// Preconnect only. No turn, user input, note or saved conversation is sent.
pub(super) async fn prepare_reply(app: &tauri::AppHandle, scope: String, model: String) {
    let ticket = uuid::Uuid::new_v4();
    let mut worker = {
        let mut pool = WARM_POOL.lock().await;
        if let Some(slot) = pool.reply.as_mut() {
            if slot.matches(&scope, &model) && slot.ready.as_mut().is_none_or(|(server, _)| server.is_alive()) {
                return;
            }
        }
        pool.reply = Some(ReplySlot {
            ticket, scope, model: model.clone(), started: std::time::Instant::now(), ready: None,
        });
        pool.workers.pop()
    };
    // Expiry starts with the reservation, including time spent in thread/start.
    // Only the ticket that took the slot can free it.
    tokio::spawn(async move {
        tokio::time::sleep(REPLY_TTL).await;
        WARM_POOL.lock().await.release_reply(ticket);
    });
    let ready = async {
        let mut server = if worker.as_mut().is_some_and(Server::is_alive) {
            worker?
        } else {
            Server::start(app).await.ok()?
        };
        let params = super::quick_thread(&server.cwd, Some(&model));
        let started = server.rpc("thread/start", params).await.ok()?;
        let thread = started["thread"]["id"].as_str()?.to_owned();
        Some((server, thread))
    }.await;
    let mut pool = WARM_POOL.lock().await;
    // A model switch, sign-out or newer reservation makes this result stale.
    if let Some(slot) = pool.reply.as_mut().filter(|slot| slot.ticket == ticket) {
        if ready.is_some() { slot.ready = ready; } else { pool.reply = None; }
    }
}

/// Consume the exact previous reply or a blank thread, without waiting for
/// a speculative connection to finish. An unmatched live thread is dropped.
pub(super) async fn take_reply(key: &ReplyKey, previous_run: Option<&str>) -> Option<(Server, String, u8)> {
    let mut pool = WARM_POOL.lock().await;
    if let Some((last, mut server, thread)) = pool.follow_up.take() {
        if last.matches(key, previous_run) && server.is_alive() {
            return Some((server, thread, last.turns));
        }
    }
    let slot = pool.reply.as_mut()?;
    if !slot.matches(&key.scope, &key.model) { return None; }
    let (mut server, thread) = slot.ready.take()?;
    pool.reply = None;
    server.is_alive().then_some((server, thread, 0))
}

pub(super) async fn keep_reply(key: ReplyKey, run: String, turns: u8, server: Server, thread: String) {
    if turns >= MAX_REPLY_TURNS { return; }
    let mut pool = WARM_POOL.lock().await;
    let last = FollowUp { key, run: run.clone(), turns, finished: std::time::Instant::now() };
    pool.follow_up = Some((last, server, thread));
    let capacity = pool.worker_capacity();
    pool.workers.truncate(capacity);
    // Drop the child even if the writer closes the panel and never returns.
    // An earlier turn's deadline must not evict a more recent reply.
    tokio::spawn(async move {
        tokio::time::sleep(FOLLOW_UP_TTL).await;
        let mut pool = WARM_POOL.lock().await;
        if pool.follow_up.as_ref().is_some_and(|(last, _, _)| last.run == run) {
            pool.follow_up = None;
        }
    });
}

/// Pre-warms 1 interactive shell-enabled Codex process and up to 2 worker
/// processes in the background so interactive turns and swarm fan-outs start
/// with near-zero local spawn latency.
pub(super) fn warm_pool(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (ticket, need_interactive, need_workers) = {
            let mut pool = WARM_POOL.lock().await;
            if pool.warming.is_some() {
                return;
            }
            if pool
                .interactive
                .as_mut()
                .is_some_and(|server| !server.is_alive())
            {
                pool.interactive = None;
            }
            pool.workers.retain_mut(Server::is_alive);
            let need_interactive = pool.interactive.is_none();
            let need_workers = pool.missing_workers();
            if !need_interactive && need_workers == 0 {
                return;
            }
            let ticket = uuid::Uuid::new_v4();
            pool.warming = Some(ticket);
            (ticket, need_interactive, need_workers)
        };

        let interactive_fut = async {
            if need_interactive {
                Server::start_with_shell(&app, true).await.ok()
            } else {
                None
            }
        };
        let workers_fut = async {
            let futs = (0..need_workers).map(|_| Server::start_with_shell(&app, false));
            futures_util::future::join_all(futs)
                .await
                .into_iter()
                .filter_map(Result::ok)
                .collect::<Vec<_>>()
        };
        let (interactive, workers) = tokio::join!(interactive_fut, workers_fut);

        WARM_POOL.lock().await.finish_warming(ticket, interactive, workers);
    });
}

/// An owned, private app server. Dropping a cancelled future closes stdin and
/// kills the process; there is no detached dispatcher that can execute tools.
pub(super) struct Server {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    stderr: tokio::task::JoinHandle<()>,
    queued: VecDeque<Value>,
    /// The start of a message still arriving, kept here so a read that is
    /// dropped while waiting loses nothing.
    partial: Vec<u8>,
    request_id: u64,
    allow_shell: bool,
    pub home: PathBuf,
    pub cwd: PathBuf,
}

pub(super) fn home(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|path| path.join("codex"))
        .map_err(|error| format!("Cannot find Codex app data: {error}"))
}

fn executable(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        if let Some(path) = std::env::var_os("CHATGSD_CODEX_PATH") {
            let path = PathBuf::from(path);
            if path.is_absolute() && path.is_file() { return Ok(path); }
            return Err("CHATGSD_CODEX_PATH must name an absolute Codex executable path".into());
        }
    }
    let bundled = app.path().resource_dir().map_err(|error| error.to_string())?.join("codex/codex");
    if bundled.is_file() { return Ok(bundled); }
    if cfg!(debug_assertions) {
        let resource = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/codex/codex");
        if resource.is_file() { return Ok(resource); }
        return which::which("codex").map_err(|_| "Install Codex or set CHATGSD_CODEX_PATH for development".into());
    }
    Err("The bundled Codex runtime is missing. Reinstall ChatGSD.".into())
}

// Base runtime restrictions shared by every Codex process. Shell execution is
// only enabled on interactive turns (with approval_policy="on-request"), never
// on background check-ins, research, or compaction.
const BASE_OVERRIDES: &[&str] = &[
    "cli_auth_credentials_store=\"file\"", "forced_login_method=\"chatgpt\"",
    "approval_policy=\"on-request\"",
    "project_doc_max_bytes=0", "web_search=\"disabled\"", "agents.enabled=false",
    "features.view_image=false",
    "features.hooks=false", "features.plugins=false", "features.apps=false",
    "features.browser_use=false", "features.computer_use=false", "features.multi_agent=false",
    "features.multi_agent_v2=false", "features.js_repl=false", "features.code_mode=false",
    "features.skill_mcp_dependency_install=false", "features.skill_env_var_dependency_prompt=false",
    "features.request_permissions_tool=false", "features.tool_suggest=false",
    "features.workspace_dependencies=false", "features.memories=false",
    "features.use_agent_identity=false", "features.token_budget=false",
    "tools.experimental_request_user_input.enabled=false", "tools.update_plan.enabled=false",
];

const READ_ONLY_OVERRIDES: &[&str] = &[
    "sandbox_mode=\"read-only\"",
    "features.shell_tool=false",
    "features.unified_exec=false",
];

const SHELL_OVERRIDES: &[&str] = &[
    "sandbox_mode=\"workspace-write\"",
    "features.shell_tool=true",
    "features.unified_exec=true",
];

impl Server {
    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub async fn start(app: &tauri::AppHandle) -> Result<Self, String> {
        Self::start_with_shell(app, false).await
    }

    /// Takes a pre-warmed Codex server when available (0ms spawn) and triggers
    /// background replenishment for the next turn or swarm fan-out.
    pub async fn acquire(app: &tauri::AppHandle, allow_shell: bool) -> Result<Self, String> {
        let cached = {
            let mut pool = WARM_POOL.lock().await;
            if allow_shell {
                pool.interactive.take().filter(|s| {
                    // Check liveness before handing out.
                    let _ = s;
                    true
                })
            } else {
                pool.workers.pop()
            }
        };
        if let Some(mut server) = cached {
            if server.is_alive() {
                warm_pool(app);
                return Ok(server);
            }
        }
        let server = Self::start_with_shell(app, allow_shell).await?;
        warm_pool(app);
        Ok(server)
    }

    pub async fn start_with_shell(app: &tauri::AppHandle, allow_shell: bool) -> Result<Self, String> {
        Self::spawn_with_options(&executable(app)?, &home(app)?, allow_shell).await
    }

    #[cfg(test)]
    async fn spawn(binary: &Path, home: &Path) -> Result<Self, String> {
        Self::spawn_with_options(binary, home, false).await
    }

    async fn spawn_with_options(binary: &Path, home: &Path, allow_shell: bool) -> Result<Self, String> {
        let cwd = home.join("workspace");
        let user_home = home.join("home");
        {
            let _configuration = CONFIG_LOCK.lock().await;
            tokio::fs::create_dir_all(&cwd).await.map_err(|error| error.to_string())?;
            tokio::fs::create_dir_all(&user_home).await.map_err(|error| error.to_string())?;
            #[cfg(unix)] {
                use std::os::unix::fs::PermissionsExt;
                tokio::fs::set_permissions(home, std::fs::Permissions::from_mode(0o700)).await.map_err(|error| error.to_string())?;
            }
            // This home belongs exclusively to ChatGSD. Never inherit providers,
            // MCP servers, hooks or executable configuration from a CLI profile.
            let config = home.join(format!(".config-{}.tmp", uuid::Uuid::new_v4()));
            tokio::fs::write(&config, "# Managed by ChatGSD; configure skills in the app.\n").await.map_err(|error| error.to_string())?;
            tokio::fs::rename(&config, home.join("config.toml")).await.map_err(|error| error.to_string())?;
        }
        let mut command = Command::new(binary);
        command.arg("app-server").args(["--listen", "stdio://"])
            .env_clear().env("CODEX_HOME", home).env("HOME", &user_home)
            .current_dir(&cwd).kill_on_drop(true)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if allow_shell {
            command.env("PATH", super::super::mcp::search_path().await);
        } else {
            command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        }
        // CLI restrictions remain authoritative over native skill configuration.
        for value in BASE_OVERRIDES { command.args(["-c", value]); }
        let mode_overrides = if allow_shell { SHELL_OVERRIDES } else { READ_ONLY_OVERRIDES };
        for value in mode_overrides { command.args(["-c", value]); }
        let mut child = command.spawn().map_err(|error| format!("Cannot start Codex: {error}"))?;
        let input = child.stdin.take().ok_or("Codex did not open stdin")?;
        let output = BufReader::new(child.stdout.take().ok_or("Codex did not open stdout")?);
        let mut stderr = child.stderr.take().ok_or("Codex did not open stderr")?;
        // Always drain diagnostics, but never log server output containing private
        // notes, browser observations, or credential-bearing URLs.
        let drain = tokio::spawn(async move {
            let mut bytes = [0; 4096];
            while matches!(stderr.read(&mut bytes).await, Ok(count) if count > 0) {}
        });
        let mut server = Self { child, input, output, stderr: drain, queued: VecDeque::new(), partial: Vec::new(), request_id: 0, allow_shell, home: home.into(), cwd };
        server.rpc("initialize", json!({"clientInfo":{"name":"chatgsd","title":"ChatGSD","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}})).await?;
        server.send(json!({"method":"initialized"})).await?;
        Ok(server)
    }

    pub async fn send(&mut self, message: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&message).map_err(|error| error.to_string())?;
        bytes.push(b'\n');
        timeout(RPC_TIMEOUT, self.input.write_all(&bytes)).await
            .map_err(|_| "Codex transport write timed out".to_owned())?
            .map_err(|error| format!("Codex transport closed: {error}"))
    }

    async fn read(&mut self) -> Result<Value, String> {
        loop {
            let bytes = self.output.fill_buf().await.map_err(|error| error.to_string())?;
            if bytes.is_empty() {
                return Err("Codex exited unexpectedly. No further tools were dispatched.".into());
            }
            let count = bytes.iter().position(|byte| *byte == b'\n').map_or(bytes.len(), |index| index + 1);
            if self.partial.len() + count > MAX_MESSAGE_BYTES { return Err("Codex exceeded the transport message limit".into()); }
            let complete = bytes[count - 1] == b'\n';
            self.partial.extend_from_slice(&bytes[..count]);
            self.output.consume(count);
            if complete { break; }
        }
        let line = std::mem::take(&mut self.partial);
        serde_json::from_slice(&line).map_err(|error| format!("Invalid Codex protocol message: {error}"))
    }

    pub async fn next(&mut self) -> Result<Value, String> {
        if let Some(message) = self.queued.pop_front() { return Ok(message); }
        self.read().await
    }

    pub async fn rpc(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.request_id += 1;
        let id = self.request_id;
        let exchange = async {
            self.send(json!({"id":id,"method":method,"params":params})).await?;
            loop {
                let message = self.read().await?;
                if message.get("id").and_then(Value::as_u64) == Some(id) && message.get("method").is_none() {
                    if let Some(error) = message.get("error") { return Err(format!("Codex {method}: {error}")); }
                    return message.get("result").cloned().ok_or_else(|| format!("Codex {method} returned no result"));
                }
                let method_name = message["method"].as_str().unwrap_or_default();
                let queueable_request = method_name == "item/tool/call"
                    || (self.allow_shell
                        && matches!(
                            method_name,
                            "item/commandExecution/requestApproval" | "execCommandApproval"
                        ));
                if message.get("id").is_some() && message.get("method").is_some() && !queueable_request {
                    // Reject unpermitted native execution or file-change requests.
                    self.reject(&message).await?;
                } else {
                    if self.queued.len() >= 4096 { return Err("Codex sent too many pending notifications".into()); }
                    self.queued.push_back(message);
                }
            }
        };
        timeout(RPC_TIMEOUT, exchange).await.map_err(|_| format!("Codex {method} timed out"))?
    }

    pub async fn reject(&mut self, message: &Value) -> Result<(), String> {
        self.send(json!({"id":message["id"],"error":{"code":-32601,"message":"ChatGSD permits only its registered dynamic tools; native execution, file changes, permissions, installations and external MCP requests are disabled"}})).await
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        self.stderr.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_follow_up_requires_the_exact_run_and_read_only_conversation_and_is_bounded() {
        let key = || ReplyKey {
            scope: "workspace".into(), note: "pilot".into(), session: "draft".into(),
            model: "luna".into(), effort: Some("low".into()), tier: None,
        };
        let mut last = FollowUp {
            key: key(), run: "a".into(), turns: 1, finished: std::time::Instant::now(),
        };
        assert!(last.matches(&key(), Some("a")));
        assert!(!last.matches(&key(), None));
        assert!(!last.matches(&key(), Some("b")));
        for other in [
            ReplyKey { scope: "other".into(), ..key() },
            ReplyKey { note: "other".into(), ..key() },
            ReplyKey { session: "other".into(), ..key() },
            ReplyKey { model: "other".into(), ..key() },
            ReplyKey { effort: Some("high".into()), ..key() },
            ReplyKey { tier: Some("priority".into()), ..key() },
        ] {
            assert!(!last.matches(&other, Some("a")));
        }
        last.turns = MAX_REPLY_TURNS;
        assert!(!last.matches(&key(), Some("a")));
        last.turns = 1;
        last.finished -= FOLLOW_UP_TTL;
        assert!(!last.matches(&key(), Some("a")));
    }

    #[test]
    fn a_blank_thread_reserves_one_worker_and_expires_with_its_model_or_scope() {
        let mut pool = WarmPool::default();
        assert_eq!(pool.missing_workers(), MAX_WARM_WORKERS);
        pool.reply = Some(ReplySlot {
            ticket: uuid::Uuid::new_v4(), scope: "workspace-a".into(), model: "luna".into(),
            started: std::time::Instant::now(), ready: None,
        });
        assert_eq!(pool.missing_workers(), MAX_WARM_WORKERS - 1);
        let slot = pool.reply.as_mut().unwrap();
        assert!(slot.matches("workspace-a", "luna"));
        assert!(!slot.matches("workspace-b", "luna"));
        assert!(!slot.matches("workspace-a", "another"));
        slot.started -= REPLY_TTL;
        assert!(!slot.matches("workspace-a", "luna"));
        let expired = slot.ticket;
        assert_eq!(pool.missing_workers(), MAX_WARM_WORKERS);
        let replacement = uuid::Uuid::new_v4();
        let slot = pool.reply.as_mut().unwrap();
        slot.ticket = replacement;
        slot.started = std::time::Instant::now();
        pool.release_reply(expired);
        assert_eq!(pool.missing_workers(), MAX_WARM_WORKERS - 1);
        pool.release_reply(replacement);
        assert!(pool.reply.is_none());
        assert_eq!(pool.missing_workers(), MAX_WARM_WORKERS);
    }

    #[test]
    fn a_late_warmup_cannot_finish_the_next_accounts_pool() {
        let previous = uuid::Uuid::new_v4();
        let current = uuid::Uuid::new_v4();
        let mut pool = WarmPool { warming: Some(current), ..Default::default() };
        pool.finish_warming(previous, None, Vec::new());
        assert_eq!(pool.warming, Some(current));
        pool.finish_warming(current, None, Vec::new());
        assert_eq!(pool.warming, None);
    }

    /// Explicitly opt in: CHATGSD_CODEX_PATH=/absolute/codex cargo test codex_runtime -- --ignored
    /// Uses a new empty home, never the developer's credentials or configuration.
    #[tokio::test]
    #[ignore = "requires an explicitly selected installed Codex runtime"]
    async fn codex_runtime_handshake_account_and_dynamic_thread() {
        runtime_dynamic_thread(false, false).await;
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected installed Codex runtime"]
    async fn codex_runtime_keeps_a_single_use_follow_up_separate_from_blank_workers() {
        let binary = PathBuf::from(std::env::var_os("CHATGSD_CODEX_PATH").expect("select Codex with CHATGSD_CODEX_PATH"));
        let home = std::env::temp_dir().join(format!("chatgsd-follow-up-{}", uuid::Uuid::new_v4()));
        let key = || ReplyKey {
            scope: "test".into(), note: "pilot".into(), session: "chat".into(),
            model: "gpt-6-luna".into(), effort: Some("low".into()), tier: None,
        };
        let mut server = Server::spawn(&binary, &home).await.unwrap();
        let mut params = super::super::quick_thread(&server.cwd, Some(&key().model));
        let fixture = tiny_http::Server::http("127.0.0.1:0").unwrap();
        params["config"] = json!({
            "model_provider":"fixture",
            "model_providers.fixture":{"name":"Local fixture","base_url":format!("http://{}", fixture.server_addr()),
                "wire_api":"responses","requires_openai_auth":false}
        });
        let started = server.rpc("thread/start", params).await.unwrap();
        let thread = started["thread"]["id"].as_str().unwrap().to_owned();
        assert_eq!(started["thread"]["ephemeral"], true);
        keep_reply(key(), "run".into(), 1, server, thread.clone()).await;
        {
            let pool = WARM_POOL.lock().await;
            assert!(pool.workers.is_empty() && pool.reply.is_none());
            assert_eq!(pool.missing_workers(), MAX_WARM_WORKERS - 1);
        }
        let (server, held_thread, turns) = take_reply(&key(), Some("run")).await.unwrap();
        assert_eq!(held_thread, thread);
        assert_eq!(turns, 1);
        assert!(take_reply(&key(), Some("run")).await.is_none());
        keep_reply(key(), "next".into(), turns + 1, server, held_thread).await;
        assert!(take_reply(&key(), None).await.is_none());
        assert!(take_reply(&key(), Some("next")).await.is_none());
        assert_eq!(WARM_POOL.lock().await.missing_workers(), MAX_WARM_WORKERS);
        tokio::fs::remove_dir_all(home).await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected installed Codex runtime"]
    async fn codex_runtime_steers_a_working_turn() {
        runtime_dynamic_thread(false, true).await;
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected installed Codex runtime and its code-mode host"]
    async fn codex_runtime_code_mode_dispatches_document_tools() {
        runtime_dynamic_thread(true, false).await;
    }

    /// `steer` sends the user's follow-up while the first tool call is still open.
    async fn runtime_dynamic_thread(code_mode: bool, steer: bool) {
        let binary = PathBuf::from(std::env::var_os("CHATGSD_CODEX_PATH").expect("select Codex with CHATGSD_CODEX_PATH"));
        let home = std::env::temp_dir().join(format!("chatgsd-codex-test-{}", uuid::Uuid::new_v4()));
        // A local Responses fixture exercises the real Codex runtime without
        // credentials, paid model requests, or access to the developer's notes.
        let provider = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let address = format!("http://{}", provider.server_addr());
        let fixture = std::thread::spawn(move || {
            for round in 0..2 {
                let mut request = provider.recv_timeout(Duration::from_secs(30)).unwrap().expect("Codex model request");
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                if round == 1 { assert!(body.contains("Unsaved live note")); }
                assert_eq!(body.contains("Use British spelling."), steer && round == 1, "steering reaches the model's next request only");
                let item = if round == 0 && code_mode {
                    json!({"type":"custom_tool_call","id":"tool-item","call_id":"read-live","name":"exec","input":"text(await tools.scratch__read_document({}));","status":"completed"})
                } else if round == 0 {
                    json!({"type":"function_call","id":"tool-item","call_id":"read-live","namespace":"scratch","name":"read_document","arguments":"{}","status":"completed"})
                } else {
                    json!({"type":"message","id":"answer","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Read the unsaved note.","annotations":[]}]})
                };
                let events = [
                    json!({"type":"response.created","response":{"id":format!("response-{round}"),"status":"in_progress","output":[]}}),
                    json!({"type":"response.output_item.added","output_index":0,"item":item}),
                    json!({"type":"response.output_item.done","output_index":0,"item":item}),
                    json!({"type":"response.completed","response":{"id":format!("response-{round}"),"status":"completed","output":[item],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}),
                ];
                let body = events.iter().map(|event| format!("data: {event}\n\n")).collect::<String>();
                request.respond(tiny_http::Response::from_string(body).with_header(
                    tiny_http::Header::from_bytes("Content-Type", "text/event-stream").unwrap()
                )).unwrap();
            }
        });
        let mut server = Server::spawn(&binary, &home).await.unwrap();
        let account = server.rpc("account/read", json!({"refreshToken":false})).await.unwrap();
        assert!(account["account"].is_null());
        let config = json!({
            "model_provider":"fixture",
            "model_providers.fixture":{"name":"Local fixture","base_url":address,"wire_api":"responses","requires_openai_auth":false},
            "features.enable_request_compression":false,
            "features.code_mode":code_mode
        });
        let started = server.rpc("thread/start", json!({
            "model":if code_mode { "gpt-6.1-sol" } else { "gpt-5.4" },"config":config,"cwd":server.cwd,"sandbox":"read-only","approvalPolicy":"on-request",
            "dynamicTools":[{"type":"namespace","name":"scratch","description":"Live editor","tools":[
                super::super::dynamic_tool("read_document", "Read the live document", json!({"type":"object","properties":{}}))
            ]}]
        })).await.unwrap();
        let thread = started["thread"]["id"].as_str().unwrap().to_owned();
        let started = server.rpc("turn/start", json!({"threadId":thread,"input":[{"type":"text","text":"Read the live note.","text_elements":[]}]})).await.unwrap();
        let turn = started["turn"]["id"].clone();
        let mut saw_tool = false;
        let mut saw_answer = false;
        timeout(Duration::from_secs(30), async {
            loop {
                let message = server.next().await.unwrap();
                if message["method"] == "item/tool/call" {
                    assert_eq!(message["params"]["tool"], "read_document");
                    assert_eq!(message["params"]["namespace"], "scratch");
                    saw_tool = true;
                    if steer {
                        let steered = server.rpc("turn/steer", json!({"threadId":thread,"expectedTurnId":turn,
                            "input":[{"type":"text","text":"Use British spelling.","text_elements":[]}]})).await.unwrap();
                        assert_eq!(steered["turnId"], turn);
                    }
                    server.send(json!({"id":message["id"],"result":{"success":true,"contentItems":[{"type":"inputText","text":"Unsaved live note"}]}})).await.unwrap();
                } else if message.get("id").is_some() {
                    server.reject(&message).await.unwrap();
                } else if message["method"] == "item/completed" && message["params"]["item"]["type"] == "agentMessage" {
                    saw_answer = message["params"]["item"]["text"] == "Read the unsaved note.";
                } else if message["method"] == "turn/completed" && message["params"]["turn"]["id"] == turn {
                    assert_eq!(message["params"]["turn"]["status"], "completed", "{message}");
                    break;
                }
            }
        }).await.unwrap();
        assert!(saw_tool && saw_answer);
        fixture.join().unwrap();
        server.child.start_kill().unwrap();
        server.child.wait().await.unwrap();
        drop(server);
        let mut server = Server::spawn(&binary, &home).await.unwrap();
        let resumed = server.rpc("thread/resume", json!({"threadId":thread,"config":config,"sandbox":"read-only","approvalPolicy":"on-request"})).await.unwrap();
        assert_eq!(resumed["thread"]["id"], thread);
        server.child.start_kill().unwrap();
        server.child.wait().await.unwrap();
        drop(server);
        tokio::fs::remove_dir_all(home).await.unwrap();
    }

    /// The model refuses the turn as too long; the thread is compacted and
    /// the same message is sent again over the summary.
    #[tokio::test]
    #[ignore = "requires an explicitly selected installed Codex runtime"]
    async fn codex_runtime_compacts_and_retries_a_turn_that_exceeds_the_window() {
        let binary = PathBuf::from(std::env::var_os("CHATGSD_CODEX_PATH").expect("select Codex with CHATGSD_CODEX_PATH"));
        let home = std::env::temp_dir().join(format!("chatgsd-codex-test-{}", uuid::Uuid::new_v4()));
        let provider = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let address = format!("http://{}", provider.server_addr());
        let fixture = std::thread::spawn(move || {
            let message = |id: &str, text: &str| json!({"type":"message","id":id,"role":"assistant","status":"completed","content":[{"type":"output_text","text":text,"annotations":[]}]});
            let mut bodies = Vec::new();
            for round in 0..3 {
                let mut request = provider.recv_timeout(Duration::from_secs(30)).unwrap().expect("Codex model request");
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                bodies.push(body);
                let events = if round == 0 {
                    vec![json!({"type":"response.failed","response":{"id":"response-0","status":"failed","error":{"code":"context_length_exceeded","message":"Your input exceeds the context window of this model."}}})]
                } else {
                    let item = if round == 1 { message("summary", "Fixture summary of the plan.") } else { message("answer", "Tightened the opening.") };
                    vec![
                        json!({"type":"response.created","response":{"id":format!("response-{round}"),"status":"in_progress","output":[]}}),
                        json!({"type":"response.output_item.added","output_index":0,"item":item}),
                        json!({"type":"response.output_item.done","output_index":0,"item":item}),
                        json!({"type":"response.completed","response":{"id":format!("response-{round}"),"status":"completed","output":[item],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}),
                    ]
                };
                let body = events.iter().map(|event| format!("data: {event}\n\n")).collect::<String>();
                request.respond(tiny_http::Response::from_string(body).with_header(
                    tiny_http::Header::from_bytes("Content-Type", "text/event-stream").unwrap()
                )).unwrap();
            }
            bodies
        });
        let mut server = Server::spawn(&binary, &home).await.unwrap();
        let config = json!({
            "model_provider":"fixture",
            "model_providers.fixture":{"name":"Local fixture","base_url":address,"wire_api":"responses","requires_openai_auth":false,"request_max_retries":0,"stream_max_retries":0},
            "features.enable_request_compression":false
        });
        let started = server.rpc("thread/start", json!({"model":"gpt-5.4","config":config,"cwd":server.cwd,"sandbox":"read-only","approvalPolicy":"on-request"})).await.unwrap();
        let thread = started["thread"]["id"].as_str().unwrap().to_owned();
        let turn_params = json!({"threadId":thread,"input":[{"type":"text","text":"Tighten the opening.","text_elements":[]}]});
        async fn finished(server: &mut Server, turn: &Value) -> Value {
            loop {
                let message = server.next().await.unwrap();
                if message.get("id").is_some() { server.reject(&message).await.unwrap(); }
                else if message["method"] == "turn/completed" && message["params"]["turn"]["id"] == *turn { return message["params"]["turn"].clone(); }
            }
        }
        timeout(Duration::from_secs(60), async {
            let started = server.rpc("turn/start", turn_params.clone()).await.unwrap();
            let failed = finished(&mut server, &started["turn"]["id"]).await;
            assert!(super::super::overflowed(&failed), "{failed}");
            super::super::compact_thread(&mut server, &thread).await.unwrap();
            let started = server.rpc("turn/start", turn_params.clone()).await.unwrap();
            let retried = finished(&mut server, &started["turn"]["id"]).await;
            assert_eq!(retried["status"], "completed", "{retried}");
        }).await.unwrap();
        let bodies = fixture.join().unwrap();
        assert!(bodies[2].contains("Fixture summary of the plan."), "the retry is sent over the compacted context");
        assert!(bodies[2].contains("Tighten the opening."));
        server.child.start_kill().unwrap();
        server.child.wait().await.unwrap();
        drop(server);
        tokio::fs::remove_dir_all(home).await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected installed Codex runtime"]
    async fn codex_runtime_browser_login_can_be_cancelled_without_opening_browser() {
        let binary = PathBuf::from(std::env::var_os("CHATGSD_CODEX_PATH").expect("select Codex with CHATGSD_CODEX_PATH"));
        let home = std::env::temp_dir().join(format!("chatgsd-codex-auth-test-{}", uuid::Uuid::new_v4()));
        let mut server = Server::spawn(&binary, &home).await.unwrap();
        let login = server.rpc("account/login/start", json!({"type":"chatgpt"})).await.unwrap();
        assert_eq!(login["type"], "chatgpt");
        let url = url::Url::parse(login["authUrl"].as_str().unwrap()).unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("auth.openai.com"));
        let cancelled = server.rpc("account/login/cancel", json!({"loginId":login["loginId"]})).await.unwrap();
        assert_eq!(cancelled["status"], "canceled");
        let account = server.rpc("account/read", json!({"refreshToken":false})).await.unwrap();
        assert!(account["account"].is_null());
        drop(server);
        tokio::fs::remove_dir_all(home).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interleaved_requests_are_denied_or_queued_before_rpc_result() {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::temp_dir().join(format!("chatgsd-codex-wire-test-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&home).await.unwrap();
        let script = home.join("server");
        tokio::fs::write(&script, r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"method":"warning","params":{"message":"early notification"}}' '{"id":1,"result":{}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{"id":"deny-native","method":"item/fileChange/requestApproval","params":{}}' '{"id":"dynamic","method":"item/tool/call","params":{"tool":"read_document","callId":"call","threadId":"thread","turnId":"turn","arguments":{}}}' '{"id":2,"result":{"thread":{"id":"thread"}}}'
      ;;
    *'"id":"deny-native"'*)
      case "$line" in *'"error"'*) printf '%s\n' '{"method":"denied","params":{}}' ;; *) exit 7 ;; esac
      ;;
    *'"method":"ping"'*) printf '%s\n' '{"id":3,"result":{"ok":true}}' ;;
  esac
done
"#).await.unwrap();
        tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).await.unwrap();
        let mut server = Server::spawn(&script, &home).await.unwrap();
        let response = server.rpc("thread/start", json!({})).await.unwrap();
        assert_eq!(response["thread"]["id"], "thread");
        assert_eq!(server.next().await.unwrap()["method"], "warning");
        let request = server.next().await.unwrap();
        assert_eq!(request["method"], "item/tool/call");
        assert_eq!(request["id"], "dynamic");
        assert_eq!(server.rpc("ping", json!({})).await.unwrap()["ok"], true);
        assert_eq!(server.next().await.unwrap()["method"], "denied");
        server.child.start_kill().unwrap();
        server.child.wait().await.unwrap();
        drop(server);
        tokio::fs::remove_dir_all(home).await.unwrap();
    }
}
