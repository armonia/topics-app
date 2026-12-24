//! What the app sockets ask of the chat (`wire/hub.rs`): the turns in flight
//! (`streamCatchupFrames` of `server/boot/routers-first.ts`), the ledger and
//! the size of the pictures a message draws.
//!
//! `CardFramesPort` is not put: its `observe_card_frame` is the card outcome
//! wake of `server-tasks`, which nothing drives in this server, and a port
//! answers both of its calls or neither.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

use serde_json::Value;
use topics_server_chat::api::{build_stream_catchup_frame, CatchupStream, TurnBodyFlushers, TurnEnded, TurnLedger, TurnSource};
use topics_server_chat::ports::LeanToolCall;
use topics_server_chat_around::media_size::MediaSizer;
use topics_server_chat_around::ports::{ImageShape, ImageShapes, MediaPaths};
use topics_server_chat_around::utils::{paths, Roots};
use topics_server_core::dirs;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::ActiveStream;
use topics_server_shared::shared::lean_tool_call;

use super::state::{lock, set_turn};
use crate::wire::hub::{ActiveStreams, CatchupPort, MediaSizesPort, TurnsPort};
use crate::App;

/// The registry entry of a live stream as the frames of a late window read it.
pub(crate) fn catchup_stream(stream: &ActiveStream) -> CatchupStream {
    CatchupStream {
        content: stream.content.clone(),
        thinking: stream.thinking.clone(),
        is_thinking: stream.is_thinking,
        message_id: stream.message_id.clone(),
        retry: stream.retry.clone(),
        slow: stream.slow,
        live_tool_tails: stream.live_tool_tails.clone(),
        replayed_blocks: stream.replayed_blocks.clone(),
    }
}

struct Lean;

impl LeanToolCall for Lean {
    fn strip(&self, call: &Value) -> Option<Value> {
        let detail = lean_tool_call::strip_detail_text(call);
        let args = lean_tool_call::strip_args_text(&detail);
        (*args != *call).then(|| args.into_owned())
    }
}

struct Live(Weak<App>);

impl ActiveStreams for Live {
    fn catchup_frames(&self, wanted: &dyn Fn(Option<&str>) -> bool) -> Vec<Value> {
        let Some(app) = self.0.upgrade() else { return Vec::new() };
        let Some(prompt) = app.services.find::<PromptService>() else {
            eprintln!("[chat] not wired: server-prompt::PromptService, no catch-up is sent");
            return Vec::new();
        };
        let live = prompt.streams().all();
        let flushers = app.services.find::<TurnBodyFlushers>();
        let mut frames = Vec::new();
        for stream in live {
            let session_key = stream.session_key.clone();
            let topic = app.ctx.db.read_blocking(|db| db.query_row("SELECT id FROM topics WHERE session_key = ?", [&session_key], |r| r.get::<_, String>(0)).optional());
            let topic = topic.ok().flatten();
            if !wanted(topic.as_deref()) {
                continue;
            }
            // The timeline of the row may be behind the text held in memory.
            if let Some(flushers) = &flushers {
                flushers.flush(&session_key);
            }
            let read = app.ctx.db.read_blocking(|db| Ok(prompt.thread(db).get_message_by_id(&stream.message_id).map_err(|e| e.to_string())));
            let partial = match read {
                Ok(Ok(row)) => row.map(Value::Object),
                Ok(Err(error)) => {
                    eprintln!("[chat] catch-up of {session_key}: {error}");
                    continue;
                }
                Err(error) => {
                    eprintln!("[chat] catch-up of {session_key}: {error}");
                    continue;
                }
            };
            match partial.filter(|p| p["partial"] == true) {
                Some(partial) => frames.push(build_stream_catchup_frame(&session_key, topic.as_deref(), &catchup_stream(&stream), &partial, &Lean)),
                // The row is closed: the entry is a ghost, and it goes.
                None => {
                    prompt.streams().forget(&session_key);
                    set_turn(&app, &session_key, TurnSource::Route, false);
                    if let Some(ended) = app.services.find::<TurnEnded>() {
                        ended.announce(&session_key);
                    }
                }
            }
        }
        frames
    }
}

