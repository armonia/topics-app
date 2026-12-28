//! A chat's sub-agents changed under it: its task map in the attention state is
//! rewritten whole and the windows refetch its background
//! (`syncChatBackgroundTasks` and `announceBackgroundChanged` of
//! `server/boot/tracker.ts`).

use std::sync::{Arc, Mutex, PoisonError};

use serde_json::json;
use topics_server_attention::api::{
    chat_background_changed, topic_subject, with_command_task, with_external_waits, with_subagent_task, AttentionStore, ExternalWaits,
    TaskMap,
};
use topics_server_attention::ports::SessionSubjects;
use topics_server_core::{js, rusqlite::OptionalExtension};
use topics_server_fleet::api::commands::Commands;
use topics_server_subagents::Subagents;

use crate::wire::claude_code::ClaudeCodeEngine;
use crate::App;

struct Topic(String);

impl SessionSubjects for Topic {
    fn subject_for_session_key(&self, _session_key: &str) -> Option<String> {
        Some(self.0.clone())
    }

    fn card_for_session(&self, _session_key: &str) -> Option<String> {
        None
    }
}

/// The task map the store holds for a subject, by task id.
fn held(store: &mut AttentionStore, subject: &str) -> TaskMap {
    let mut row = store.get_attention(subject);
    let mut map = TaskMap::new();
    for mut task in row["background"].as_array_mut().map(std::mem::take).unwrap_or_default() {
        if let Some(id) = task.as_object_mut().and_then(|t| t.remove("id")).and_then(|id| id.as_str().map(str::to_string)) {
            map.insert(id, task);
        }
    }
    map
}

/// Blocking: call it off the async threads, and with no sub-agent lock held.
pub(super) fn sync(app: &Arc<App>, session_key: &str) {
    let topic = app.ctx.db.read_blocking(|db| {
        db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)).optional()
    });
    // A parent with no topic is a terminal: no chat waits.
    let topic_id = match topic {
        Ok(Some(id)) => id,
        Ok(None) => return,
        Err(error) => {
            eprintln!("[subagents] topic of a waiting chat: {error}");
            return;
        }
    };
    match (app.services.find::<Mutex<AttentionStore>>(), app.services.find::<Subagents>()) {
        (Some(store), Some(subagents)) => {
            let owed = subagents.runtime().wake_state(session_key);
            let commands = app.services.find::<Commands>().map_or("none", |c| c.command_wake_state(session_key, None).as_str());
            // The CLI's snapshot wins over the held map, even when it lists nothing.
            let listed = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).map(|p| p.attention_background(session_key).tasks);
            let external = app.services.find::<Mutex<ExternalWaits>>().map(|w| w.lock().unwrap_or_else(PoisonError::into_inner).of(session_key));
            let subject = topic_subject(&topic_id);
            let at = js::iso_time(js::now_ms());
            let mut store = store.lock().unwrap_or_else(PoisonError::into_inner);
            let base = listed.unwrap_or_else(|| held(&mut store, &subject));
            let base = with_command_task(&base, commands, &at).tasks;
            let base = with_subagent_task(&base, owed, &at).tasks;
            let tasks = with_external_waits(&base, &external.unwrap_or_default());
            chat_background_changed(&mut store, &Topic(subject), session_key, &tasks);
        }
        _ => super::say_once("not wired: server-attention::AttentionStore (a chat's waits are not rewritten)"),
    }
    app.ctx.events.publish(json!({ "type": "background:changed", "topicId": topic_id, "sessionKey": session_key }));
}

#[cfg(test)]
mod frame_tests {
    #[tokio::test(flavor = "multi_thread")]
    async fn a_chat_whose_waits_changed_is_told_to_the_windows() {
        let (app, heard) = crate::wire::nodes::heard_app("waits").await;
        app.ctx.db.write(|db| db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x')", []).map(drop)).await.unwrap();
        let inside = app.clone();
        tokio::task::spawn_blocking(move || super::sync(&inside, "topic:t")).await.unwrap();
        assert_eq!(heard.first("background:changed").await["topicId"], "t");
    }
}
