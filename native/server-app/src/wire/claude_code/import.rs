//! The import sweep's sink (`boot/tracker.ts`, `importSink`): the chat thread of
//! `server-prompt`, over the one database writer.

use std::sync::Weak;

use serde_json::{json, Map, Value};
use tokio::runtime::Handle;
use topics_server_chat::checks::global_orchestrator_session::list_global_orchestrator_topic_ids;
use topics_server_chat::external::chat_tools;
use topics_server_chat_around::ports::TopicPorts;
use topics_server_chat_around::utils::topics::topic_by_session_key;
use topics_server_claude_code::api::Error;
use topics_server_claude_code::ports::session::{ImportSink, ToolResolution};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::write_transaction;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::{LoadOpts, Thread, ThreadError};

use crate::App;

pub(super) struct Sink {
    pub app: Weak<App>,
    pub runtime: Handle,
}

struct Topics;

impl TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(list_global_orchestrator_topic_ids(db))
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(chat_tools::limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        chat_tools::read_chat_tools(Some(db), session_key)
    }
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error(error.to_string())
}

impl Sink {
    fn parts(&self) -> Result<(std::sync::Arc<App>, std::sync::Arc<PromptService>), Error> {
        let app = self.app.upgrade().ok_or_else(|| Error("the server is closing".into()))?;
        let prompt = app.services.find::<PromptService>().ok_or_else(|| Error("not wired: server-prompt::service::PromptService".into()))?;
        Ok((app, prompt))
    }

    fn read<T>(&self, work: impl FnOnce(&Thread<'_>) -> Result<T, ThreadError>) -> Result<T, Error> {
        let (app, prompt) = self.parts()?;
        app.ctx.db.read_blocking(|db| Ok(work(&prompt.thread(db)))).map_err(failed)?.map_err(failed)
    }

    /// The tracker calls from blocking threads: the writer is waited for there.
    fn write<T: Send + 'static>(&self, work: impl FnOnce(&Thread<'_>) -> Result<T, ThreadError> + Send + 'static) -> Result<T, Error> {
        let (app, prompt) = self.parts()?;
        let db = app.ctx.db.clone();
        let run = || self.runtime.block_on(db.write(move |db| Ok(work(&prompt.thread(db)))));
        let done = if Handle::try_current().is_ok() { tokio::task::block_in_place(run) } else { run() };
        done.map_err(failed)?.map_err(failed)
    }
}

impl ImportSink for Sink {
    fn last_message_id(&self, session_key: &str) -> Result<Option<String>, Error> {
        self.read(|t| {
            let thread = t.load_active_thread(session_key, LoadOpts::LEAN)?;
            Ok(thread.last().and_then(|m| m.get("id")).and_then(Value::as_str).map(str::to_owned))
        })
    }

    fn append_messages(&self, session_key: &str, messages: &[Value]) -> Result<(), Error> {
        // All or none, as the thread writes them: a row that is not one stops the batch.
        let mut rows: Vec<Map<String, Value>> = messages
            .iter()
            .map(|m| m.as_object().cloned().ok_or_else(|| Error("an imported message is not an object".into())))
            .collect::<Result<_, _>>()?;
        let key = session_key.to_owned();
        self.write(move |t| {
            write_transaction(t.db, || {
                // The parent was read before this write had its turn: a row may have come since.
                if let Some(first) = rows.first_mut() {
                    first.insert("parentId".into(), t.last_active_id(&key)?.into());
                }
                t.append_imported_messages(&key, &rows)
            })
        })
    }

    fn resolve_tool_result(&self, session_key: &str, resolution: &ToolResolution) -> Result<(), Error> {
        let (key, call) = (session_key.to_owned(), resolution.tool_use_id.clone());
        let (result, is_error) = (resolution.result.clone(), resolution.is_error);
        self.write(move |t| {
            let (text, error) = if is_error { ("", Some(result.as_str())) } else { (result.as_str(), None) };
            t.update_tool_call_result(&key, &call, text, error, None, false, None).map(|_| ())
        })
    }

    fn topic_id_for_session_key(&self, session_key: &str) -> Result<Option<String>, Error> {
        let (app, _) = self.parts()?;
        app.ctx
            .db
            .read_blocking(|db| match db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)) {
                Ok(id) => Ok(Some(id)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(error) => Err(error),
            })
            .map_err(failed)
    }

    /// `topic:updated` is what an open pane reconciles its thread on.
    fn announce_thread_changed(&self, session_key: &str) -> Result<(), Error> {
        let (app, _) = self.parts()?;
        let topic = app.ctx.db.read_blocking(|db| topic_by_session_key(db, &Topics, session_key)).map_err(failed)?;
        if let Some(topic) = topic {
            app.ctx.events.publish(json!({ "type": "topic:updated", "topic": topic }));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
    use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

    #[tokio::test(flavor = "multi_thread")]
    async fn imported_turns_reach_the_thread_and_a_late_result_patches_its_call() {
        let dir = std::env::temp_dir().join(format!("wire-claude-import-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).unwrap();
        let path = database.opened().path.clone();
        database.close(&SystemEnv).unwrap();
        let bun = Bun::new(1, "test");
        let ctx = Ctx {
            db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
            home: dir.clone(),
            data_dir: dir.clone(),
            caller: Caller::unknown(),
            bun: bun.clone(),
            events: Events::new(bun),
        };
        let app = App::build(ctx, dir.clone(), 0);
        let sink = Sink { app: std::sync::Arc::downgrade(&app), runtime: Handle::current() };
        let checked = app.clone();
        tokio::task::spawn_blocking(move || {
            assert_eq!(sink.last_message_id("k").unwrap(), None);
            let rows = [
                json!({ "id": "a", "role": "user", "content": "hello", "timestamp": "2026-01-01T00:00:00.000Z" }),
                json!({ "id": "b", "role": "assistant", "content": "", "parentId": "a", "timestamp": "2026-01-01T00:00:01.000Z",
                        "toolCalls": [{ "id": "call", "name": "Bash", "args": {}, "status": "running" }] }),
            ];
            sink.append_messages("k", &rows).unwrap();
            assert_eq!(sink.last_message_id("k").unwrap().as_deref(), Some("b"));
            assert!(sink.append_messages("k", &[json!("not a row")]).is_err());
            let result = ToolResolution { tool_use_id: "call".into(), result: "done".into(), is_error: false };
            sink.resolve_tool_result("k", &result).unwrap();
            let stored: String = checked.ctx.db.read_blocking(|db| db.query_row("SELECT tool_calls FROM messages WHERE id = 'b'", [], |r| r.get(0))).unwrap();
            assert!(stored.contains("\"result\":\"done\""), "{stored}");
            assert_eq!(sink.topic_id_for_session_key("k").unwrap(), None);
            sink.announce_thread_changed("k").unwrap();
        })
        .await
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
