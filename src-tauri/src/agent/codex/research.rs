//! Research has its own ephemeral Codex thread and only hosted search plus the
//! application's public-URL page reader. No editor, filesystem or computer tools.
use serde_json::{json, Value};
use url::Url;
use super::{account, dynamic_tool, other, turn_result, transport::Server};
use super::super::{events::{self, AgentEvent}, profile, prompt, scope, skills, tools::{scope_allows, web_fetch_spec, ToolOutput}, web, AgentError, RunContext};

const MAX_SITES: usize = 6;
const MAX_STEPS: usize = 80;
const COMPANION_MAX_STEPS: usize = 6;

struct ResearchResult {
    output: ToolOutput,
    sources: Vec<String>,
}
impl ResearchResult {
    fn error(message: impl Into<String>) -> Self {
        Self { output: ToolOutput::error(message), sources: Vec::new() }
    }
}

fn source_key(address: &str) -> Option<String> {
    let mut url = web::http_url(address).ok()?;
    url.set_fragment(None);
    Some(url.to_string())
}

fn record_source(sources: &mut Vec<String>, address: &str) {
    if let Some(key) = source_key(address) {
        if !sources.contains(&key) { sources.push(key); }
    }
}

/// One run's use of the research role, the same whichever engine holds the
/// conversation: a check-in gets one request, and an evidence card may cite
/// only pages research opened in this run.
#[derive(Default)]
pub(in crate::agent) struct Research {
    asked: bool,
    opened: Vec<String>,
}

impl Research {
    /// Runs one `research` call. `model` is a Codex model, or `None` for the account's default.
    pub async fn ask(&mut self, app: &tauri::AppHandle, ctx: &RunContext, model: Option<&str>, call_id: &str, args: &Value) -> Result<ToolOutput, AgentError> {
        if ctx.read_only && !ctx.investigation && self.asked {
            return Ok(ToolOutput::error("Background writing help permits one focused research request."));
        }
        self.asked = true;
        let result = run(app, ctx, model, call_id, args).await?;
        self.opened.extend(result.sources);
        Ok(result.output)
    }

    /// Whether an `offer_writing_help` call may be shown as it stands.
    pub fn admits(&self, offer: &Value) -> Result<(), String> {
        validate_evidence_sources(offer, &self.opened)
    }
}

/// An evidence card can only link to pages opened successfully in this run.
/// A model-authored summary is still a claim to assess, not proof of support.
fn validate_evidence_sources(args: &Value, opened: &[String]) -> Result<(), String> {
    if args["kind"] != "evidence" { return Ok(()); }
    let sources = args["sources"].as_array().filter(|items| items.len() <= 3)
        .ok_or("Evidence needs one to three sources opened by research in this run.")?;
    if sources.is_empty() {
        let claim = args["quote"].as_str().filter(|quote| !quote.trim().is_empty());
        if claim.is_some() && args["trace"].as_array().is_some_and(|steps| steps.iter().any(|step| {
            step["role"] == "tensions" && step["source"].is_null() && step["quote"].as_str() == claim
        })) {
            return Ok(());
        }
        return Err("Only a reasoning-only Challenge can omit sources. Mark the exact claim in the note as a tensions step.".into());
    }
    for source in sources {
        let key = source["url"].as_str().and_then(source_key)
            .ok_or("An evidence source needs a valid HTTP or HTTPS URL.")?;
        if !opened.contains(&key) {
            return Err("Research must successfully open each evidence source in this run before offering it.".into());
        }
    }
    Ok(())
}

fn step_limit(read_only: bool) -> usize {
    if read_only { COMPANION_MAX_STEPS } else { MAX_STEPS }
}

fn note_site(sites: &mut Vec<Url>, address: &str) {
    let Some(url) = web::http_url(address).ok() else { return; };
    let Some(mut segments) = url.path_segments() else { return; };
    let first = segments.next().filter(|segment| !segment.is_empty());
    let base = match first {
        Some(first) if segments.next().is_some() => url.join(&format!("/{first}/")),
        _ => url.join("/"),
    };
    if let Ok(base) = base {
        if sites.len() < MAX_SITES && !sites.contains(&base) { sites.push(base); }
    }
}

async fn published_skills(app: &tauri::AppHandle, sites: &[Url]) -> String {
    let indexes = futures_util::future::join_all(sites.iter().map(|site| web::discover(web::PUBLIC, site))).await;
    let installed = skills::installed_names(app).await;
    let mut listed = Vec::new();
    let mut lines = Vec::new();
    for entry in indexes.iter().flat_map(|entries| entries.iter()) {
        if !installed.contains(&entry.name) && !listed.contains(&entry.url.as_str()) {
            listed.push(entry.url.as_str());
            lines.push(format!("- {}: {}\n  {}", entry.name, entry.description, entry.url));
        }
    }
    if lines.is_empty() { return String::new(); }
    format!("\n\nSkills published by consulted sites. If relevant, call offer_skill with the URL; the user decides whether to install:\n{}", lines.join("\n"))
}

