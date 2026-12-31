//! `server/boot/turn-ceiling-wiring.ts`: the server's machine ceiling on turns,
//! fed by the turns this server has open and said in the chats that wait. Off
//! with `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load
//! is not what its turns are about.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;
use topics_server_chat::resume::permission_bridge::{PermissionBridge, PERMISSION_TTL_MS};
use topics_server_chat_around::waiting_ask::waiting_ask_started_at;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_providers::registry::Registry;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_chat::api::{TurnLedger, TurnSource};
use topics_server_chat_api::api::{chat_lane, resend_held_chat, Answer, ChatRequest, HeldSend, Route, HELD_CHAT_RETRY};
use topics_server_chat_around::goals::get_active_goal;
use topics_server_chat_around::hook_continuation::{last_row_id_of, OwedNudges};
use topics_server_chat_api::topics::previews::not_person_row_sql;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::Db;
use topics_server_fleet::machine::cpu::machine_cores;
use topics_server_fleet::machine::host::load_average;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::turn_ceiling::{machine_noun, turn_ceiling_defaults, HeatReading, OncePerLook, TurnCeiling, TurnCeilingHost};
use topics_server_shared::server::turn_ceiling_door::{HeldFile, HeldTurn, SendHeld, TurnDoor, PAUSED};
use topics_server_shared::shared::prompt_number::opens_like_machine;

use crate::wire::chat_api::turn::{Again, Columns};
use crate::App;

mod cut_chat;
use cut_chat::{resumes_cut, CUT_RESUME_MS};

struct Host {
    app: Weak<App>,
    cores: usize,
    marks: HeldFile,
    waits: OncePerLook,
}

/// Is this chat waiting for a person (`awaitingPersonSince`): a question or a
/// permission of its provider or of a bridge, or the one its last row holds,
/// which is all a restart leaves. Such a turn takes no place on the machine.
fn awaits_person(app: &App, session_key: &str) -> bool {
    let providers = app.services.find::<Registry>().map(|r| r.registered()).unwrap_or_default();
    if providers.iter().any(|p| p.pending_input_since(session_key).is_some()) {
        return true;
    }
    let asked = app.services.find::<AskUserBridge>().and_then(|b| b.pending_ask_age_ms(session_key, None));
    let permission = app.services.find::<PermissionBridge>().and_then(|b| b.pending_age_ms(session_key, now_ms()));
    if asked.is_some() || permission.is_some_and(|age| age < PERMISSION_TTL_MS) {
        return true;
    }
    let session = session_key.to_string();
    let row = app.ctx.db.read_blocking(move |db| {
        db.query_row("SELECT tool_calls, blocks FROM messages WHERE session_key = ?1 ORDER BY sort_order DESC LIMIT 1", [&session], |r| Ok((r.get::<_, Sql>(0)?, r.get::<_, Sql>(1)?))).optional()
    });
    let decode = |v: Sql| topics_server_db::decode_col(&v).ok().flatten();
    row.ok().flatten().is_some_and(|(calls, blocks)| waiting_ask_started_at(decode(calls).as_deref(), decode(blocks).as_deref(), Some(now_ms() as f64), false).is_some())
}

/// Someone who wrote this long ago may still be there for the answer.
const PERSON_WAITS_MS: i64 = 60 * 60_000;

/// Did a person write lately in this chat, or in the one it works for? What
/// starts there by itself is part of the answer they wait for.
fn person_waits(app: &App, session_key: &str) -> bool {
    let (session, since) = (session_key.to_string(), iso_time(now_ms() - PERSON_WAITS_MS));
    let wrote = app.ctx.db.read_blocking(move |db| {
        // Sub-agents of sub-agents: up to the chat somebody opened.
        let sql = format!(
            "WITH RECURSIVE chat(key, depth) AS (
               SELECT ?1, 0
               UNION SELECT s.parent_session_key, depth + 1 FROM chat JOIN subagents s ON s.session_key = chat.key WHERE depth < 8
             )
             SELECT content FROM chat JOIN messages ON session_key = chat.key
             WHERE role = 'user' AND timestamp > ?2 AND NOT {}",
            not_person_row_sql("blocks")
        );
        let mut rows = db.prepare_cached(&sql)?;
        let texts = rows.query_map([&session, &since], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(texts.iter().any(|text| !opens_like_machine(text)))
    });
    // Unread, it waits its turn like the others.
    wrote.unwrap_or(false)
}

