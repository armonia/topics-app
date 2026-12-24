//! The door through which the session tracker writes the thread: the import of
//! an adopted CLI session (`server/boot/tracker.ts`).

use std::sync::{Arc, Weak};

use serde_json::{json, Value};
use topics_server_chat_around::utils::topics::topic_by_session_key;
use topics_server_claude_code::api::Error;
use topics_server_claude_code::ports::session::{ImportSink, ToolResolution};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{Message, Thread, ThreadError};

use crate::wire::chat::ports::Topics;
use crate::wire::claude_code::TrackerImportSink;
use crate::App;

/// Runs `work` on a connection of its own: these calls are synchronous.
fn with_thread<T>(app: &Weak<App>, work: impl FnOnce(&App, &Connection, &Thread<'_>) -> Result<T, ThreadError>) -> Result<T, String> {
    let app = app.upgrade().ok_or("the server is stopping")?;
    let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
    let path = app
        .ctx
        .db
        .read_blocking(|db| Ok(db.path().map(str::to_string)))
        .map_err(|e| e.to_string())?
        .filter(|p| !p.is_empty())
        .ok_or("the database has no file")?;
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    let done = work(&app, &db, &prompt.thread(&db)).map_err(|e| e.to_string());
    done
}

/// Entries that are not objects are no message.
fn messages(values: &[Value]) -> Vec<Message> {
    values.iter().filter_map(|v| v.as_object().cloned()).collect()
}

struct Sink(Weak<App>);

impl Sink {
    fn run<T>(&self, work: impl FnOnce(&App, &Connection, &Thread<'_>) -> Result<T, ThreadError>) -> Result<T, Error> {
        with_thread(&self.0, work).map_err(Error)
    }
}

impl ImportSink for Sink {
    fn last_message_id(&self, session_key: &str) -> Result<Option<String>, Error> {
        self.run(|_, db, _| {
            Ok(db.query_row("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1", [session_key], |r| r.get(0)).optional()?)
        })
    }

    fn append_messages(&self, session_key: &str, values: &[Value]) -> Result<(), Error> {
        self.run(|_, _, thread| thread.append_imported_messages(session_key, &messages(values)))
    }

    fn resolve_tool_result(&self, session_key: &str, resolution: &ToolResolution) -> Result<(), Error> {
        let (result, error) = match resolution.is_error {
            true => ("", Some(resolution.result.as_str())),
            false => (resolution.result.as_str(), None),
        };
        self.run(|_, _, thread| thread.update_tool_call_result(session_key, &resolution.tool_use_id, result, error, None, false, None).map(drop))
    }

    fn topic_id_for_session_key(&self, session_key: &str) -> Result<Option<String>, Error> {
        self.run(|_, db, _| Ok(db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional()?))
    }

    fn announce_thread_changed(&self, session_key: &str) -> Result<(), Error> {
        self.run(|app, db, _| {
            if let Some(topic) = topic_by_session_key(db, &Topics, session_key)? {
                app.ctx.events.publish(json!({ "type": "topic:updated", "topic": topic }));
            }
            Ok(())
        })
    }
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(TrackerImportSink(Arc::new(Sink(Arc::downgrade(app))))));
}
