//! Engine Room sign-in. The bearer token is kept in
//! `{APP_DATA}/agent/engineroom/state.json`, readable by this user only, and
//! never sent to the frontend. It travels only to the gateway that issued it,
//! over https, and redirects are never followed, so it can't reach another host.
use super::DEFAULT_SERVER_URL;
use crate::agent::{AgentError, AgentErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{Emitter, Manager};

pub const SESSION_CHANGED_EVENT: &str = "engineroom:session-changed";
const SESSION_CHANGED: &str = "Your Engine Room session changed or signed out. Send the request again.";

const STATE_FILE: &str = "state.json";
const LOGIN: &str = "api/v1/chatgsd/auth/login";
const SIGNUP_START: &str = "api/v1/chatgsd/auth/signup/start";
const SIGNUP_VERIFY: &str = "api/v1/chatgsd/auth/signup/verify";
const ME: &str = "api/v1/chatgsd/auth/me";
const LOGOUT: &str = "api/v1/chatgsd/auth/logout";
const AUTH_TIMEOUT: Duration = Duration::from_secs(30);
/// Sign-out has already happened here; revoking the token is a courtesy that shouldn't linger.
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(5);
const ERROR_MESSAGE_CHARS: usize = 300;
const DEVICE_ID_CHARS: usize = 8;

const INVALID_ADDRESS: &str = "Enter the server's address, like https://engineroom.sh.";
const INSECURE_ADDRESS: &str = "The server address must start with https://.";
const REDIRECTED: &str = "The server redirected sign-in. Redirects aren't followed.";
const UNREADABLE: &str = "The server's reply couldn't be read.";
const EXPIRED: &str = "Your Engine Room session expired. Sign in again.";
const SIGNED_OUT: &str = "Sign in to Engine Room to use its models.";

/// Serializes read-modify-write of the state file.
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRoomAccount {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRoomStatus {
    /// `ready`, `signed_out` or `error`.
    pub status: String,
    pub server_url: String,
    pub account: Option<EngineRoomAccount>,
    pub web_search: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRoomSignUpChallenge {
    pub email: String,
    pub expires_in_seconds: u64,
}

/// What a backend caller needs to reach the gateway as the signed-in user.
#[derive(Debug, Clone)]
pub struct Credentials {
    pub server_url: String,
    pub token: String,
    pub web_search: bool,
}

/// The state file. `server_url` and `device_id` outlive a session, so the
/// next sign-in goes to the same gateway under the same device name.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    server_url: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
    /// Issued by `server_url`.
    #[serde(default)]
    session: Option<Session>,
    /// Why the gateway ended the last session, shown until the next sign-in.
    #[serde(default)]
    notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    token: String,
    account: EngineRoomAccount,
    web_search: bool,
}

impl Stored {
    fn server_url(&self) -> String {
        self.server_url.clone().unwrap_or_else(|| DEFAULT_SERVER_URL.to_owned())
    }

    fn device_name(&mut self) -> String {
        let id = self.device_id.get_or_insert_with(|| {
            uuid::Uuid::new_v4().simple().to_string()[..DEVICE_ID_CHARS].to_owned()
        });
        format!("ChatGSD Mac ({id})")
    }

    fn status(&self) -> EngineRoomStatus {
        match &self.session {
            Some(session) => EngineRoomStatus {
                status: "ready".into(),
                server_url: self.server_url(),
                account: Some(session.account.clone()),
                web_search: session.web_search,
                detail: None,
            },
            None => EngineRoomStatus {
                status: "signed_out".into(),
                server_url: self.server_url(),
                account: None,
                web_search: false,
                detail: self.notice.clone(),
            },
        }
    }

    fn begin(&mut self, server_url: String, reply: LoginReply) {
        self.server_url = Some(server_url);
        self.notice = None;
        self.session = Some(Session {
            token: reply.token,
            account: reply.user,
            web_search: reply.capabilities.and_then(|c| c.web_search).unwrap_or(false),
        });
    }
}

#[derive(Deserialize)]
struct Capabilities {
    #[serde(default)]
    web_search: Option<bool>,
}

#[derive(Deserialize)]
struct LoginReply {
    token: String,
    user: EngineRoomAccount,
    #[serde(default)]
    capabilities: Option<Capabilities>,
}

#[derive(Deserialize)]
struct MeReply {
    user: EngineRoomAccount,
    #[serde(default)]
    capabilities: Option<Capabilities>,
}

#[derive(Deserialize)]
struct SignUpStartReply {
    email: String,
    expires_in_seconds: u64,
}

/// The one client every gateway request goes through. It never follows a redirect.
pub(super) fn http() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .ok()
        })
        .as_ref()
        .ok_or_else(|| "Couldn't start a secure connection.".to_owned())
}

