use super::{account, transport::Server};
use serde_json::json;

pub(crate) const MODEL: &str = "gpt-6.2-sol";
pub(crate) const EFFORT: &str = "high";

pub(crate) async fn complete(app: &tauri::AppHandle, system: &str, document: &str) -> Result<String, String> {
    let mut changed = account::ACCOUNT_CHANGED.subscribe();
    tokio::select! {
        result = classify(app, system, document) => result,
        _ = changed.changed() => Err("The ChatGPT account changed. Run the reading lens again.".into()),
    }
}

async fn classify(app: &tauri::AppHandle, system: &str, document: &str) -> Result<String, String> {
    let mut server = Server::acquire(app, false).await?;
    let email = account::read_cached(&mut server).await?
        .ok_or("Sign in with ChatGPT to find main ideas and risks.")?;
    if !account::account(app, email).await?.plan_notice_seen {
        return Err("Confirm ChatGPT plan use in the sidebar to find main ideas and risks.".into());
    }
    let started = server.rpc("thread/start", json!({
        "model": MODEL, "cwd": server.cwd, "ephemeral": true,
        "sandbox": "read-only", "approvalPolicy": "never", "environments": [],
        "baseInstructions": system, "dynamicTools": []
    })).await?;
    if started["model"].as_str() != Some(MODEL) {
        return Err("The reading lens's validated ChatGPT model is unavailable.".into());
    }
    let thread = started["thread"]["id"].as_str().ok_or("Codex returned no classification thread.")?.to_owned();
    server.rpc("turn/start", json!({
        "threadId": thread, "model": MODEL, "effort": EFFORT,
        "input": [{"type": "text", "text": document, "text_elements": []}],
        "approvalPolicy": "never", "sandboxPolicy": {"type": "readOnly", "networkAccess": false},
        "serviceTierForTurn": "default"
    })).await?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);
    let mut answer = String::new();
    loop {
        let message = tokio::time::timeout_at(deadline, server.next()).await
            .map_err(|_| "Finding main ideas and risks took too long.".to_owned())??;
        if message.get("id").is_some() {
            server.reject(&message).await?;
            return Err("The classifier requested an operation instead of answering.".into());
        }
        let params = &message["params"];
        if params["threadId"] != thread { continue; }
        match message["method"].as_str().unwrap_or_default() {
            "item/started" | "item/completed" => {
                match params["item"]["type"].as_str() {
                    Some("userMessage" | "reasoning") => {},
                    Some("agentMessage") => {
                        if message["method"] == "item/completed" {
                            answer = params["item"]["text"].as_str().unwrap_or_default().to_owned();
                        }
                    },
                    _ => return Err("The reading classifier attempted to use a tool.".into()),
                }
            },
            "turn/completed" => {
                super::turn_result(&params["turn"]).map_err(|error| error.message)?;
                if answer.trim().is_empty() { return Err("The reading classifier returned no answer.".into()); }
                return Ok(answer);
            },
            _ => {},
        }
    }
}
