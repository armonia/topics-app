//! Turns nobody is watching: the answer of a turn nobody followed is written on
//! its row, and a turn is started and followed from inside the server.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::{write_stray_answer, StrayAnswers};
use topics_server_chat::ports::{HeadlessHost, HeadlessReader, HeadlessResponse, RowWriter, StallWatch, StrayRows};
use topics_server_chat::resume::boot_partial_sweep::thread_changed_frame;
use topics_server_chat::resume::stale_stream_sweep::activity_ms;
use topics_server_chat_around::final_text_tail::missing_final_text;
use topics_server_chat_around::utils::topics::topic_by_session_key;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::abort_cause::is_wanted_stop;

use super::ports::Topics;
use super::resume::open_connection;
use super::route;
use super::state::TurnEnds;
use crate::App;

/// How long a silent body is still read once its turn has ended.
const ENDED_GRACE: Duration = Duration::from_secs(5);

/// How often a turn another stream follows is looked at, and how long one that is opening may take to show.
const FOLLOW_EVERY: Duration = Duration::from_millis(200);
const OPENING_MAX: Duration = Duration::from_secs(60);
/// How often its row is read for a sign of life: a tool leaves one there and no word.
const ROW_EVERY: Duration = Duration::from_secs(5);
/// How long before the wait began the end of a turn refused as followed may have been written.
const JUST_ENDED_MS: i64 = 10_000;

struct Rows<'a> {
    app: &'a App,
    prompt: &'a PromptService,
    db: &'a Connection,
}

impl RowWriter for Rows<'_> {
    fn update_last_message(&mut self, session_key: &str, updates: Value, row_id: &str) -> Result<(), String> {
        let updates = updates.as_object().cloned().unwrap_or_default();
        self.prompt.thread(self.db).update_last_message(session_key, &updates, Some(row_id)).map(drop).map_err(|e| e.to_string())
    }
}

impl StrayRows for Rows<'_> {
    fn message_by_id(&self, id: &str) -> Option<Value> {
        self.prompt.thread(self.db).get_message_by_id(id).ok().flatten().map(Value::Object)
    }

    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: &str) -> String {
        missing_final_text(content, blocks, Some(final_text))
    }

    fn topic_id_of_session(&self, session_key: &str) -> Option<String> {
        self.db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional().ok().flatten()
    }

    fn announce_thread_changed(&self, _topic_id: &str, session_key: &str) {
        if let Ok(Some(topic)) = topic_by_session_key(self.db, &Topics, session_key) {
            self.app.ctx.events.publish(thread_changed_frame(&topic, session_key));
        }
    }
}

/// Where the text of a turn that outlived its row lands.
pub(super) fn listen_for_stray_answers(app: &Arc<App>) {
    let weak = Arc::downgrade(app);
    app.services.get::<StrayAnswers>().set_sink(Some(Arc::new(move |answer| {
        let app = weak.upgrade().ok_or("the server is stopping")?;
        let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
        let db = open_connection(&app)?;
        write_stray_answer(&db, &mut Rows { app: &app, prompt: &prompt, db: &db }, answer).map(drop)
    })));
}

/// The server as a headless turn drives it. Its calls block: never call them
/// from a runtime thread.
pub(crate) struct Headless {
    app: std::sync::Weak<App>,
    handle: Mutex<Option<Handle>>,
}

impl Headless {
    pub(super) fn new(app: &Arc<App>) -> Self {
        Self { app: Arc::downgrade(app), handle: Mutex::default() }
    }

    pub(super) fn on(&self, handle: Handle) {
        *super::state::lock(&self.handle) = Some(handle);
    }

    fn here(&self) -> Result<(Arc<App>, Handle), String> {
        let app = self.app.upgrade().ok_or("the server is stopping")?;
        let handle = super::state::lock(&self.handle).clone().ok_or("the server has not started")?;
        Ok((app, handle))
    }
}

struct Reader {
    app: Arc<App>,
    handle: Handle,
    session_key: String,
    body: Option<Body>,
}

impl HeadlessReader for Reader {
    fn read(&mut self) -> Result<Option<Vec<u8>>, String> {
        let Some(body) = self.body.as_mut() else { return Ok(None) };
        loop {
            // A future dropped by the clock loses nothing: the frame stays in the body.
            match self.handle.block_on(async { tokio::time::timeout(ENDED_GRACE, route::next_chunk(body)).await }) {
                Ok(read) => return read,
                Err(_) => {
                    if self.app.services.find::<TurnEnds>().is_some_and(|ends| ends.read(&self.session_key).is_some()) {
                        return Ok(None);
                    }
                }
            }
        }
    }

