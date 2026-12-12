use super::{expression::ExpressionUpdate, skills::SkillOffer, AgentErrorKind};
use serde::Serialize;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::Emitter;

static NEXT_EVENT_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEvent {
    Session {
        session_id: String,
    },
    ComputerUnavailable {
        message: String,
        permissions: Vec<super::computer_permissions::ComputerPermission>,
    },
    TextDelta {
        text: String,
    },
    /// Streamed reasoning / thinking summary from Codex or Antigravity.
    ThinkingDelta {
        text: String,
    },
    ToolCall {
        call_id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        call_id: String,
        ok: bool,
        output: String,
    },
    /// A file the engine changed with its own tools, outside ChatGSD's note editing.
    FileChange {
        call_id: String,
        path: String,
        edit: FileEdit,
    },
    Expression(ExpressionUpdate),
    /// A skill found on the web, for the user to review and save from a card.
    SkillOffer(SkillOffer),
    /// Live status update from a coordinated subagent / swarm worker.
    Subagent(super::subagents::SubagentEvent),
    /// The run's whole swarm board after a post, shown on its newest swarm card.
    SwarmBoard {
        entries: Vec<super::subagents::SwarmNote>,
    },
    Done {
        stop_reason: String,
    },
    Error {
        kind: AgentErrorKind,
        message: String,
    },
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchKind {
    Add,
    Delete,
    Update,
}

/// What an engine reported about a file it changed.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "format", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum FileEdit {
    /// As Codex reports it: a unified diff for an update, the file's text for an add or delete.
    Patch { kind: PatchKind, diff: String },
    /// The text before and after, as ACP reports it; `before` is absent for a new file.
    Text { before: Option<String>, after: String },
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventEnvelope<'a> {
    run_id: &'a str,
    seq: u64,
    event: AgentEvent,
}

pub fn emit(app: &tauri::AppHandle, run_id: &str, event: AgentEvent) {
    let seq = NEXT_EVENT_SEQ.fetch_add(1, Ordering::Relaxed);
    let _ = app.emit("agent:event", EventEnvelope { run_id, seq, event });
}
/// What the panel keeps of a tool's result. A long one keeps its opening and its
/// end, where research lists the pages it opened. Work outside the notes (a
/// connected service, a command, an engine's own tools) keeps enough for the
/// panel to check what the agent quotes from it, a whole source file or meeting
/// summary included.
pub fn recorded_output(tool: &str, text: &str) -> String {
    if super::tools::note_read(tool) {
        return excerpt(text, 1_500, 1_000);
    }
    source_excerpt(text)
}

pub(super) fn run_output(ctx: &super::RunContext, tool: &str, text: &str) -> String {
    if ctx.investigation {
        // Reads are already paged. A second cut can remove evidence the model saw.
        text.to_owned()
    } else {
        recorded_output(tool, text)
    }
}

fn source_excerpt(text: &str) -> String {
    excerpt(text, 18_000, 12_000)
}

fn excerpt(text: &str, head: usize, tail: usize) -> String {
    let count = text.chars().count();
    if count <= head + tail {
        return text.to_owned();
    }
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(count - tail).collect();
    format!("{start}\n…\n{end}")
}

/// Responses may qualify a namespaced function as `scratch.<tool>` or `mcp_scratch_<tool>`.
pub fn canonical_tool_name(raw: &str) -> &str {
    raw.strip_prefix("scratch.")
        .or_else(|| raw.strip_prefix("mcp_scratch_"))
        .unwrap_or(raw)
}

#[cfg(test)]
mod tests {
    #[test]
    fn investigation_keeps_the_end_of_a_full_read() {
        let ctx = crate::agent::RunContext {
            investigation: true,
            read_only: true,
            ..Default::default()
        };
        let note = format!("{}\nAn exception applies.", "a".repeat(33_000));
        assert_eq!(super::run_output(&ctx, "read_notes", &note), note);
    }

    #[test]
    fn outside_work_keeps_enough_to_check_quotes_and_note_reads_keep_a_glimpse() {
        let meeting = "Decision: ship the clone.\n".repeat(600);
        assert_eq!(super::recorded_output("mcp_call", &meeting), meeting);
        assert_eq!(super::recorded_output("shell_command", &meeting), meeting);
        let note = super::recorded_output("read_document", &meeting);
        assert!(note.chars().count() < 2_600 && note.ends_with("ship the clone.\n"));
        let report = format!("{}\nSources:\nhttps://example.com/study", "a".repeat(40_000));
        let kept = super::recorded_output("research", &report);
        assert!(kept.starts_with(&"a".repeat(18_000)) && kept.ends_with("https://example.com/study"));
    }
    use super::{AgentEvent, EventEnvelope};
    use crate::agent::expression::{Expression, ExpressionUpdate};
    use serde_json::json;

    #[test]
    fn expression_event_preserves_run_scope_and_wire_fields() {
        let envelope = EventEnvelope {
            run_id: "current-run",
            seq: 1,
            event: AgentEvent::Expression(ExpressionUpdate {
                expression: Expression::Curious,
                sentiment: 0.25,
                intensity: 0.75,
            }),
        };

        assert_eq!(
            serde_json::to_value(envelope).unwrap(),
            json!({
                "runId": "current-run",
                "seq": 1,
                "event": {
                    "type": "expression",
                    "expression": "curious",
                    "sentiment": 0.25,
                    "intensity": 0.75
                }
            })
        );
    }

    #[test]
    fn thinking_delta_serializes_with_expected_wire_fields() {
        let envelope = EventEnvelope {
            run_id: "current-run",
            seq: 2,
            event: AgentEvent::ThinkingDelta {
                text: "Checking the draft structure.".into(),
            },
        };
        assert_eq!(
            serde_json::to_value(envelope).unwrap(),
            json!({
                "runId": "current-run",
                "seq": 2,
                "event": {
                    "type": "thinking_delta",
                    "text": "Checking the draft structure."
                }
            })
        );
    }
}
