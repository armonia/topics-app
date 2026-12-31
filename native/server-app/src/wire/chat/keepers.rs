//! The keepers on a timer: the transcripts of the sessions that can still be
//! resumed, and the side questions nobody closed.

use std::sync::Arc;
use std::time::Duration;

use tokio::runtime::Handle;
use topics_server_chat::external::transcript_keeper::keep_live_transcripts;
use topics_server_chat::ports::{SideHost, SideTopic};
use topics_server_chat::resume::side_question::cleanup_stale_side_questions;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;

use super::resume::open_connection;
use crate::wire::review::ChatWiring;
use crate::App;

const TRANSCRIPT_KEEP_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// `SIDE_QUESTION_TOPIC_PREFIX` (`shared/chat-fork.ts`).
const SIDE_QUESTION_PREFIX: &str = "side-question-";

struct Side {
    app: Arc<App>,
    handle: Handle,
}

impl SideHost for Side {
    fn prefix(&self) -> String {
        SIDE_QUESTION_PREFIX.to_string()
    }

    fn is_streaming(&self, session_key: &str) -> bool {
        self.app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    fn discard_session(&self, session_key: &str) -> Result<(), String> {
        let registry = self.app.services.find::<Registry>().ok_or("not wired: server-providers::Registry")?;
        let provider = registry.get(Some("claude-code"))?;
        self.handle.block_on(provider.reset_session(session_key)).map_err(|e| e.to_string())
    }

    /// The command processes of the chat and its preview.
    fn stop_processes(&self, topic_id: &str) {
        if let Some(chats) = self.app.services.find::<ChatWiring>() {
            // The preview is torn down on a task of the runtime.
            let _inside = self.handle.enter();
            chats.stop_topic_processes_and_preview(topic_id);
        }
    }

    fn topic(&self, db: &Connection, id: &str) -> Option<SideTopic> {
        db.query_row("SELECT id, session_key, created_at FROM topics WHERE id = ?", [id], |r| {
            Ok(SideTopic { id: r.get(0)?, session_key: r.get(1)?, created_at: r.get(2)? })
        })
        .optional()
        .ok()
        .flatten()
    }

    fn now_ms(&self) -> f64 {
        now_ms() as f64
    }
}

/// One thread: a pass at boot, then every six hours.
pub(super) fn start(app: Arc<App>, handle: Handle) {
    std::thread::Builder::new().name("transcripts".into()).spawn(move || {
        let side = Side { app: app.clone(), handle };
        let mut first = true;
        loop {
            match open_connection(&app) {
                Ok(db) => {
                    if first {
                        match cleanup_stale_side_questions(&db, &side) {
                            Ok(0) => {}
                            Ok(removed) => eprintln!("[fork] removed {removed} stale side question(s)"),
                            Err(error) => eprintln!("[fork] startup side-question cleanup failed: {error}"),
                        }
                    }
                    let pass = keep_live_transcripts(&app.ctx.home, &db);
                    if pass.kept > 0 || pass.pruned > 0 {
                        eprintln!("[transcript-keeper] {}: {} kept, {} dropped", if first { "boot" } else { "periodic" }, pass.kept, pass.pruned);
                    }
                }
                Err(error) => eprintln!("[transcript-keeper] no database: {error}"),
            }
            first = false;
            std::thread::sleep(TRANSCRIPT_KEEP_EVERY);
        }
    }).expect("a thread starts");
}