struct Shapes;

impl ImageShapes for Shapes {
    fn shape(&self, file: &str) -> Option<ImageShape> {
        let shape = topics_server_shared::services::image_shape::image_shape(file)?;
        Some(ImageShape { width: shape.width, height: shape.height, vector: shape.vector, format: shape.format.map(str::to_string) })
    }
}

struct Allowed(Roots);

impl MediaPaths for Allowed {
    fn is_path_allowed(&self, file: &str) -> bool {
        paths::is_path_allowed(file, &self.0)
    }
}

/// `withMediaSizes` with the rules of the server.
fn media_sizes(app: &App) -> MediaSizesPort {
    let state: PathBuf = dirs::state_dir(&app.root);
    let uploads = state.join("uploads").to_string_lossy().into_owned();
    let context = state.join("context-files");
    let allowed = Allowed(Roots::new(&state, context, dirs::app_data_dir(), dirs::topics_home(), app.ctx.home.clone(), None));
    let sizer = MediaSizer::default();
    MediaSizesPort(Arc::new(move |message| sizer.with_media_sizes(message, &uploads, &allowed, &Shapes)))
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(CatchupPort(Arc::new(Live(Arc::downgrade(app))))));
    let ledger = app.services.get::<Mutex<TurnLedger>>();
    app.services.put(Arc::new(TurnsPort(Arc::new(move || lock(&ledger).snapshot().to_json()))));
    app.services.put(Arc::new(media_sizes(app)));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::claude_code::TrackerImportSink;

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn built(at: &Scratch) -> Arc<App> {
        let data = at.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = topics_server_core::Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: at.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, at.0.clone(), 1)
    }

    /// The services the chat puts for its neighbours, and a turn in flight as a
    /// window that connects now is told of it.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_window_that_connects_late_is_told_of_the_live_turn() {
        let at = Scratch(std::env::temp_dir().join(format!("topics-chat-ports-{}", crate::wire::chat::state::new_id())));
        std::fs::create_dir_all(&at.0).unwrap();
        let app = built(&at);
        let _routes = app.router();
        // Puts the saving hold, which reads its file and arms its timers.
        crate::wire::chat_around::start(&app);
        assert!(app.services.find::<topics_server_chat_around::saving_hold::SavingHold>().is_some());
        assert!(app.services.find::<topics_server_chat_around::subagent_watch::SubagentWatcher>().is_some());
        assert!(app.services.find::<TrackerImportSink>().is_some());
        assert!(app.services.find::<TurnsPort>().is_some_and(|p| (p.0)()["open"].is_array()));

        let prompt = app.services.get::<PromptService>();
        let path = app.ctx.db.read_blocking(|db| Ok(db.path().unwrap_or_default().to_string())).unwrap();
        let db = topics_server_core::rusqlite::Connection::open(path).unwrap();
        let thread = prompt.thread(&db);
        let row = thread.create_partial_message("topic:late", "assistant").unwrap();
        let id = row["id"].as_str().unwrap().to_string();
        prompt.streams().start_stream(&thread, "topic:late", &id, None, false, false);
        prompt.streams().update_stream_content(0, "topic:late", "half", "");

        let port = app.services.get::<CatchupPort>();
        let frames = port.0.catchup_frames(&|_| true);
        assert_eq!(frames.len(), 1);
        assert_eq!((frames[0]["type"].as_str(), frames[0]["content"].as_str()), (Some("stream:catchup"), Some("half")));

        // A row closed behind the entry makes it a ghost: told to nobody, dropped.
        db.execute("UPDATE messages SET partial = 0 WHERE id = ?", [&id]).unwrap();
        assert!(port.0.catchup_frames(&|_| true).is_empty());
        assert!(prompt.streams().is_streaming("topic:late").is_none());
    }
}