impl TurnCeilingHost for Host {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    /// The route's streams and the turns the CLI opened by itself. A boot hold
    /// is not a turn.
    fn active_sessions(&self) -> Vec<String> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        let mut open: HashSet<String> =
            app.services.find::<PromptService>().map(|p| p.streams().session_keys().into_iter().collect()).unwrap_or_default();
        if let Some(ledger) = app.services.find::<Mutex<TurnLedger>>() {
            let ledger = ledger.lock().unwrap_or_else(PoisonError::into_inner);
            for turn in ledger.snapshot().open {
                if ledger.sources_of(&turn.session_key).iter().any(|s| *s != TurnSource::Boot) {
                    open.insert(turn.session_key);
                }
            }
        }
        open.retain(|session| !self.waits.read(session, now_ms(), || awaits_person(&app, session)));
        open.into_iter().collect()
    }

    fn line_marks(&self) -> Vec<(String, i64)> {
        self.marks.marks()
    }

    fn mark_line(&self, session_key: &str, since: i64) {
        self.marks.mark(session_key, since);
    }

    fn forget_line(&self, session_key: &str) {
        self.marks.forget(session_key);
    }

    fn load_per_core(&self) -> Option<f64> {
        // Windows reports a zero load average: not measured there, never a block.
        load_average().filter(|load| *load > 0.0).map(|load| load / self.cores.max(1) as f64)
    }

    fn heat(&self) -> HeatReading {
        self.app.upgrade().map(|app| crate::wire::metering::heat::reading(&app)).unwrap_or_default()
    }

    fn person_waits(&self, session_key: &str) -> bool {
        self.app.upgrade().is_some_and(|app| person_waits(&app, session_key))
    }

    fn resumes_cut(&self, session_key: &str) -> bool {
        let (session, since) = (session_key.to_string(), iso_time(now_ms() - CUT_RESUME_MS));
        self.app.upgrade().is_some_and(|app| app.ctx.db.read_blocking(move |db| Ok(resumes_cut(db, &session, &since))).unwrap_or(false))
    }

    fn on_queued(&self, session_key: &str, queued: bool) {
        println!("[turn-ceiling] {session_key}: {}", if queued { "waits its place" } else { "starts" });
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(queued_frame(session_key, queued));
        }
    }
}

pub(crate) fn queued_frame(session_key: &str, queued: bool) -> Value {
    json!({ "type": "turn:queued", "sessionKey": session_key, "queued": queued, "machine": machine_noun() })
}

pub(super) fn install(app: &Arc<App>) {
    let asked = std::env::var("TOPICS_MAX_ACTIVE_TURNS").ok();
    let off = asked.as_deref().is_some_and(|v| v.trim() == "0") || std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1");
    let file = topics_server_core::dirs::state_dir(&app.root).join(".state/held-turns.json");
    let ceiling = (!off).then(|| {
        let cores = machine_cores();
        let host = Arc::new(Host { app: Arc::downgrade(app), cores, marks: HeldFile::new(file.clone()), waits: OncePerLook::default() });
        Arc::new(TurnCeiling::new(host, turn_ceiling_defaults(cores, asked.as_deref())))
    });
    app.services.put(Arc::new(TurnDoor::new(ceiling, file)));
}

pub(crate) fn door(app: &App) -> Option<Arc<TurnDoor>> {
    app.services.find::<TurnDoor>()
}

/// The sessions in line, for a window that has just connected.
pub(crate) fn queued_frames(app: &App) -> Vec<Value> {
    let ceiling = door(app).and_then(|d| d.ceiling().cloned());
    ceiling.map(|c| c.queued().iter().map(|key| queued_frame(key, true)).collect()).unwrap_or_default()
}

/// May a turn nobody typed start now? Takes the place when it may.
pub(crate) fn has_place(app: &App, session_key: &str) -> bool {
    door(app).and_then(|d| d.ceiling().cloned()).is_none_or(|c| c.try_admit(session_key))
}