pub(super) fn endpoint(server_url: &str, path: &str) -> String {
    format!("{server_url}/{path}")
}

/// A gateway's answer: its status, body and, for a redirect, where it pointed.
pub(super) struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
    pub location: Option<String>,
}

/// Sends one JSON request. `token` goes only in this request's header.
pub(super) async fn send(
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<Reply, String> {
    let mut request = http()?
        .request(method, url)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(timeout);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.map_err(|error| describe(&error, url))?;
    let status = response.status().as_u16();
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response.bytes().await.map_err(|error| describe(&error, url))?;
    Ok(Reply { status, body: body.to_vec(), location })
}

/// A transport failure in words the writer can act on.
pub(super) fn describe(error: &reqwest::Error, url: &str) -> String {
    let place = url::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_else(|| "the server".to_owned());
    if error.is_timeout() {
        format!("{place} took too long to answer.")
    } else if error.is_connect() {
        format!("Couldn't reach {place}. Check your connection.")
    } else {
        format!("Couldn't reach {place}: {error}")
    }
}

/// The readable part of an error body: Laravel's first validation error, else
/// its `message`, else a bare `error` string. Anything else, such as an HTML page, is ignored.
pub(super) fn message_in(body: &[u8]) -> Option<String> {
    let object: serde_json::Map<String, Value> = serde_json::from_slice(body).ok()?;
    let first_invalid = object.get("errors").and_then(Value::as_object).and_then(|errors| {
        let mut fields: Vec<_> = errors.keys().collect();
        fields.sort();
        fields
            .into_iter()
            .find_map(|field| errors[field].as_array()?.first()?.as_str())
    });
    let message = [first_invalid, object.get("message").and_then(Value::as_str), object.get("error").and_then(Value::as_str)]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|text| !text.is_empty())?;
    let mut chars = message.chars();
    let clipped: String = chars.by_ref().take(ERROR_MESSAGE_CHARS).collect();
    Some(if chars.next().is_some() { format!("{clipped}…") } else { clipped })
}

/// Visible ASCII only, so a token can't smuggle whitespace or a header break.
fn usable_token(token: &str) -> bool {
    !token.is_empty() && token.bytes().all(|byte| (0x21..0x7f).contains(&byte))
}

/// A typed or stored address as a gateway URL: https only, host lowercased, the
/// default port and trailing slashes dropped. A bare host is taken to mean https.
pub fn normalize_server_url(input: &str) -> Result<String, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err(INVALID_ADDRESS.into());
    }
    let candidate = if text.contains("://") { text.to_owned() } else { format!("https://{text}") };
    let url = url::Url::parse(&candidate).map_err(|_| INVALID_ADDRESS.to_owned())?;
    match url.scheme() {
        "https" => {}
        "http" => return Err(INSECURE_ADDRESS.into()),
        _ => return Err(INVALID_ADDRESS.into()),
    }
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(INVALID_ADDRESS.into());
    }
    let host = url.host_str().filter(|host| !host.is_empty()).ok_or(INVALID_ADDRESS)?;
    // `Url` already lowercases the host and drops https's default port.
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    let path = url.path().trim_end_matches('/');
    Ok(format!("https://{}{port}{path}", host.to_ascii_lowercase()))
}

#[derive(Clone, Copy)]
enum Attempt {
    Login,
    Start,
    Verify,
}

