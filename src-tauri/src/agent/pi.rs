//! Pi is an optional local research worker. Use the user's installed agent
//! core with one attachment search tool, no coding session or account.
use super::{events, mcp, scope, AgentEvent, RunContext};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::{Path, PathBuf}, process::Stdio, time::Duration};
use tauri::AppHandle;
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader}, process::Command};

pub(super) const PREFIX: &str = "pi-omlx:";
const WORKER: &str = concat!(include_str!("pi_worker.mjs"), "\nawait runFromStdin();");
const UNAVAILABLE: &str = "Pi is unavailable. Check the Pi and Node installation or choose a direct oMLX worker.";
const FAILED: &str = "Pi did not finish the local assignment.";
const LIMIT: u64 = 1024 * 1024;

struct Runtime {
    node: PathBuf,
    package: PathBuf,
}

fn package_root(executable: &Path) -> Option<PathBuf> {
    // An npm installation links bin/pi to the CLI inside the package.
    let executable = executable.canonicalize().ok()?;
    for folder in executable.ancestors().skip(1).take(4) {
        let Ok(raw) = std::fs::read(folder.join("package.json")) else { continue };
        let manifest: Value = serde_json::from_slice(&raw).ok()?;
        if manifest["name"] == "@earendil-works/pi-coding-agent"
            && manifest["dependencies"]["@earendil-works/pi-agent-core"].is_string()
        {
            return Some(folder.to_owned());
        }
    }
    None
}

async fn runtime() -> Option<Runtime> {
    let path = mcp::search_path().await;
    let absolute = std::env::join_paths(std::env::split_paths(path).filter(|p| p.is_absolute())).ok()?;
    let cwd = std::env::temp_dir();
    let pi = which::which_in("pi", Some(&absolute), &cwd).ok()?;
    let node = which::which_in("node", Some(&absolute), &cwd).ok()?;
    Some(Runtime { node, package: package_root(&pi)? })
}

#[tauri::command]
pub async fn agent_pi_research_available(app: AppHandle, scope_token: String) -> Result<bool, String> {
    if scope::current(&app)?.token != scope_token {
        return Err("Workspace or account changed.".into());
    }
    Ok(runtime().await.is_some())
}

#[derive(Deserialize)]
struct Answer {
    model: String,
    text: String,
}

fn answer(line: &[u8], id: &str) -> Result<String, String> {
    let result: Answer = serde_json::from_slice(line).map_err(|_| FAILED)?;
    if result.model != id || result.text.trim().is_empty() {
        return Err(FAILED.into());
    }
    Ok(result.text)
}

pub(super) async fn complete(
    app: &AppHandle, ctx: &RunContext, id: &str, prompt: &str, sources: &[String],
) -> Result<String, String> {
    if ctx.citation_review || sources.is_empty() || sources.len() > 8
        || sources.iter().any(|text| text.len() > 512_000)
    {
        return Err("Pi needs a local worker assignment with attached sources.".into());
    }
    let Runtime { node, package } = runtime().await.ok_or(UNAVAILABLE)?;
    scope::check(app, ctx)?;
    // The only code on the command line is our embedded adapter. Neither
    // user text nor filenames enter argv. Dropping a cancelled task kills Node.
    let input = serde_json::to_vec(&json!({ "id": id, "prompt": prompt, "sources": sources })).map_err(|_| FAILED)?;
    let mut child = Command::new(node).env_clear().current_dir(package)
        .args(["--input-type=module", "--eval", WORKER])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|_| UNAVAILABLE)?;
    let run = async {
        let mut stdin = child.stdin.take().ok_or(FAILED)?;
        stdin.write_all(&input).await.map_err(|_| FAILED)?;
        drop(stdin);
        let stdout = child.stdout.take().ok_or(FAILED)?;
        let mut reader = BufReader::new(stdout.take(LIMIT + 1));
        let mut line = Vec::new();
        let mut result = None;
        let mut count = 0;
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line).await.map_err(|_| FAILED)? == 0 { break; }
            if reader.get_ref().limit() == 0 || result.is_some() { return Err(FAILED.to_owned()); }
            if line == b"search\n" {
                count += 1;
                if count > 3 { return Err(FAILED.to_owned()); }
                scope::check(app, ctx)?;
                let call_id = format!("attachment-search-{count}");
                events::emit(app, &ctx.run_id, AgentEvent::ToolCall {
                    call_id: call_id.clone(), name: "search_sources".into(), input: json!({}),
                });
                events::emit(app, &ctx.run_id, AgentEvent::ToolResult {
                    call_id, ok: true, output: "Searched attached sources.".into(),
                });
            } else {
                result = Some(answer(&line, id)?);
            }
        }
        if !child.wait().await.map_err(|_| FAILED)?.success() { return Err(FAILED.to_owned()); }
        result.ok_or_else(|| FAILED.to_owned())
    };
    tokio::time::timeout(Duration::from_secs(165), run).await
        .map_err(|_| "Pi timed out on this local assignment.".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_malformed_or_wrong_model_replies() {
        assert!(answer(b"no", "small").is_err());
        assert!(answer(br#"{"model":"large","text":"{}"}"#, "small").is_err());
        assert!(answer(br#"{"model":"small","text":" "}"#, "small").is_err());
        assert_eq!(answer(br#"{"model":"small","text":"{}"}"#, "small").unwrap(), "{}");
    }

    #[test]
    fn does_not_treat_an_unrelated_program_as_pi() {
        assert!(package_root(&std::env::current_exe().unwrap()).is_none());
    }
}
