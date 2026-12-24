//! A change of model, engine, autonomy or effort on a chat whose CLI is up
//! (`refreshAndSay` of `server/lib/background-notice.ts`).

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::Author;
use topics_server_providers::api::ConfigRefresh;
use topics_server_shared::ports::{NoticeContext, SystemClock};
use topics_server_shared::server::background_notice::{owed_changes_of, BackgroundNotices, NoticeTarget};

use super::host::Host;
use super::ports::provider_for;
use crate::App;

struct Notices {
    app: Arc<App>,
}

impl NoticeContext for Notices {
    fn has_active_stream(&self, session_key: &str) -> bool {
        self.app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    fn append_local_message(&self, session_key: &str, role: &str, content: &str, blocks: &[Value]) -> Result<String, String> {
        let host = Host::new(&self.app, self.app.ctx.clone());
        let (key, role, content) = (session_key.to_string(), role.to_string(), content.to_string());
        let blocks = Value::Array(blocks.to_vec());
        let row = host.thread_write(move |t| t.append_local_message(&key, &role, &content, &Author::default(), Some(&blocks), None));
        row.and_then(|r| r.get("id").and_then(Value::as_str).map(str::to_string)).ok_or_else(|| "the notice was not written".to_string())
    }

    fn broadcast_to_all(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
}

/// Blocking. Never fails the request: the change is saved either way, and the
/// next natural respawn applies it.
pub(super) fn after_config_change(host: &Host, topic: &Value, autonomy_before: &Value, model_before: &Value, effort_changed: bool) {
    let text = |name: &str| topic[name].as_str().unwrap_or_default().to_string();
    let session_key = text("sessionKey");
    if session_key.is_empty() {
        return;
    }
    // A chat with no engine resolved has no process to respawn.
    let Some(provider) = provider_for(&host.app, Some(topic)) else { return };
    let before = serde_json::json!({ "autonomy": autonomy_before, "model": model_before });
    let owed = owed_changes_of(&before, topic, effort_changed);
    let target = NoticeTarget { session_key, topic_id: text("id") };
    let notices = Arc::new(BackgroundNotices::new(Arc::new(SystemClock), Arc::new(Notices { app: host.app.clone() })));
    let refresh = |key: &str, changes: &[String]| {
        Ok(provider.refresh_session_config(key, changes).and_then(|r| (r == ConfigRefresh::DeferredBackground).then(|| "deferred-background".to_string())))
    };
    if let Err(error) = notices.refresh_and_say(refresh, &target, &owed) {
        eprintln!("[topics] refreshSessionConfig failed for {}: {error}", target.session_key);
    }
    // A notice waits for the open turn to close before it is written.
    if notices.next_deadline().is_some() {
        tokio::runtime::Handle::current().spawn(async move {
            while let Some(due) = notices.next_deadline() {
                tokio::time::sleep(Duration::from_millis((due - now_ms()).max(0) as u64 + 1)).await;
                let pass = notices.clone();
                if tokio::task::spawn_blocking(move || pass.run_due()).await.is_err() {
                    break;
                }
            }
        });
    }
}