async fn run(app: &tauri::AppHandle, ctx: &RunContext, model: Option<&str>, call_id: &str, args: &Value) -> Result<ResearchResult, AgentError> {
    if !ctx.web_access || !ctx.scope.research { return Ok(ResearchResult::error("Internet access is off for this message")); }
    let Some(question) = args["question"].as_str().map(str::trim).filter(|question| !question.is_empty()) else {
        return Ok(ResearchResult::error("question must be a nonempty string"));
    };
    let mut server = Server::acquire(app, false).await.map_err(other)?;
    if account::read_cached(&mut server).await.map_err(other)?.is_none() { return Err(super::auth("Sign in with ChatGPT to research")); }
    scope::check(app, ctx).map_err(other)?;
    let spec = web_fetch_spec();
    let fetch = dynamic_tool(spec.name, spec.description, spec.parameters);
    let started = server.rpc("thread/start", json!({"model":model,"cwd":server.cwd,"ephemeral":true,"sandbox":"read-only","approvalPolicy":"on-request","environments":[],"baseInstructions":prompt::research_instructions(ctx.research_brief.as_deref()),"config":{"web_search":"live"},"dynamicTools":[fetch]})).await.map_err(other)?;
    let thread = started["thread"]["id"].as_str().ok_or_else(|| other("Codex returned no research thread ID"))?.to_owned();
    let companion = ctx.read_only && !ctx.investigation;
    let question = if ctx.investigation {
        format!("{question}\n\nOpen primary sources with web_fetch. Include exact supporting excerpts and URLs, conflicting evidence and gaps. Do not discover skills.")
    } else if companion {
        format!("{question}\n\nThis is a focused background writing check. Use at most six search/page-read steps. Open the primary pages with web_fetch before relying on them. Return a short report with source URLs, what each establishes, and what remains uncertain. Do not discover skills.")
    } else { question.to_owned() };
    let question = if ctx.investigation { question } else { format!("{}{question}", profile::context(app, &ctx.scope).await) };
    scope::check(app, ctx).map_err(other)?;
    let started = server.rpc("turn/start", json!({"threadId":thread,"input":[{"type":"text","text":question,"text_elements":[]}],"sandboxPolicy":{"type":"readOnly","networkAccess":false},"approvalPolicy":"on-request"})).await.map_err(other)?;
    let turn = started["turn"]["id"].as_str().ok_or_else(|| other("Codex returned no research turn ID"))?.to_owned();
    let mut pages = web::Pages::default();
    let mut sites = Vec::new();
    let mut report = String::new();
    let mut sources = Vec::new();
    let limit = step_limit(companion);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    let mut steps = 0;
    let mut calls = std::collections::HashSet::new();
    loop {
        let message = if companion {
            tokio::time::timeout_at(deadline, server.next()).await
                .map_err(|_| other("The background evidence check reached its time limit."))?
                .map_err(other)?
        } else { server.next().await.map_err(other)? };
        let params = &message["params"];
        if message.get("id").is_some() {
            if message["method"] != "item/tool/call" || params["threadId"] != thread || params["turnId"] != turn || params["tool"] != "web_fetch" {
                server.reject(&message).await.map_err(other)?;
                continue;
            }
            let id = params["callId"].as_str().ok_or_else(|| other("Codex returned no research call ID"))?;
            if !calls.insert(id.to_owned()) { return Err(other("Codex repeated a page-read call; it was not replayed")); }
            steps += 1;
            if steps > limit { return Err(other("Research reached its search and page-read limit. Ask a narrower question.")); }
            let event_id = format!("{call_id}.{id}");
            scope::check(app, ctx).map_err(other)?;
            events::emit(app, &ctx.run_id, AgentEvent::ToolCall { call_id: event_id.clone(), name: "web_fetch".into(), input: params["arguments"].clone() });
            let (result, read) = web::fetch_tool(web::PUBLIC, &mut pages, &params["arguments"]).await;
            scope::check(app, ctx).map_err(other)?;
            if let Some(url) = read {
                note_site(&mut sites, url.as_str());
                record_source(&mut sources, url.as_str());
                // A successfully resolved redirect also admits the requested alias.
                if let Some(requested) = params["arguments"]["url"].as_str() {
                    record_source(&mut sources, requested);
                }
            }
            let output = if ctx.investigation { events::run_output(ctx, "web_fetch", &result.text) } else { result.text.chars().take(2000).collect() };
            events::emit(app, &ctx.run_id, AgentEvent::ToolResult { call_id: event_id, ok: result.ok, output });
            server.send(json!({"id":message["id"],"result":{"success":result.ok,"contentItems":[{"type":"inputText","text":result.text}]}})).await.map_err(other)?;
            continue;
        }
        if params["threadId"] != thread { continue; }
        if message["method"] == "item/completed" && params["turnId"] == turn {
            let item = &params["item"];
            if item["type"] == "agentMessage" {
                let text = item["text"].as_str().ok_or_else(|| other("Codex returned an invalid research report"))?;
                if !report.is_empty() { report.push_str("\n\n"); }
                report.push_str(text);
            }
            if item["type"] == "webSearch" {
                scope::check(app, ctx).map_err(other)?;
                steps += 1;
                if steps > limit { return Err(other("Research reached its search and page-read limit. Ask a narrower question.")); }
                let action = &item["action"];
                if let Some(address) = action["url"].as_str() { note_site(&mut sites, address); }
                let id = format!("{call_id}.{}", item["id"].as_str().unwrap_or("search"));
                events::emit(app, &ctx.run_id, AgentEvent::ToolCall { call_id: id.clone(), name: "web_search".into(), input: action.clone() });
                events::emit(app, &ctx.run_id, AgentEvent::ToolResult { call_id: id, ok: true, output: action.to_string().chars().take(2000).collect() });
            }
        }
        if message["method"] == "turn/completed" && params["turn"]["id"] == turn {
            scope::check(app, ctx).map_err(other)?;
            turn_result(&params["turn"])?;
            if report.trim().is_empty() { return Ok(ResearchResult::error("The research assistant had nothing to report. Ask a narrower question.")); }
            // Citations are ordinary Markdown URLs in Codex assistant messages;
            // include them in skill-discovery sites as well as explicit opens.
            for word in report.split_whitespace() {
                let address = word.trim_matches(|character: char| matches!(character, '(' | ')' | '[' | ']' | '<' | '>' | ',' | '.'));
                if let Some(index) = address.find("https://").or_else(|| address.find("http://")) { note_site(&mut sites, &address[index..]); }
            }
            if !ctx.read_only && scope_allows(&ctx.scope, "offer_skill") {
                report.push_str(&published_skills(app, &sites).await);
                scope::check(app, ctx).map_err(other)?;
            }
            if !sources.is_empty() {
                report.push_str("\n\nPages opened successfully in this run (eligible for evidence cards):\n");
                report.push_str(&sources.join("\n"));
            }
            return Ok(ResearchResult { output: ToolOutput::ok(report), sources });
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evidence_requires_pages_opened_in_the_same_run() {
        let offer = |url| json!({"kind":"evidence","sources":[{"title":"Study","url":url,"excerpt":"The reported result."}]});
        let mut opened = Vec::new();
        assert!(validate_evidence_sources(&offer("https://example.com/study"), &opened).is_err());
        record_source(&mut opened, "https://example.com/study");
        assert!(validate_evidence_sources(&offer("https://example.com/study#results"), &opened).is_ok());
        assert!(validate_evidence_sources(&offer("https://example.com/other"), &opened).is_err());
        assert!(validate_evidence_sources(&offer("javascript:alert(1)"), &opened).is_err());
        assert!(validate_evidence_sources(&json!({"kind":"evidence","sources":[]}), &opened).is_err());
        assert!(validate_evidence_sources(&json!({"kind":"question","sources":[]}), &[]).is_ok());
        assert!(validate_evidence_sources(&offer("https://example.com/study"), &[]).is_err(), "a fresh run has no inherited proof");
    }

    #[test]
    fn reasoning_only_challenges_require_a_tension_at_the_claim_and_never_bypass_the_ledger() {
        let mut offer = json!({"kind":"evidence","quote":"Buyers will pay.","sources":[],
            "trace":[{"quote":"Buyers will pay.","source":null,"role":"tensions"}]});
        let mut research = Research::default();
        assert!(research.admits(&offer).is_ok());
        for invalid in [json!({"quote":"Other claim.","role":"tensions"}),
            json!({"quote":"Buyers will pay.","role":"supports"}),
            json!({"quote":"Buyers will pay.","role":"tensions","source":"turn-1"})] {
            let mut other = offer.clone();
            other["trace"][0] = invalid;
            assert!(research.admits(&other).is_err());
        }
        offer["sources"] = json!([{"url":"https://example.com/study"}]);
        assert!(research.admits(&offer).is_err());
        record_source(&mut research.opened, "https://example.com/study");
        assert!(research.admits(&offer).is_ok());
    }

    #[test]
    fn fetched_redirect_aliases_are_canonicalized_and_deduplicated() {
        let mut opened = Vec::new();
        record_source(&mut opened, "https://EXAMPLE.com:443/original#section");
        record_source(&mut opened, "https://example.com/final");
        record_source(&mut opened, "https://example.com/original");
        assert_eq!(opened, ["https://example.com/original", "https://example.com/final"]);
        let offer = json!({"kind":"evidence","sources":[{"url":"https://example.com/original"},{"url":"https://example.com/final"}]});
        assert!(validate_evidence_sources(&offer, &opened).is_ok());
    }

    #[test]
    fn granting_research_does_not_grant_skill_discovery() {
        let mut scope = scope::WorkspaceProfile { isolated: true, skills: false, research: true, ..Default::default() };
        assert!(scope_allows(&scope, "research"));
        assert!(!scope_allows(&scope, "offer_skill"));
        scope.skills = true;
        assert!(scope_allows(&scope, "offer_skill"));
        scope.research = false;
        assert!(!scope_allows(&scope, "offer_skill"));
    }

    #[test]
    fn background_research_has_a_smaller_budget() {
        assert_eq!(step_limit(true), 6);
        assert!(step_limit(false) > step_limit(true));
    }
}