/// Why the gateway turned a sign-in or sign-up down, in its own words when it gave any.
fn refusal(reply: &Reply, attempt: Attempt) -> String {
    let message = message_in(&reply.body);
    let (invalid, throttled, failed) = match attempt {
        Attempt::Login => ("Check your email and password.", "Too many sign-in attempts. Try again shortly.", "The server couldn't sign you in"),
        Attempt::Start => ("Check your name, email, and password.", "Too many attempts. Try again shortly.", "The server couldn't create your account"),
        Attempt::Verify => ("That code didn't work. Check it and try again.", "Too many attempts. Try again shortly.", "The server couldn't create your account"),
    };
    let status = reply.status;
    match status {
        300..=399 => REDIRECTED.into(),
        401 => message.unwrap_or_else(|| "Invalid email or password.".into()),
        403 => message.unwrap_or_else(|| "This account isn't authorized for ChatGSD.".into()),
        404 | 405 => "This server doesn't offer ChatGSD sign-in. Check the server address.".into(),
        422 => message.unwrap_or_else(|| invalid.into()),
        429 => message.unwrap_or_else(|| throttled.into()),
        500.. => message.unwrap_or_else(|| format!("The server failed ({status}).")),
        _ => message.unwrap_or_else(|| format!("{failed} ({status}).")),
    }
}

async fn post_for_login(server_url: &str, path: &str, body: Value, attempt: Attempt) -> Result<LoginReply, String> {
    let reply = send(reqwest::Method::POST, &endpoint(server_url, path), None, Some(&body), AUTH_TIMEOUT).await?;
    if !(200..300).contains(&reply.status) {
        return Err(refusal(&reply, attempt));
    }
    serde_json::from_slice::<LoginReply>(&reply.body)
        .ok()
        .filter(|login| usable_token(&login.token))
        .ok_or_else(|| UNREADABLE.to_owned())
}

async fn login(server_url: &str, email: &str, password: &str, device_name: &str) -> Result<LoginReply, String> {
    let body = json!({ "email": email.trim(), "password": password, "device_name": device_name });
    post_for_login(server_url, LOGIN, body, Attempt::Login).await
}

async fn verify_sign_up(server_url: &str, email: &str, code: &str, device_name: &str) -> Result<LoginReply, String> {
    let body = json!({ "email": email.trim(), "code": code.trim(), "device_name": device_name });
    post_for_login(server_url, SIGNUP_VERIFY, body, Attempt::Verify).await
}

async fn start_sign_up(server_url: &str, body: Value) -> Result<EngineRoomSignUpChallenge, String> {
    let reply = send(reqwest::Method::POST, &endpoint(server_url, SIGNUP_START), None, Some(&body), AUTH_TIMEOUT).await?;
    if !(200..300).contains(&reply.status) {
        return Err(refusal(&reply, Attempt::Start));
    }
    serde_json::from_slice::<SignUpStartReply>(&reply.body)
        .ok()
        .filter(|reply| !reply.email.trim().is_empty() && reply.expires_in_seconds > 0)
        .map(|reply| EngineRoomSignUpChallenge { email: reply.email, expires_in_seconds: reply.expires_in_seconds })
        .ok_or_else(|| UNREADABLE.to_owned())
}

/// What a session check found.
enum Checked {
    Current(MeReply),
    /// The gateway refused the token; 403 may say why.
    Refused(Option<String>),
    /// Offline or a server failure: the session stays as it was.
    Unknown,
}

async fn check(server_url: &str, token: &str) -> Checked {
    let Ok(reply) = send(reqwest::Method::GET, &endpoint(server_url, ME), Some(token), None, AUTH_TIMEOUT).await else {
        return Checked::Unknown;
    };
    match reply.status {
        200..=299 => serde_json::from_slice(&reply.body).map(Checked::Current).unwrap_or(Checked::Unknown),
        401 => Checked::Refused(None),
        403 => Checked::Refused(message_in(&reply.body)),
        _ => Checked::Unknown,
    }
}

fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|error| error.to_string())?.join("agent").join("engineroom"))
}

