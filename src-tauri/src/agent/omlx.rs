//! Local drafting, review and optional Pi workers for supplied research material.
//! The renderer picks a model, never a host, URL, file or credential.
use super::{events, prompt, scope, AgentError, AgentErrorKind, AgentEvent, RunContext, RunResult};
use reqwest::{redirect::Policy, Client, RequestBuilder};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::AppHandle;

const API: &str = "http://127.0.0.1:8000/v1";
pub(super) const PREFIX: &str = "omlx:";
const UNAVAILABLE: &str = "Couldn’t reach oMLX on 127.0.0.1:8000. Check the local server and reconnect.";
const LIMIT: usize = 1024 * 1024;

fn client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .build()
        .map_err(|_| UNAVAILABLE.into())
}

async fn response(request: RequestBuilder) -> Result<Value, String> {
    let mut reply = request.send().await.map_err(|err| {
        if err.is_timeout() { "The local model timed out. Try a shorter question or fewer sources." } else { UNAVAILABLE }
    })?;
    let status = reply.status();
    if !status.is_success() {
        return Err(format!("oMLX returned HTTP {}. Check the local server and model.", status.as_u16()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(|_| UNAVAILABLE)? {
        if bytes.len() + chunk.len() > LIMIT {
            return Err("The local response was too large.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid response from oMLX.".into())
}

async fn catalog(client: &Client, api: &str) -> Result<Vec<String>, String> {
    let data = response(client.get(format!("{api}/models")).timeout(Duration::from_secs(4))).await?;
    let mut ids = Vec::new();
    for model in data["data"].as_array().ok_or("Invalid oMLX catalog.")? {
        if let Some(id) = model["id"].as_str().filter(|id| {
            !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
        }) {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_owned());
            }
        }
    }
    if ids.is_empty() {
        return Err("No models listed by oMLX. Add a model and reconnect.".into());
    }
    Ok(ids)
}

#[tauri::command]
pub async fn agent_local_research_models(app: AppHandle, scope_token: String) -> Result<Vec<String>, String> {
    if scope::current(&app)?.token != scope_token {
        return Err("Workspace or account changed.".into());
    }
    catalog(&client()?, API).await
}

fn selected(ctx: &RunContext) -> Result<&str, String> {
    if !ctx.research_task || !ctx.investigation || !ctx.read_only || ctx.web_access || ctx.computer_access {
        return Err("oMLX only accepts research on supplied material.".into());
    }
    ctx.model.as_deref().and_then(|id| id.strip_prefix(PREFIX).or_else(|| id.strip_prefix(super::pi::PREFIX)))
        .filter(|id| !id.is_empty()).ok_or_else(|| "Choose an oMLX model.".into())
}

fn content(reply: &Value, id: &str) -> Result<String, String> {
    if reply["model"] != id {
        return Err("A different local model answered. Reconnect to oMLX.".into());
    }
    let choice = &reply["choices"][0];
    if choice["finish_reason"] != "stop" || !choice["message"]["tool_calls"].is_null()
        && !choice["message"]["tool_calls"].as_array().is_some_and(Vec::is_empty) {
        return Err("Incomplete oMLX response. Try a shorter question or fewer sources.".into());
    }
    let text = choice["message"]["content"].as_str().map(str::trim).filter(|s| !s.is_empty())
        .ok_or("The local model returned no text.")?;
    Ok(text.into())
}

// Constrain the shape, never the judgment. Plain JSON mode can return a valid
// array of strings in place of the remaining checks after the first verdict.
// citationReview.ts still verifies all IDs, coverage and independent passes.
fn response_format(review: bool) -> Value {
    if !review {
        return json!({ "type": "json_object" });
    }
    let citation = json!({
        "type": "object", "additionalProperties": false, "required": ["id", "verdict", "reason"],
        "properties": {
            "id": { "type": "string" },
            "verdict": { "type": "string", "enum": ["supports", "partial", "contradicts", "unrelated", "inconclusive"] },
            "reason": { "type": "string" }
        }
    });
    let check = json!({
        "type": "object", "additionalProperties": false, "required": ["id", "citations", "covered"],
        "properties": {
            "id": { "type": "string" },
            "citations": { "type": "array", "items": citation },
            "covered": { "type": "boolean" }
        }
    });
    json!({
        "type": "json_schema",
        "json_schema": { "name": "citation_checks", "strict": true, "schema": {
            "type": "object", "additionalProperties": false, "required": ["checks"],
            "properties": { "checks": { "type": "array", "items": check } }
        }}
    })
}

async fn complete(app: &AppHandle, ctx: &RunContext, question: &str, sources: &[String]) -> Result<(), String> {
    let id = selected(ctx)?;
    let client = client()?;
    // A running server can replace its loaded models between discovery and dispatch.
    if !catalog(&client, API).await?.iter().any(|model| model == id) {
        return Err("The selected oMLX model is no longer available. Reconnect to choose another.".into());
    }
    scope::check(app, ctx)?;
    if ctx.model.as_deref().is_some_and(|m| m.starts_with(super::pi::PREFIX)) {
        let text = super::pi::complete(app, ctx, id, question, sources).await?;
        scope::check(app, ctx)?;
        events::emit(app, &ctx.run_id, AgentEvent::TextDelta { text });
        return Ok(());
    }
    let body = json!({
        "model": id, "temperature": 0.0, "max_tokens": 4096, "stream": false,
        "response_format": response_format(ctx.citation_review), "chat_template_kwargs": {"enable_thinking": false},
        "messages": [
            {"role": "system", "content": prompt::instructions(ctx, &[], false)},
            {"role": "user", "content": question}
        ],
    });
    let reply = response(client.post(format!("{API}/chat/completions"))
        .timeout(Duration::from_secs(165)).json(&body)).await?;
    let text = content(&reply, id)?;
    scope::check(app, ctx)?;
    events::emit(app, &ctx.run_id, AgentEvent::TextDelta { text });
    Ok(())
}

pub(super) async fn run(app: &AppHandle, ctx: &RunContext, question: &str, sources: &[String]) -> RunResult {
    complete(app, ctx, question, sources).await.map_err(|message| AgentError { kind: AgentErrorKind::Other, message })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_reviewer_uses_the_structured_check_contract() {
        assert_eq!(response_format(false), json!({ "type": "json_object" }));
        let format = response_format(true);
        let check = &format["json_schema"]["schema"]["properties"]["checks"]["items"];
        assert_eq!(check["required"], json!(["id", "citations", "covered"]));
        let item = &check["properties"]["citations"]["items"];
        assert_eq!(item["required"], json!(["id", "verdict", "reason"]));
        assert_eq!(item["properties"]["verdict"]["enum"],
            json!(["supports", "partial", "contradicts", "unrelated", "inconclusive"]));
    }

    #[test]
    fn only_local_source_assignments_can_use_omlx() {
        let mut ctx = RunContext { model: Some("omlx:demo".into()), ..Default::default() };
        assert!(selected(&ctx).is_err());
        ctx.investigation = true;
        ctx.research_task = true;
        ctx.read_only = true;
        assert_eq!(selected(&ctx).unwrap(), "demo");
        ctx.web_access = true;
        assert!(selected(&ctx).is_err());
        ctx.web_access = false;
        ctx.model = Some("er:demo".into());
        assert!(selected(&ctx).is_err());
    }

    #[test]
    fn local_results_must_finish_on_the_selected_model_without_tools() {
        let mut reply = json!({"model": "reader", "choices": [{"finish_reason":"stop","message":{"content":"{}"}}]});
        assert_eq!(content(&reply, "reader").unwrap(), "{}");
        assert!(content(&reply, "other").is_err());
        reply["choices"][0]["finish_reason"] = json!("length");
        assert!(content(&reply, "reader").is_err());
        reply["choices"][0]["finish_reason"] = json!("stop");
        reply["choices"][0]["message"]["tool_calls"] = json!([{"name":"some_tool"}]);
        assert!(content(&reply, "reader").is_err());
    }

    #[tokio::test]
    async fn local_requests_never_follow_a_redirect_or_echo_server_errors() {
        let gateway = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let elsewhere = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", gateway.server_addr());
        let target = format!("http://{}/outside", elsewhere.server_addr());
        let worker = std::thread::spawn(move || {
            let request = gateway.recv().unwrap();
            assert_eq!(request.url(), "/v1/models");
            request.respond(tiny_http::Response::from_string("private body").with_status_code(307)
                .with_header(tiny_http::Header::from_bytes("Location", target).unwrap())).unwrap();
        });
        let error = catalog(&client().unwrap(), &url).await.unwrap_err();
        assert!(error.contains("307") && !error.contains("private body"));
        worker.join().unwrap();
        assert!(elsewhere.try_recv().unwrap().is_none());
    }
}
