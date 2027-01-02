//! A change of model, engine, autonomy or effort on a chat whose CLI is up
//! (`refreshAndSay` of `server/lib/background-notice.ts`).

use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::Author;
use topics_server_providers::api::ConfigRefresh;
use topics_server_providers::Provider;
use topics_server_shared::ports::{NoticeContext, SystemClock};
use topics_server_shared::server::background_notice::{owed_changes_of, BackgroundNotices, NoticeTarget};

use super::host::Host;
use super::ports::provider_for;
use crate::App;

/// Weak: the one holding these notices lives inside the server it points to.
struct Notices {
    app: Weak<App>,
}

/// The one holder of the chats' notices: the stop notice of a turn takes the
/// closed work that is still waiting from the same place it was posted to.
fn notices_of(app: &Arc<App>) -> Arc<BackgroundNotices> {
    app.services.get_or_put(|| BackgroundNotices::new(Arc::new(SystemClock), Arc::new(Notices { app: Arc::downgrade(app) })))
}

impl NoticeContext for Notices {
    fn has_active_stream(&self, session_key: &str) -> bool {
        let prompt = self.app.upgrade().and_then(|app| app.services.find::<PromptService>());
        prompt.is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    fn append_local_message(&self, session_key: &str, role: &str, content: &str, blocks: &[Value]) -> Result<String, String> {
        let app = self.app.upgrade().ok_or("the server is closing")?;
        let host = Host::new(&app, app.ctx.clone());
        let (key, role, content) = (session_key.to_string(), role.to_string(), content.to_string());
        let blocks = Value::Array(blocks.to_vec());
        let row = host.thread_write(move |t| t.append_local_message(&key, &role, &content, &Author::default(), Some(&blocks), None));
        row.and_then(|r| r.get("id").and_then(Value::as_str).map(str::to_string)).ok_or_else(|| "the notice was not written".to_string())
    }

    fn broadcast_to_all(&self, frame: Value) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(frame);
        }
    }
}

/// Says in the chat that the background work of a reaped session was closed.
pub(crate) fn post_closed_work(app: &Arc<App>, session_key: &str, topic_id: &str, closed: &[(Vec<String>, String, bool)]) {
    let notices = notices_of(app);
    let target = NoticeTarget { session_key: session_key.to_string(), topic_id: topic_id.to_string() };
    for (tasks, why, cron) in closed {
        let mut facts = serde_json::json!({ "kind": "background-notice", "event": "closed", "tasks": tasks, "why": why });
        if *cron {
            facts["cron"] = true.into();
        }
        if let Err(error) = notices.post_background_notice(&target, &facts) {
            eprintln!("[chat-reattach] {session_key}: the closed work is not said: {error}");
        }
    }
    if notices.next_deadline().is_some() {
        tokio::runtime::Handle::current().spawn(write_when_due(notices));
    }
}