pub(crate) fn workspace_identity(app: &tauri::AppHandle) -> Result<Option<(String,String)>,String> {
    match std::fs::read(root(app)?.join(STATE_FILE)) {
        Ok(bytes) => {
            let stored: Stored = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
            Ok(stored.session.as_ref().map(|session| (stored.server_url(), session.account.email.clone())))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

async fn load(root: &Path) -> Result<Stored, String> {
    match tokio::fs::read(root.join(STATE_FILE)).await {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| format!("Couldn't read the Engine Room sign-in: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Stored::default()),
        Err(error) => Err(format!("Couldn't read the Engine Room sign-in: {error}")),
    }
}

/// Writes beside the file and renames over it, readable by this user only.
async fn save(root: &Path, stored: &Stored) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("Couldn't save the Engine Room sign-in: {error}");
    tokio::fs::create_dir_all(root).await.map_err(failed)?;
    let bytes = serde_json::to_vec_pretty(stored).map_err(|error| error.to_string())?;
    let path = root.join(STATE_FILE);
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temporary).await.map_err(failed)?;
    tokio::io::AsyncWriteExt::write_all(&mut file, &bytes).await.map_err(failed)?;
    tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(failed)?;
    drop(file);
    tokio::fs::rename(&temporary, &path).await.map_err(failed)
}

/// Applies `change` to the saved state under the lock and saves it, returning the result.
async fn update(root: &Path, change: impl FnOnce(&mut Stored)) -> Result<Stored, String> {
    let _lock = LOCK.lock().await;
    let mut stored = load(root).await?;
    change(&mut stored);
    save(root, &stored).await?;
    Ok(stored)
}

/// Ends the session only if it still holds `token`, so a refusal of an older
/// token never signs out a session started since.
async fn end_session(root: &Path, token: &str, notice: Option<String>) -> Result<(Stored, bool), String> {
    let mut cleared = false;
    let stored = update(root, |stored| {
        if stored.session.as_ref().is_some_and(|session| session.token == token) {
            stored.session = None;
            stored.notice = notice;
            cleared = true;
        }
    })
    .await?;
    Ok((stored, cleared))
}

/// The gateway a command should use: the one the user typed, else the last one used.
fn chosen_server(typed: Option<&str>, stored: &Stored) -> Result<String, String> {
    match typed.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => normalize_server_url(text),
        None => normalize_server_url(&stored.server_url()),
    }
}

pub async fn credentials(app: &tauri::AppHandle) -> Result<Credentials, AgentError> {
    let auth = |message: &str| AgentError { kind: AgentErrorKind::Auth, message: message.to_owned() };
    let stored = load(&root(app).map_err(|error| auth(&error))?).await.map_err(|error| auth(&error))?;
    let session = stored.session.as_ref().ok_or_else(|| auth(SIGNED_OUT))?;
    Ok(Credentials {
        server_url: stored.server_url(),
        token: session.token.clone(),
        web_search: session.web_search,
    })
}

/// Fails if the writer signed out or switched gateways since `expected` was captured.
pub async fn ensure_current_session(app: &tauri::AppHandle, expected: &Credentials) -> Result<(), AgentError> {
    let current = credentials(app).await.map_err(|_| AgentError {
        kind: AgentErrorKind::Auth,
        message: SESSION_CHANGED.to_owned(),
    })?;
    if current.server_url != expected.server_url || current.token != expected.token {
        return Err(AgentError {
            kind: AgentErrorKind::Auth,
            message: SESSION_CHANGED.to_owned(),
        });
    }
    Ok(())
}

pub async fn is_ready(app: &tauri::AppHandle) -> bool {
    credentials(app).await.is_ok()
}

/// Signs out after the gateway refused `token`, so the next status reads `signed_out`
/// and the frontend immediately drops Engine Room readiness and models.
pub async fn handle_unauthorized(app: &tauri::AppHandle, token: &str, notice: Option<String>) {
    if let Ok(root) = root(app) {
        if let Ok((stored, cleared)) = end_session(&root, token, Some(notice.unwrap_or_else(|| EXPIRED.to_owned()))).await {
            if cleared {
                super::super::scope::invalidate(app);
                let _ = app.emit(SESSION_CHANGED_EVENT, stored.status());
            }
        }
    }
}

#[tauri::command]
pub async fn engineroom_status(app: tauri::AppHandle, refresh: Option<bool>) -> EngineRoomStatus {
    let failed = |detail: String| EngineRoomStatus {
        status: "error".into(),
        server_url: DEFAULT_SERVER_URL.into(),
        account: None,
        web_search: false,
        detail: Some(detail),
    };
    let root = match root(&app) {
        Ok(root) => root,
        Err(error) => return failed(error),
    };
    let stored = match load(&root).await {
        Ok(stored) => stored,
        Err(error) => return failed(error),
    };
    let Some(session) = stored.session.clone().filter(|_| refresh == Some(true)) else {
        return stored.status();
    };
    let server_url = stored.server_url();
    let refreshed = match check(&server_url, &session.token).await {
        Checked::Unknown => return stored.status(),
        Checked::Refused(notice) => end_session(&root, &session.token, Some(notice.unwrap_or_else(|| EXPIRED.to_owned())))
            .await
            .map(|(stored, cleared)| {
                if cleared {
                    super::super::scope::invalidate(&app);
                    let _ = app.emit(SESSION_CHANGED_EVENT, stored.status());
                }
                stored
            }),
        Checked::Current(me) => {
            update(&root, |stored| {
                if let Some(current) = stored.session.as_mut().filter(|current| current.token == session.token) {
                    current.account = me.user;
                    current.web_search = me.capabilities.and_then(|c| c.web_search).unwrap_or(false);
                }
            })
            .await
        }
    };
    match refreshed {
        Ok(stored) => stored.status(),
        Err(error) => failed(error),
    }
}

#[tauri::command]
pub async fn engineroom_sign_in(
    app: tauri::AppHandle,
    email: String,
    password: String,
    server_url: Option<String>,
) -> Result<EngineRoomStatus, String> {
    let root = root(&app)?;
    let mut stored = load(&root).await?;
    let server = chosen_server(server_url.as_deref(), &stored)?;
    let device_name = stored.device_name();
    let reply = login(&server, &email, &password, &device_name).await?;
    let device_id = stored.device_id.clone();
    let stored = update(&root, |stored| {
        stored.device_id = device_id;
        stored.begin(server, reply);
    })
    .await?;
    super::super::scope::invalidate(&app);
    Ok(stored.status())
}

#[tauri::command]
pub async fn engineroom_sign_up_start(
    app: tauri::AppHandle,
    name: String,
    email: String,
    password: String,
    invite_code: Option<String>,
    server_url: Option<String>,
) -> Result<EngineRoomSignUpChallenge, String> {
    let stored = load(&root(&app)?).await?;
    let server = chosen_server(server_url.as_deref(), &stored)?;
    let mut body = json!({ "name": name.trim(), "email": email.trim(), "password": password });
    if let Some(code) = invite_code.as_deref().map(str::trim).filter(|code| !code.is_empty()) {
        body["invite_code"] = json!(code);
    }
    start_sign_up(&server, body).await
}

#[tauri::command]
pub async fn engineroom_sign_up_verify(
    app: tauri::AppHandle,
    email: String,
    code: String,
    server_url: Option<String>,
) -> Result<EngineRoomStatus, String> {
    let root = root(&app)?;
    let mut stored = load(&root).await?;
    let server = chosen_server(server_url.as_deref(), &stored)?;
    let device_name = stored.device_name();
    let reply = verify_sign_up(&server, &email, &code, &device_name).await?;
    let device_id = stored.device_id.clone();
    let stored = update(&root, |stored| {
        stored.device_id = device_id;
        stored.begin(server, reply);
    })
    .await?;
    super::super::scope::invalidate(&app);
    Ok(stored.status())
}

/// Signs out here at once, then asks the gateway to revoke the token. Offline, that ask is skipped.
#[tauri::command]
pub async fn engineroom_sign_out(app: tauri::AppHandle) -> Result<EngineRoomStatus, String> {
    let root = root(&app)?;
    let mut ended = None;
    let stored = update(&root, |stored| {
        ended = stored.session.take();
        stored.notice = None;
    })
    .await?;
    super::super::scope::invalidate(&app);
    if let Some(session) = ended {
        let url = endpoint(&stored.server_url(), LOGOUT);
        let _ = send(reqwest::Method::POST, &url, Some(&session.token), None, LOGOUT_TIMEOUT).await;
    }
    Ok(stored.status())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        std::env::temp_dir().join(format!("chatgsd-engineroom-auth-{}", uuid::Uuid::new_v4()))
    }

    fn login_reply(token: &str) -> LoginReply {
        LoginReply {
            token: token.into(),
            user: EngineRoomAccount { name: "Ada".into(), email: "ada@example.com".into() },
            capabilities: Some(Capabilities { web_search: Some(true) }),
        }
    }

    #[test]
    fn server_addresses_are_https_only_and_canonical() {
        assert_eq!(normalize_server_url("engineroom.sh").unwrap(), "https://engineroom.sh");
        assert_eq!(normalize_server_url("  https://EngineRoom.SH:443/ ").unwrap(), "https://engineroom.sh");
        assert_eq!(normalize_server_url("https://er.example.com:8443/gateway///").unwrap(), "https://er.example.com:8443/gateway");
        assert_eq!(normalize_server_url("http://engineroom.sh").unwrap_err(), INSECURE_ADDRESS);
        for refused in [
            "",
            "ftp://engineroom.sh",
            "https://ada:secret@engineroom.sh",
            "https://ada@engineroom.sh",
            "https://engineroom.sh/?next=evil",
            "https://engineroom.sh/#top",
            "https://",
        ] {
            assert_eq!(normalize_server_url(refused).unwrap_err(), INVALID_ADDRESS, "{refused:?}");
        }
    }

    #[test]
    fn laravel_errors_read_as_their_first_validation_message() {
        let body = br#"{"message":"The given data was invalid.","errors":{"password":["Too short."],"email":["Already taken."]}}"#;
        assert_eq!(message_in(body).as_deref(), Some("Already taken."));
        assert_eq!(message_in(br#"{"message":"  Forbidden  "}"#).as_deref(), Some("Forbidden"));
        assert_eq!(message_in(br#"{"message":"","error":"Bad token"}"#).as_deref(), Some("Bad token"));
        assert_eq!(message_in(b"<html>502</html>"), None);
        let long = format!(r#"{{"message":"{}"}}"#, "x".repeat(400));
        let clipped = message_in(long.as_bytes()).unwrap();
        assert_eq!(clipped.chars().count(), ERROR_MESSAGE_CHARS + 1);
        assert!(clipped.ends_with('…'));
    }

    #[test]
    fn tokens_with_whitespace_or_control_bytes_are_unusable() {
        assert!(usable_token("1|abcDEF123"));
        assert!(!usable_token(""));
        assert!(!usable_token("abc def"));
        assert!(!usable_token("abc\r\nX-Evil: 1"));
        assert!(!usable_token("tökén"));
    }

    // A redirect could carry the bearer token to whatever host it names.
    #[tokio::test]
    async fn redirects_are_refused_and_the_token_never_reaches_the_other_host() {
        let elsewhere = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let elsewhere_url = format!("http://{}/stolen", elsewhere.server_addr());
        let gateway = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let gateway_url = format!("http://{}", gateway.server_addr());
        let answering = std::thread::spawn(move || {
            let mut authorizations = Vec::new();
            for _ in 0..2 {
                let request = gateway.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
                authorizations.push(
                    request.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.to_string()),
                );
                let location = tiny_http::Header::from_bytes("Location", elsewhere_url.as_bytes()).unwrap();
                request.respond(tiny_http::Response::empty(302).with_header(location)).unwrap();
            }
            authorizations
        });

        assert_eq!(login(&gateway_url, "ada@example.com", "pw", "ChatGSD Mac (test)").await.err().as_deref(), Some(REDIRECTED));
        assert!(matches!(check(&gateway_url, "secret-token").await, Checked::Unknown), "a redirected check keeps the session");

        let authorizations = answering.join().unwrap();
        assert_eq!(authorizations, [None, Some("Bearer secret-token".to_owned())]);
        assert!(elsewhere.recv_timeout(Duration::from_millis(300)).unwrap().is_none(), "nothing followed the redirect");
    }

    #[tokio::test]
    async fn sign_in_refusals_use_the_gateways_words() {
        let gateway = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", gateway.server_addr());
        let answering = std::thread::spawn(move || {
            for (status, body) in [
                (422, r#"{"errors":{"email":["Use your work email."]}}"#),
                (401, "{}"),
                (404, "<html>Not found</html>"),
                (200, r#"{"token":"has space","user":{"name":"Ada","email":"ada@example.com"}}"#),
                (200, r#"{"token":"1|tok","user":{"name":"Ada","email":"ada@example.com"},"capabilities":{"web_search":true}}"#),
            ] {
                let request = gateway.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
                request.respond(tiny_http::Response::from_string(body).with_status_code(status)).unwrap();
            }
        });
        let attempt = || login(&url, " ada@example.com ", "pw", "ChatGSD Mac (test)");
        assert_eq!(attempt().await.err().as_deref(), Some("Use your work email."));
        assert_eq!(attempt().await.err().as_deref(), Some("Invalid email or password."));
        assert!(attempt().await.err().unwrap().contains("doesn't offer ChatGSD sign-in"));
        assert_eq!(attempt().await.err().as_deref(), Some(UNREADABLE));
        let reply = attempt().await.unwrap();
        assert_eq!((reply.token.as_str(), reply.capabilities.and_then(|c| c.web_search)), ("1|tok", Some(true)));
        answering.join().unwrap();
    }

    #[tokio::test]
    async fn sessions_save_privately_and_sign_out_keeps_the_server_and_device() {
        let root = temp_root();
        let mut device = None;
        let stored = update(&root, |stored| {
            let name = stored.device_name();
            device = stored.device_id.clone();
            assert_eq!(name, format!("ChatGSD Mac ({})", device.as_deref().unwrap()));
            stored.begin("https://er.example.com".into(), login_reply("1|tok"));
        })
        .await
        .unwrap();
        assert_eq!(stored.status().status, "ready");
        assert_eq!(device.as_deref().map(str::len), Some(DEVICE_ID_CHARS));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(root.join(STATE_FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        let loaded = load(&root).await.unwrap();
        assert_eq!(loaded.session.as_ref().map(|s| s.token.as_str()), Some("1|tok"));
        let status = loaded.status();
        assert!(status.web_search);
        assert!(!serde_json::to_string(&status).unwrap().contains("1|tok"), "the token never reaches the frontend");

        // A refusal of an older token leaves a newer session alone.
        let (kept, cleared) = end_session(&root, "0|old", Some("expired".into())).await.unwrap();
        assert!(!cleared);
        assert_eq!(kept.status().status, "ready");

        let (ended, cleared) = end_session(&root, "1|tok", Some(EXPIRED.into())).await.unwrap();
        assert!(cleared);
        let status = ended.status();
        assert_eq!((status.status.as_str(), status.detail.as_deref()), ("signed_out", Some(EXPIRED)));
        let reloaded = load(&root).await.unwrap();
        assert_eq!(reloaded.server_url.as_deref(), Some("https://er.example.com"));
        assert_eq!(reloaded.device_id, device);
        assert!(reloaded.session.is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_typed_server_wins_over_the_last_one_used() {
        let stored = Stored { server_url: Some("https://er.example.com".into()), ..Default::default() };
        assert_eq!(chosen_server(None, &stored).unwrap(), "https://er.example.com");
        assert_eq!(chosen_server(Some("  "), &stored).unwrap(), "https://er.example.com");
        assert_eq!(chosen_server(Some("other.example.com/"), &stored).unwrap(), "https://other.example.com");
        assert_eq!(chosen_server(None, &Stored::default()).unwrap(), DEFAULT_SERVER_URL);
    }
}
