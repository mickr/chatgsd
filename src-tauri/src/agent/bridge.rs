use super::tools::ToolOutput;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio::sync::oneshot;

struct Pending {
    window_label: String,
    run_id: String,
    sender: oneshot::Sender<ToolOutput>,
}
#[derive(Default)]
pub struct ToolBridge {
    pending: Mutex<HashMap<String, Pending>>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolRequest<'a> {
    request_id: &'a str,
    run_id: &'a str,
    name: &'a str,
    args: Value,
}
impl ToolBridge {
    /// Ask the frontend to run `name`. `timeout` is `None` for tools that wait on
    /// the user (ask_user); those end only when answered or the run is cancelled.
    pub async fn execute(
        &self,
        app: &tauri::AppHandle,
        run_id: &str,
        name: &str,
        args: Value,
        timeout: Option<Duration>,
    ) -> ToolOutput {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        {
            let state = app.state::<super::AgentState>();
            let runs = state.runs.lock().expect("agent runs mutex");
            let Some(run) = runs.get(run_id) else {
                return ToolOutput::error("This agent run has ended");
            };
            self.pending.lock().expect("agent tools mutex").insert(
                request_id.clone(),
                Pending {
                    window_label: run.window_label.clone(),
                    run_id: run_id.into(),
                    sender,
                },
            );
            if app
                .emit_to(
                    tauri::EventTarget::webview_window(&run.window_label),
                    "agent:tool-request",
                    ToolRequest {
                        request_id: &request_id,
                        run_id,
                        name,
                        args,
                    },
                )
                .is_err()
            {
                self.pending
                    .lock()
                    .expect("agent tools mutex")
                    .remove(&request_id);
                return ToolOutput::error("ChatGSD could not reach the editor");
            }
        }
        let response = match timeout {
            Some(limit) => tokio::time::timeout(limit, receiver).await.ok(),
            None => Some(receiver.await),
        };
        self.pending
            .lock()
            .expect("agent tools mutex")
            .remove(&request_id);
        match response {
            Some(Ok(output)) => output,
            Some(Err(_)) => ToolOutput::error("This agent run has ended"),
            None => {
                ToolOutput::error("ChatGSD did not respond. Re-read the document and try again.")
            }
        }
    }
    pub fn respond(&self, window_label: &str, request_id: &str, output: ToolOutput) {
        let mut pending = self.pending.lock().expect("agent tools mutex");
        if pending.get(request_id).is_some_and(|request| request.window_label == window_label) {
            if let Some(request) = pending.remove(request_id) {
                let _ = request.sender.send(output);
            }
        }
    }
    pub fn cleanup(&self, run_id: &str) {
        self.pending
            .lock()
            .expect("agent tools mutex")
            .retain(|_, request| request.run_id != run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_window_cannot_consume_the_owning_windows_reply() {
        let bridge = ToolBridge::default();
        let (sender, mut receiver) = oneshot::channel();
        bridge.pending.lock().unwrap().insert("read".into(), Pending {
            run_id: "run".into(), window_label: "owner".into(), sender,
        });
        bridge.respond("idle", "read", ToolOutput::error("unknown run"));
        assert!(matches!(receiver.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        bridge.respond("owner", "read", ToolOutput { ok: true, text: "source".into() });
        assert_eq!(receiver.try_recv().unwrap().text, "source");
    }
}