/// Says in the chat which changes its running CLI has not taken yet
/// (`observeConfigOwed`). Inside a runtime, off its async threads.
pub(crate) fn post_owed_changes(app: &Arc<App>, session_key: &str, topic_id: &str, changes: &[String]) {
    let notices = notices_of(app);
    let target = NoticeTarget { session_key: session_key.to_string(), topic_id: topic_id.to_string() };
    if let Err(error) = notices.notice_owed_changes(&target, Some("deferred-background"), changes) {
        eprintln!("[topics] {session_key}: the owed changes are not said: {error}");
    }
    if notices.next_deadline().is_some() {
        tokio::runtime::Handle::current().spawn(write_when_due(notices));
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
    let notices = notices_of(&host.app);
    let refresh = |key: &str, changes: &[String]| {
        Ok(provider.refresh_session_config(key, changes).and_then(|r| (r == ConfigRefresh::DeferredBackground).then(|| "deferred-background".to_string())))
    };
    if let Err(error) = notices.refresh_and_say(refresh, &target, &owed) {
        eprintln!("[topics] refreshSessionConfig failed for {}: {error}", target.session_key);
    }
    // A notice waits for the open turn to close before it is written.
    if notices.next_deadline().is_some() {
        tokio::runtime::Handle::current().spawn(write_when_due(notices));
    }
}

/// `refreshAndSay` for one change asked with a slash command: `pending` when it
/// waits for background work to end, with the line that says so in the chat. Blocking.
pub(crate) fn refresh_and_say_change(app: &Arc<App>, topic: &Value, provider: &dyn Provider, what: &str) -> Option<&'static str> {
    let text = |name: &str| topic[name].as_str().unwrap_or_default().to_string();
    let target = NoticeTarget { session_key: text("sessionKey"), topic_id: text("id") };
    let notices = notices_of(app);
    let refresh = |key: &str, changes: &[String]| {
        Ok(provider.refresh_session_config(key, changes).and_then(|r| (r == ConfigRefresh::DeferredBackground).then(|| "deferred-background".to_string())))
    };
    let said = notices.refresh_and_say(refresh, &target, &[(what.to_string(), true)]);
    // A notice waits for the open turn to close before it is written.
    if notices.next_deadline().is_some() {
        tokio::runtime::Handle::current().spawn(write_when_due(notices));
    }
    said.map_err(|error| eprintln!("[topics] refreshSessionConfig failed for {}: {error}", target.session_key)).ok().and_then(|p| p.pending)
}

/// The timers of the notices: nobody else runs them.
async fn write_when_due(notices: Arc<BackgroundNotices>) {
    while let Some(due) = notices.next_deadline() {
        tokio::time::sleep(Duration::from_millis((due - now_ms()).max(0) as u64 + 1)).await;
        let pass = notices.clone();
        if tokio::task::spawn_blocking(move || pass.run_due()).await.is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use serde_json::json;

    use super::*;

    #[derive(Default)]
    struct Chat {
        streaming: AtomicBool,
        rows: Mutex<Vec<String>>,
    }

    impl NoticeContext for Chat {
        fn has_active_stream(&self, _session_key: &str) -> bool {
            self.streaming.load(Ordering::SeqCst)
        }
        fn append_local_message(&self, session_key: &str, _role: &str, _content: &str, _blocks: &[Value]) -> Result<String, String> {
            self.rows.lock().unwrap().push(session_key.to_string());
            Ok("row".into())
        }
        fn broadcast_to_all(&self, _frame: Value) {}
    }

    #[tokio::test]
    async fn a_notice_held_by_an_open_turn_is_written_once_it_closes() {
        let chat = Arc::new(Chat { streaming: AtomicBool::new(true), ..Chat::default() });
        let notices = Arc::new(BackgroundNotices::new(Arc::new(SystemClock), chat.clone()));
        let target = NoticeTarget { session_key: "topic:a".into(), topic_id: "a".into() };
        notices.post_background_notice(&target, &json!({ "event": "deferred", "change": "model" })).unwrap();
        let writing = tokio::spawn(write_when_due(notices));
        assert!(chat.rows.lock().unwrap().is_empty());
        chat.streaming.store(false, Ordering::SeqCst);
        tokio::time::timeout(Duration::from_secs(10), writing).await.expect("the timer runs").unwrap();
        assert_eq!(*chat.rows.lock().unwrap(), ["topic:a"]);
    }

    /// A stop that lands while the closed work still waits for its turn takes it
    /// into the stop notice: it looks where the notice was posted.
    #[tokio::test(flavor = "multi_thread")]
    async fn closed_work_that_waits_is_found_where_the_stop_looks() {
        let app = crate::wire::nodes::test_app("one-notice-holder");
        crate::wire::prompt::start(&app);
        let prompt = app.services.get::<PromptService>();
        let writer = prompt.clone();
        app.ctx.db.write(move |db| Ok(writer.streams().start_stream(&writer.thread(db), "topic:a", "m1", None, false, false))).await.expect("open turn");
        post_closed_work(&app, "topic:a", "a", &[(vec!["build".into()], "idle".into(), false)]);
        let held = app.services.find::<BackgroundNotices>().expect("installed").take_closed_notices("topic:a");
        assert_eq!(held.len(), 1, "{held:?}");
    }
}