/// The same for a caller that comes back by itself: it keeps the session's
/// place in line while it is away.
pub(crate) fn take_place(app: &App, session_key: &str) -> bool {
    let Some(ceiling) = door(app).and_then(|d| d.ceiling().cloned()) else { return true };
    if ceiling.try_admit(session_key) {
        return true;
    }
    if !ceiling.is_queued(session_key) {
        let place = ceiling.admit(session_key);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(place);
        }
    }
    false
}

/// Waits for a place if there is none. True when it had to wait.
pub(crate) async fn wait_place(app: &App, session_key: &str) -> bool {
    match door(app) {
        Some(door) => door.wait_place(session_key, || {}).await,
        None => false,
    }
}

/// The body field of a parked `turn-end` nudge: the row it was decided on.
pub(crate) const HOOK_NUDGE_AFTER: &str = "hookNudgeAfter";

/// The `turn-end` requests the chats of this server are still owed.
pub(crate) fn owed_nudges(app: &App) -> Arc<OwedNudges> {
    app.services.get_or_put(OwedNudges::default)
}

/// A goal nudge that waited: the person may have stopped or replaced the goal
/// meanwhile (`goalNudgeIsStale` of Bun).
fn goal_is_gone(c: &Connection, session_key: &str, goal_id: &str) -> bool {
    let topic: Option<String> = c.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).ok();
    let goal = topic.and_then(|id: String| get_active_goal(c, &id).ok().flatten());
    !goal.is_some_and(|g| g["id"] == goal_id && g["loopState"] == "running")
}

/// The chat route as a held message sees it. A `turn-end` nudge is a verdict on
/// one row: when the chat has a newer one, it is not posted and is owed to the
/// chat's next turn end. A goal nudge is dropped when its goal no longer runs.
/// Asked before every try, since the chat may move on while the send waits out a
/// turn.
struct StillCurrent<R> {
    route: R,
    db: Db,
    app: Weak<App>,
    owed: Arc<OwedNudges>,
}

impl<R> StillCurrent<R> {
    /// A dropped message is not carried by the chat's next turn either.
    fn dropped(&self, session_key: &str, body: &Value) {
        if let Some(app) = self.app.upgrade() {
            crate::wire::chat_api::turn::drop_from_line(&app, session_key, body);
        }
    }
}

impl<R: Route + Sync> Route for StillCurrent<R> {
    fn busy(&self, session_key: &str) -> bool {
        self.route.busy(session_key)
    }

    async fn turn_ended(&self, session_key: &str) {
        self.route.turn_ended(session_key).await
    }

    /// A goal nudge is not listed: it is asked again before it is sent.
    fn wait_in_line(&self, session_key: &str, payload: &str, sender: Option<&Value>) {
        let Some(app) = self.app.upgrade() else { return };
        if serde_json::from_str::<Value>(payload).is_ok_and(|body| body["goalNudge"].is_null()) {
            crate::wire::chat_api::turn::list_released(&app, session_key, payload, sender);
        }
    }

    fn leave_line(&self, session_key: &str, payload: &str) {
        if let Ok(body) = serde_json::from_str(payload) {
            self.dropped(session_key, &body);
        }
    }

    async fn post(&self, request: ChatRequest) -> Result<Answer, String> {
        if let Some(body) = &request.body {
            if let (Some(session_key), Some(goal_id), false) = (body["sessionKey"].as_str(), body["goalId"].as_str(), body["goalNudge"].is_null()) {
                let (session, goal) = (session_key.to_string(), goal_id.to_string());
                if self.db.read(move |c| Ok(goal_is_gone(c, &session, &goal))).await.unwrap_or(false) {
                    println!("[turn-ceiling] {session_key}: held goal nudge dropped, its goal no longer runs");
                    self.dropped(session_key, body);
                    return Ok(Answer::Json { status: 200, body: json!({ "superseded": true }) });
                }
            }
            if let (Some(session_key), Some(decided_on)) = (body["sessionKey"].as_str(), body[HOOK_NUDGE_AFTER].as_str()) {
                let session = session_key.to_string();
                let newest = self.db.read(move |c| Ok(last_row_id_of(c, &Columns, &session))).await.ok().flatten();
                if newest.as_deref() != Some(decided_on) {
                    let asked_by = Some(body["hookAsker"].clone()).filter(Value::is_object);
                    self.owed.owe_dropped(session_key, body["messages"][0]["content"].as_str().unwrap_or_default(), asked_by);
                    println!("[turn-ceiling] {session_key}: held turn-end nudge dropped, the chat moved on while it waited: kept for the next turn end");
                    return Ok(Answer::Json { status: 200, body: json!({ "superseded": true }) });
                }
            }
        }
        self.route.post(request).await
    }
}