    fn cancel(&mut self) {
        // Dropped only once read to its end: an unfinished body is left to a
        // task of its own, since cancelling it would end the turn.
        if let Some(body) = self.body.take() {
            self.handle.spawn(route::drain(body));
        }
    }
}

/// No server left to ask: nothing is watched.
struct Unwatched;

impl StallWatch for Unwatched {
    fn note_activity(&mut self) {}
    fn stuck(&self) -> bool {
        false
    }
    fn clear(&mut self) {}
}

/// Stops a turn through the route of the Stop, which closes its row too.
pub(super) async fn abort_turn(app: &Arc<App>, session_key: &str, cause: &str) -> Result<(), String> {
    // The route reads a cause it does not know as a person's.
    if !is_wanted_stop(&cause.into()) {
        return Err(format!("unknown cause of a stop: {cause}"));
    }
    let response = route::post(app, "/api/chat/abort", json!({ "sessionKey": session_key, "cause": cause }).to_string()).await?;
    let status = response.status();
    if status.is_success() { Ok(()) } else { Err(format!("POST /api/chat/abort → HTTP {}", status.as_u16())) }
}

/// How a turn nobody deposited the end of finished: only a row that says `done` is a good end.
fn end_on_row(app: &App, row: &str) -> Value {
    let reason = app.ctx.db.read_blocking(|db| db.query_row("SELECT end_reason FROM messages WHERE id = ?", [row], |r| r.get::<_, Option<String>>(0)).optional());
    match reason.ok().flatten().flatten().as_deref() {
        Some("done") => json!({ "end": "end_turn" }),
        reason => json!({ "end": "error", "cause": "provider-error", "detail": format!("the turn followed here closed without an end ({})", reason.unwrap_or("none on its row")) }),
    }
}

/// What a turn has written so far, tools included: two equal readings are a silence.
/// Not the stream's `last_activity`, which a clock that extends a mute turn renews too.
fn written(app: &App, row: &str) -> Option<(i64, i64)> {
    let sql = "SELECT LENGTH(COALESCE(blocks, '')), LENGTH(COALESCE(tool_calls, '')) FROM messages WHERE id = ?";
    app.ctx.db.read_blocking(|db| db.query_row(sql, [row], |r| Ok((r.get(0)?, r.get(1)?))).optional()).ok().flatten()
}

/// The turn another stream of this server follows: the end that is its own, whatever else ends here.
struct Followed {
    row: String,
    /// The message it answers, when its row says so.
    turn: Option<String>,
    opened_at: i64,
}

impl Followed {
    fn of(app: &App, row: String, opened_at: i64) -> Followed {
        let turn = app.ctx.db.read_blocking(|db| db.query_row("SELECT parent_id FROM messages WHERE id = ?", [&row], |r| r.get(0)).optional()).ok().flatten().flatten();
        Followed { row, turn, opened_at }
    }

    fn owns(&self, end: &Value, at: i64) -> bool {
        let other = self.turn.as_deref().zip(end["turnId"].as_str()).is_some_and(|(mine, its)| mine != its);
        at >= self.opened_at && !other
    }
}

impl HeadlessHost for Headless {
    fn post_chat(&self, body: &str) -> Result<Option<HeadlessResponse>, String> {
        let (app, handle) = self.here()?;
        let session_key = serde_json::from_str::<Value>(body).ok().and_then(|b| b["sessionKey"].as_str().map(str::to_string)).unwrap_or_default();
        let response = handle.block_on(route::post(&app, "/api/chat", body.to_string()))?;
        let status = response.status().as_u16();
        Ok(Some(HeadlessResponse { status, body: Box::new(Reader { app, handle, session_key, body: Some(response.into_body()) }) }))
    }

    fn abort(&self, session_key: &str, cause: &str) -> Result<(), String> {
        let (app, handle) = self.here()?;
        handle.block_on(abort_turn(&app, session_key, cause))
    }

    fn take_turn_end(&self, session_key: &str) -> Option<Value> {
        self.app.upgrade()?.services.find::<TurnEnds>()?.take(session_key)
    }