/// Failed tries in a row before the wait turns slow: a minute, for an engine that
/// is connecting again or a database that is busy.
const HELD_FAILURES: u32 = 12;

/// How much slower a message is tried once nobody has taken it for that long.
const HELD_SLOW: u32 = 12;

/// Sends a held message through the chat route until the chat takes it, however
/// long the turn in flight lasts or the engine stays away. While the chat is
/// busy it is listed in its line, so the turn that opens first carries it with
/// the others, and it is not posted while a turn is open: the turn's end is the signal, the timer
/// only looks again. One send of the chat at a time. The wait is outside the
/// blocking pool: a thread is taken only while the route works, so a line of
/// messages for a chat that answers for hours holds none. `Err`: the server is
/// closing, and the copy stays on disk.
pub(crate) fn send_held<R: Route + Send + Sync + 'static>(
    route: R,
    every: Duration,
    session_key: String,
    payload: String,
    sender: Option<Value>,
) -> impl Future<Output = Result<HeldSend, String>> + Send {
    // Decided here, before the first wait, so held messages released together
    // keep their order: one goes, the others are listed behind it.
    let first = if route.busy(&session_key) { None } else { chat_lane(&session_key).try_lock_owned().ok() };
    if first.is_none() {
        route.wait_in_line(&session_key, &payload, sender.as_ref());
    }
    send_from(first, route, every, session_key, payload, sender)
}

async fn send_from<R: Route + Send + Sync + 'static>(
    mut first: Option<OwnedMutexGuard<()>>,
    route: R,
    every: Duration,
    session_key: String,
    payload: String,
    sender: Option<Value>,
) -> Result<HeldSend, String> {
    let held = Arc::new((route, session_key, payload, sender));
    let runtime = tokio::runtime::Handle::current();
    let mut failures = 0;
    loop {
        let (route, session_key, payload, sender) = &*held;
        let mine = match first.take() {
            Some(mine) => Some(mine),
            None if route.busy(session_key) => None,
            None => Some(chat_lane(session_key).lock_owned().await),
        };
        // Nothing is tried without the chat's lane: a turn that closed after the
        // look would take this send beside the one that has it.
        let outcome = match mine {
            None => HeldSend::Busy,
            Some(mine) => {
                let (again, inner) = (held.clone(), runtime.clone());
                let attempt = runtime.spawn_blocking(move || {
                    let (route, session_key, payload, sender) = &*again;
                    inner.block_on(resend_held_chat(route, session_key, payload, sender.as_ref()))
                });
                let outcome = attempt.await.map_err(|e| e.to_string())?;
                drop(mine);
                outcome
            }
        };
        match outcome {
            HeldSend::Busy => {
                failures = 0;
                route.wait_in_line(session_key, payload, sender.as_ref());
            }
            HeldSend::Failed(error) => {
                if failures == 0 {
                    eprintln!("[chat] a held message was not taken, tried again: {error}");
                }
                failures = HELD_FAILURES.min(failures + 1);
            }
            over => {
                if over == HeldSend::Paused {
                    route.leave_line(session_key, payload);
                }
                return Ok(over);
            }
        }
        let wait = if failures == HELD_FAILURES { every * HELD_SLOW } else { every };
        tokio::select! {
            () = route.turn_ended(session_key) => {}
            () = tokio::time::sleep(wait) => {}
        }
    }
}

fn still_current(app: &Arc<App>) -> StillCurrent<Again> {
    StillCurrent { route: Again(app.clone()), db: app.ctx.db.clone(), app: Arc::downgrade(app), owed: owed_nudges(app) }
}