    fn follow_live(&self, session_key: &str, row: Option<&str>, since_ms: i64, idle_ms: i64) -> Option<Value> {
        let app = self.app.upgrade()?;
        let (streams, ends) = (app.services.find::<PromptService>()?, app.services.find::<TurnEnds>()?);
        let began = std::time::Instant::now();
        // The refusal names the row: its stream may be closed by the time it is looked for here.
        let mut followed = row.map(|row| Followed::of(&app, row.to_string(), since_ms - JUST_ENDED_MS));
        let mut gone: Option<std::time::Instant> = None;
        let mut watch: Option<Box<dyn StallWatch>> = None;
        let (mut said, mut on_row, mut read_at) = ((0, 0), None, began);
        let real_end = |watch: &Option<Box<dyn StallWatch>>, end: Value| {
            let stuck = watch.as_ref().is_some_and(|watch| watch.stuck());
            // The stall verdict is ours: it outranks whatever end was deposited.
            if stuck { json!({ "end": "cancelled", "cause": "stall", "detail": "the judge found the turn followed here stuck" }) } else { end }
        };
        loop {
            let live = streams.streams().is_streaming(session_key).map(|s| (s.message_id.clone(), s.started_at.clone(), (s.content.len(), s.thinking.len())));
            // Its stream is here to see: an end from before it opened is of an earlier try of the same message.
            if let (Some(turn), Some((row, started_at, _))) = (&mut followed, &live) {
                if turn.row == *row {
                    turn.opened_at = activity_ms(started_at) as i64;
                }
            }
            let end = ends.last(session_key).filter(|(end, at)| followed.as_ref().map_or(*at >= since_ms, |turn| turn.owns(end, *at))).map(|(end, _)| end);
            if let Some(Followed { row, .. }) = &followed {
                let words = live.filter(|live| live.0 == *row).map(|live| live.2);
                if words.is_none() {
                    // A judgement still on its way must not stop the turn that comes next.
                    if let Some(watch) = &mut watch {
                        watch.clear();
                    }
                    if let Some(end) = end {
                        return Some(real_end(&watch, end));
                    }
                    // The sweep of the silent streams closes one first and writes how it ended after.
                    if gone.get_or_insert_with(std::time::Instant::now).elapsed() > ENDED_GRACE {
                        return Some(real_end(&watch, end_on_row(&app, row)));
                    }
                } else if gone.take().is_some() || watch.is_none() {
                    // Named by the refusal; or a wake had opened its stream over it, and that is gone.
                    watch = Some(self.arm_stall(session_key, idle_ms));
                } else if let Some(watch) = &mut watch {
                    let mut moved = words.is_some_and(|words| std::mem::replace(&mut said, words) != words);
                    if read_at.elapsed() > ROW_EVERY {
                        read_at = std::time::Instant::now();
                        let now = written(&app, row);
                        moved |= std::mem::replace(&mut on_row, now) != now;
                    }
                    if moved {
                        watch.note_activity();
                    }
                }
            } else if let Some((row, started_at, _)) = live {
                eprintln!("[chat-reattach] {session_key}: this server already follows the turn, waiting for its end");
                watch = Some(self.arm_stall(session_key, idle_ms));
                followed = Some(Followed::of(&app, row, activity_ms(&started_at) as i64));
            } else if end.is_some() || began.elapsed() > OPENING_MAX {
                return end;
            }
            std::thread::sleep(FOLLOW_EVERY);
        }
    }

    fn arm_stall(&self, session_key: &str, idle_ms: i64) -> Box<dyn StallWatch> {
        match self.here() {
            Ok((app, handle)) => super::stall::arm(&app, handle, session_key, idle_ms),
            Err(_) => Box::new(Unwatched),
        }
    }

    fn is_sse_comment_only(&self, chunk: &[u8]) -> bool {
        topics_server_agents_around::terminals::sse_ping::is_sse_comment_only(Some(chunk))
    }

    fn live_claim(&self, name: &str, session_key: &str) -> Option<bool> {
        self.app.upgrade()?.services.find::<Registry>()?.try_get(Some(name))?.is_turn_process_alive(session_key)
    }

    fn pick_turn_owner(&self, claims: &[(&'static str, bool)]) -> Option<&'static str> {
        claims.iter().find(|(_, alive)| *alive).or_else(|| claims.first()).map(|(name, _)| *name)
    }
}