/// Sends a held message through the chat route again.
pub(crate) fn held_sender(app: &Arc<App>) -> SendHeld {
    let app = Arc::downgrade(app);
    Arc::new(move |session_key, payload, sender| {
        let app = app.clone();
        Box::pin(async move {
            let app = app.upgrade().ok_or("the server is closing")?;
            send_held(still_current(&app), HELD_CHAT_RETRY, session_key, payload, sender).await.map(drop)
        })
    })
}

/// Sends a message the project pause held. Its copy goes once the chat has it;
/// a project paused again keeps it.
pub(crate) fn send_paused(app: Arc<App>, turn: HeldTurn) -> impl Future<Output = ()> + Send {
    // In line, if it has to be, as soon as it is called (`send_held`).
    let send = send_held(still_current(&app), HELD_CHAT_RETRY, turn.session_key.clone(), turn.payload, turn.sender);
    async move {
        match send.await {
            Ok(HeldSend::Done) => {
                if let Some(door) = door(&app) {
                    door.forget(&turn.id);
                }
            }
            Ok(_) => {}
            Err(error) => eprintln!("[chat] held turn of {}, sent again at the next start: {error}", turn.session_key),
        }
    }
}

/// The messages a restart found still held.
pub(crate) fn restore_held(app: &Arc<App>) {
    if let Some(door) = door(app) {
        for turn in door.held() {
            // Its project decides again: still paused, it is held as before.
            if turn.id.starts_with(PAUSED) {
                tokio::spawn(send_paused(app.clone(), turn));
                continue;
            }
            crate::wire::chat_api::turn::hold_in_line(app, &turn.session_key, &turn.payload, turn.sender.as_ref());
        }
        door.restore(held_sender(app));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use topics_server_chat::api::TurnEnded;
    use topics_server_chat_api::api::{replay_returned_steer, IntakeState};
    use topics_server_chat_api::intake::{SteerItem, SteerMeta};
    use topics_server_shared::server::turn_ceiling_door::HeldTurn;

    use crate::wire::chat::Stopping;
    use crate::wire::chat_api::turn::test_ports;

    use topics_server_chat_around::goals::{close_goal, set_goal};

    use super::*;

    mod storm;

    /// A machine that is full while somebody is in the list.
    struct Busy(Mutex<Vec<String>>);

    impl TurnCeilingHost for Busy {
        fn now_ms(&self) -> i64 {
            0
        }
        fn active_sessions(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
        fn load_per_core(&self) -> Option<f64> {
            None
        }
    }

    /// Stands for the chat route: keeps the bodies it takes. The first `down`
    /// tries find no engine, the next `busy` a chat answering somebody else.
    #[derive(Clone, Default)]
    struct Posted {
        taken: Arc<Mutex<Vec<Value>>>,
        down: Arc<Mutex<usize>>,
        busy: Arc<Mutex<usize>>,
    }

    impl Posted {
        fn takes_one(count: &Mutex<usize>) -> bool {
            let mut left = count.lock().unwrap();
            let some = *left > 0;
            *left = left.saturating_sub(1);
            some
        }
    }

    impl Route for Posted {
        async fn post(&self, request: ChatRequest) -> Result<Answer, String> {
            if Self::takes_one(&self.down) {
                return Ok(Answer::Json { status: 503, body: json!({ "code": "provider_unavailable" }) });
            }
            if Self::takes_one(&self.busy) {
                return Ok(Answer::Json { status: 409, body: json!({ "code": "stream_in_flight" }) });
            }
            self.taken.lock().unwrap().extend(request.body);
            Ok(Answer::Json { status: 202, body: Value::Null })
        }
    }

    fn sender(app: &App, route: Posted) -> SendHeld {
        let every = Duration::from_millis(2);
        let (db, owed) = (app.ctx.db.clone(), owed_nudges(app));
        Arc::new(move |session_key, payload, from| {
            let route = StillCurrent { route: route.clone(), db: db.clone(), app: Weak::new(), owed: owed.clone() };
            Box::pin(async move { send_held(route, every, session_key, payload, from).await.map(drop) })
        })
    }

    async fn add_row(app: &App, id: &'static str, order: i64) {
        app.ctx
            .db
            .write(move |db| {
                db.execute(
                    "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?1, 's', 'user', 'hi', 'now', ?2)",
                    topics_server_core::rusqlite::params![id, order],
                )?;
                Ok(())
            })
            .await
            .expect("row");
    }

    fn nudge(decided_on: &str) -> String {
        json!({ "sessionKey": "s", "messages": [{ "role": "user", "content": "go on" }], "hookNudge": 1, HOOK_NUDGE_AFTER: decided_on }).to_string()
    }

    fn message() -> String {
        json!({ "sessionKey": "s", "messages": [{ "role": "user", "content": "from another chat" }] }).to_string()
    }

    fn goal_nudge(goal_id: &str) -> String {
        json!({ "sessionKey": "s", "messages": [{ "role": "user", "content": "push" }], "goalNudge": 1, "goalId": goal_id }).to_string()
    }

    /// The chat `s` with a goal that runs; answers its id.
    async fn add_goal(app: &App) -> String {
        app.ctx
            .db
            .write(|db| {
                db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'Chat', 'chat', 's', 'now', 'now')", [])?;
                let goal = set_goal(db, "t", "ship it", None, 0).expect("goal");
                Ok(goal["id"].as_str().expect("id").to_string())
            })
            .await
            .expect("goal")
    }

    struct Rig {
        app: Arc<App>,
        busy: Arc<Busy>,
        door: Arc<TurnDoor>,
        posted: Posted,
    }

    impl Rig {
        async fn full(name: &str) -> Rig {
            let app = crate::wire::nodes::test_app(name);
            add_row(&app, "turn-end", 1).await;
            let busy = Arc::new(Busy(Mutex::new(vec!["other".into()])));
            let mut config = turn_ceiling_defaults(1, Some("1"));
            config.poll_ms = 5;
            let ceiling = Arc::new(TurnCeiling::new(busy.clone(), config));
            let door = Arc::new(TurnDoor::new(Some(ceiling), app.ctx.data_dir.join("held-turns.json")));
            Rig { app, busy, door, posted: Posted::default() }
        }

        fn park(&self, payload: String) {
            assert_eq!(self.door.hold("s", "go on", payload, None, sender(&self.app, self.posted.clone())), Ok(true));
        }

        /// Frees the machine and waits for the line to empty.
        async fn free(&self) -> Vec<Value> {
            self.busy.0.lock().unwrap().clear();
            for _ in 0..400 {
                if self.door.held().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(self.door.held(), Vec::<HeldTurn>::new());
            self.posted.taken.lock().unwrap().clone()
        }
    }

    /// Twelve chats open and four of them asking: they take no place.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_chat_that_waits_for_a_person_takes_no_place() {
        let app = crate::wire::nodes::test_app("ceiling-waiting");
        let ledger = app.services.find::<Mutex<TurnLedger>>().expect("ledger");
        for chat in ["working", "asking-on-its-row", "asking-on-the-bridge"] {
            ledger.lock().unwrap().set(chat, TurnSource::Route, true);
        }
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    r#"INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, blocks)
                       VALUES ('q','asking-on-its-row','assistant','','x',0,'[{"kind":"tool","toolCall":{"id":"a","name":"ask_user_question","status":"waiting_for_input"}}]');"#,
                )
            })
            .await
            .expect("row");
        app.services.find::<PermissionBridge>().expect("bridge").begin("asking-on-the-bridge", "tool", PERMISSION_TTL_MS, now_ms(), None);
        let host = Host { app: Arc::downgrade(&app), cores: 12, marks: HeldFile::new(app.ctx.data_dir.join("held-turns.json")), waits: OncePerLook::default() };
        let open = tokio::task::block_in_place(|| host.active_sessions());
        assert_eq!(open, ["working"]);
    }

    /// @covers TURN-CEILING-07
    #[tokio::test(flavor = "multi_thread")]
    async fn a_person_waits_where_they_wrote_and_on_what_works_for_it() {
        let app = crate::wire::nodes::test_app("ceiling-person");
        app.ctx
            .db
            .write(|db| {
                let (now, long_ago) = (iso_time(now_ms()), iso_time(now_ms() - 2 * PERSON_WAITS_MS));
                let mut row = |session: &str, content: &str, at: &str, blocks: Option<&str>| {
                    db.execute(
                        "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, blocks) VALUES (?1, ?1, 'user', ?2, ?3, 0, ?4)",
                        topics_server_core::rusqlite::params![session, content, at, blocks],
                    )
                };
                row("asked", "is it ready?", &now, None)?;
                row("asked-long-ago", "is it ready?", &long_ago, None)?;
                row("nudged", "go on", &now, Some(r#"[{"kind":"goal-nudge"}]"#))?;
                row("written-by-an-agent", "go on", &now, Some(r#"[{"kind":"agent-message"}]"#))?;
                row("restarted", "[Topics] The server restarted in the middle of your previous turn.", &now, None)?;
                db.execute_batch(
                    "INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES
                       ('a', 'asked', 'a', '/', 'running', 'native', 'child', 'now'), ('b', 'child', 'b', '/', 'running', 'native', 'grandchild', 'now'),
                       ('c', 'nudged', 'c', '/', 'running', 'native', 'child-of-nobody', 'now');",
                )
            })
            .await
            .expect("rows");
        let found = tokio::task::block_in_place(|| {
            ["asked", "child", "grandchild", "asked-long-ago", "nudged", "written-by-an-agent", "restarted", "child-of-nobody", "never-seen"].map(|s| person_waits(&app, s))
        });
        assert_eq!(found, [true, true, true, false, false, false, false, false, false]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_nudge_is_dropped_when_the_person_wrote_meanwhile() {
        let rig = Rig::full("held-nudge-stale").await;
        rig.park(nudge("turn-end"));
        add_row(&rig.app, "person", 2).await;
        assert_eq!(rig.free().await, Vec::<Value>::new());
        assert_eq!(owed_nudges(&rig.app).get("s").map(|o| o.into_iter().map(|r| r.text).collect::<Vec<_>>()), Some(vec!["go on".to_string()]), "owed to the next turn end");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_nudge_is_sent_once_when_the_chat_stood_still() {
        let rig = Rig::full("held-nudge-still").await;
        rig.park(nudge("turn-end"));
        assert_eq!(rig.free().await.len(), 1);
    }

    /// Six tries in thirty seconds and then dropped: twelve messages lost in an
    /// hour and a half on 28/12.
    ///
    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_message_outlasts_the_turn_in_flight_and_is_sent_once() {
        let rig = Rig::full("held-busy-chat").await;
        *rig.posted.busy.lock().unwrap() = 40;
        rig.park(message());
        rig.busy.0.lock().unwrap().clear();
        loop {
            // The disk first: a chat still busy after that had not taken the message yet.
            let on_disk = rig.door.held().len();
            if *rig.posted.busy.lock().unwrap() == 0 {
                break;
            }
            assert_eq!(on_disk, 1, "on disk until the chat takes it");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let posted = rig.free().await;
        assert_eq!(posted.len(), 1);
        assert_eq!(posted[0]["messages"][0]["content"], "from another chat");
    }

    /// An engine that is away takes the message when it is back, however late:
    /// past the first tries it is only asked less often.
    ///
    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_message_reaches_an_engine_that_comes_back_late() {
        let rig = Rig::full("held-engine-back").await;
        *rig.posted.down.lock().unwrap() = HELD_FAILURES as usize + 3;
        rig.park(message());
        assert_eq!(rig.free().await.len(), 1);
    }

    /// The route of the server, not a stand-in. A stop closes the engines before
    /// the route could say that the chat is busy: the message was refused then,
    /// and its copy on disk went with it.
    ///
    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_message_in_line_while_the_server_closes_stays_on_disk() {
        let rig = Rig::full("held-closing").await;
        rig.app.services.put(Arc::new(Stopping(true.into())));
        // The server of the test has no engine and would keep the copy anyway:
        // the refusal has to be the closing one.
        let body = serde_json::from_str(&message()).ok();
        let answer = Again(rig.app.clone()).post(ChatRequest { body, server_built: true, ..ChatRequest::default() }).await;
        assert_eq!(answer.err().as_deref(), Some("the server is closing"));
        assert_eq!(rig.door.hold("s", "k", message(), None, held_sender(&rig.app)), Ok(true));
        rig.busy.0.lock().unwrap().clear();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(rig.door.held().len(), 1, "on disk for the next boot");
    }

    /// What the route throws comes out of it as an HTTP status, as a client gets
    /// it: whoever sends the message again has to read it as not taken. Here the
    /// server has no providers, so no turn can run.
    ///
    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_failure_inside_the_route_is_not_an_answer() {
        let app = crate::wire::nodes::test_app("held-route-fails");
        let body = serde_json::from_str(&message()).ok();
        let answer = Again(app).post(ChatRequest { body, server_built: true, ..ChatRequest::default() }).await;
        assert!(answer.as_ref().is_err_and(|error| error.starts_with("HTTP 5")), "{answer:?}");
    }

    /// An engine that is not there, and no stream to wait for: the port's wait
    /// for a turn's end came back at once and won the race against the timer.
    ///
    /// @covers CHAT-QUEUE-10
    #[tokio::test(flavor = "multi_thread")]
    async fn a_steer_the_engine_cannot_take_waits_between_tries() {
        let app = crate::wire::nodes::test_app("steer-engine-away");
        add_goal(&app).await;
        let ports = test_ports(&app);
        let route = Posted::default();
        *route.down.lock().unwrap() = usize::MAX;
        let down = route.down.clone();
        let item = SteerItem { id: "steer-1".into(), text: "read this".into(), meta: SteerMeta::default() };
        let state = IntakeState::default();
        let replay = replay_returned_steer(&ports, &state, &route, "s", &item);
        assert!(tokio::time::timeout(Duration::from_secs(10), replay).await.is_err(), "still waiting for the engine");
        // At 0 and 4 seconds; the third is due at 12.
        assert_eq!(usize::MAX - *down.lock().unwrap(), 2);
    }

    /// As many messages as threads, all for a chat that never ends: a wait that
    /// kept its thread would leave none to the rest of the server.
    ///
    /// @covers TURN-CEILING-01
    #[test]
    fn messages_in_line_for_a_busy_chat_hold_no_thread() {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).max_blocking_threads(4).enable_all().build().expect("runtime");
        runtime.block_on(async {
            let forever = Posted::default();
            *forever.busy.lock().unwrap() = usize::MAX;
            for n in 0..16 {
                tokio::spawn(send_held(forever.clone(), Duration::from_secs(60), format!("s{n}"), "{}".into(), None));
            }
            let all_asked = async {
                while *forever.busy.lock().unwrap() > usize::MAX - 16 {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(10), all_asked).await.expect("sixteen messages asked with four threads");
            let other = tokio::time::timeout(Duration::from_secs(10), tokio::task::spawn_blocking(|| 7)).await;
            assert_eq!(other.expect("a thread is free").expect("runs"), 7);
        });
        runtime.shutdown_timeout(Duration::from_secs(1));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_newer_nudge_with_the_same_text_takes_the_place_of_the_held_one() {
        let rig = Rig::full("held-nudge-newer").await;
        rig.park(nudge("turn-end"));
        add_row(&rig.app, "later-turn-end", 2).await;
        rig.park(nudge("later-turn-end"));
        let posted = rig.free().await;
        assert_eq!(posted.len(), 1);
        assert_eq!(posted[0][HOOK_NUDGE_AFTER], "later-turn-end");
    }

    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_goal_nudge_is_sent_while_its_goal_runs() {
        let rig = Rig::full("goal-nudge-runs").await;
        let goal = add_goal(&rig.app).await;
        rig.park(goal_nudge(&goal));
        assert_eq!(rig.free().await.len(), 1);
    }

    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_goal_nudge_is_dropped_when_its_goal_was_closed() {
        let rig = Rig::full("goal-nudge-closed").await;
        let goal = add_goal(&rig.app).await;
        rig.park(goal_nudge(&goal));
        rig.app.ctx.db.write(move |db| Ok(close_goal(db, &goal, "abandoned", 1).map(drop).expect("close"))).await.expect("write");
        assert_eq!(rig.free().await, Vec::<Value>::new());
    }
}
