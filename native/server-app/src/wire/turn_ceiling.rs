//! `server/boot/turn-ceiling-wiring.ts`: the server's machine ceiling on turns,
//! fed by the turns this server has open and said in the chats that wait. Off
//! with `TOPICS_MAX_ACTIVE_TURNS=0`, and on an e2e server, whose runner's load
//! is not what its turns are about.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_chat::resume::permission_bridge::{PermissionBridge, PERMISSION_TTL_MS};
use topics_server_chat_around::waiting_ask::waiting_ask_started_at;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_providers::registry::Registry;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_chat::api::{TurnLedger, TurnSource};
use topics_server_chat_api::api::{resend_held_chat, Answer, ChatRequest, Route, HELD_CHAT_RETRY};
use topics_server_chat_around::goals::get_active_goal;
use topics_server_chat_around::hook_continuation::{last_row_id_of, OwedNudges};
use topics_server_chat_api::topics::previews::not_person_row_sql;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::Db;
use topics_server_fleet::machine::cpu::machine_cores;
use topics_server_fleet::machine::host::load_average;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::turn_ceiling::{machine_noun, turn_ceiling_defaults, HeatReading, OncePerLook, TurnCeiling, TurnCeilingHost};
use topics_server_shared::server::turn_ceiling_door::{HeldFile, SendHeld, TurnDoor};
use topics_server_shared::shared::prompt_number::opens_like_machine;

use crate::wire::chat_api::turn::{Again, Columns};
use crate::App;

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

/// A turn cut longer ago than this is not being resumed any more (the row's
/// time is the turn's start).
const CUT_RESUME_MS: i64 = 6 * 60 * 60_000;

/// Did the chat's last turn end in error? A turn cut by a restart says so
/// otherwise, and stays in line.
fn resumes_cut(db: &Connection, session_key: &str, since: &str) -> bool {
    let row = db.query_row(
        "SELECT end_reason = 'error' AND timestamp > ?2 FROM messages WHERE session_key = ?1 AND role = 'assistant' ORDER BY sort_order DESC, timestamp DESC LIMIT 1",
        [session_key, since],
        |r| r.get::<_, Option<bool>>(0),
    );
    // Unread, it waits its turn like the others.
    row.ok().flatten().unwrap_or(false)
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
    owed: Arc<OwedNudges>,
}

impl<R: Route + Sync> Route for StillCurrent<R> {
    async fn post(&self, request: ChatRequest) -> Result<Answer, String> {
        if let Some(body) = &request.body {
            if let (Some(session_key), Some(goal_id), false) = (body["sessionKey"].as_str(), body["goalId"].as_str(), body["goalNudge"].is_null()) {
                let (session, goal) = (session_key.to_string(), goal_id.to_string());
                if self.db.read(move |c| Ok(goal_is_gone(c, &session, &goal))).await.unwrap_or(false) {
                    println!("[turn-ceiling] {session_key}: held goal nudge dropped, its goal no longer runs");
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

/// Failed tries in a row before a held message is left on disk to the next boot:
/// a minute, for an engine that is connecting again or a database that is busy.
const HELD_FAILURES: u32 = 12;

/// Sends a held message through the chat route until the chat takes it, however
/// long the turn in flight lasts. The wait is a timer outside the blocking pool:
/// a thread is taken only while the route works, so a line of messages for a
/// chat that answers for hours holds none.
pub(crate) async fn send_held<R: Route + Send + Sync + 'static>(route: R, every: Duration, session_key: String, payload: String, sender: Option<Value>) -> Result<(), String> {
    let held = Arc::new((route, session_key, payload, sender));
    let runtime = tokio::runtime::Handle::current();
    let mut failures = 0;
    loop {
        let (held, inner) = (held.clone(), runtime.clone());
        let attempt = runtime.spawn_blocking(move || {
            let (route, session_key, payload, sender) = &*held;
            inner.block_on(resend_held_chat(route, session_key, payload, sender.as_ref()))
        });
        match attempt.await.map_err(|e| e.to_string())? {
            Ok(true) => return Ok(()),
            Ok(false) => failures = 0,
            Err(error) if failures + 1 == HELD_FAILURES => return Err(error),
            Err(_) => failures += 1,
        }
        tokio::time::sleep(every).await;
    }
}

/// Sends a held message through the chat route again, waiting out a busy chat.
pub(crate) fn held_sender(app: &Arc<App>) -> SendHeld {
    let app = Arc::downgrade(app);
    Arc::new(move |session_key, payload, sender| {
        let app = app.clone();
        Box::pin(async move {
            let app = app.upgrade().ok_or("the server is closing")?;
            let (db, owed) = (app.ctx.db.clone(), owed_nudges(&app));
            send_held(StillCurrent { route: Again(app), db, owed },HELD_CHAT_RETRY, session_key, payload, sender).await
        })
    })
}

/// The messages a restart found still in line.
pub(crate) fn restore_held(app: &Arc<App>) {
    if let Some(door) = door(app) {
        door.restore(held_sender(app));
    }
}

#[cfg(test)]
mod tests {
    use topics_server_shared::server::turn_ceiling_door::HeldTurn;

    #[test]
    fn only_a_recent_turn_ended_in_error_is_a_cut_chat() {
        let db = topics_server_core::rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (session_key TEXT, role TEXT, end_reason TEXT, timestamp TEXT, sort_order INTEGER);
             INSERT INTO messages VALUES ('cut', 'assistant', 'error', '2026-12-29T17:11:57Z', 1), ('cut', 'user', NULL, '2026-12-29T17:12:00Z', 2),
               ('mended', 'assistant', 'error', '2026-12-29T17:00:00Z', 1), ('mended', 'assistant', 'done', '2026-12-29T17:30:00Z', 2),
               ('restart', 'assistant', 'cut-by-restart', '2026-12-29T17:00:00Z', 1),
               ('open', 'assistant', NULL, '2026-12-29T17:00:00Z', 1),
               ('old', 'assistant', 'error', '2026-12-28T17:00:00Z', 1);",
        )
        .unwrap();
        let cut = |key: &str| super::resumes_cut(&db, key, "2026-12-29T12:00:00Z");
        assert!(cut("cut"));
        assert!(!["mended", "restart", "open", "old", "never"].into_iter().any(cut));
    }

    use crate::wire::chat::Stopping;

    use topics_server_chat_around::goals::{close_goal, set_goal};

    use super::*;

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
        Arc::new(move |session_key, payload, from| Box::pin(send_held(StillCurrent { route: route.clone(), db: db.clone(), owed: owed.clone() }, every, session_key, payload, from)))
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
            assert!(self.door.hold("s", "go on", payload, None, sender(&self.app, self.posted.clone())));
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

    /// An engine that is connecting again takes the message at its next try; one
    /// that does not come back leaves it to the next boot.
    ///
    /// @covers TURN-CEILING-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_message_waits_for_the_engine_and_then_for_the_next_boot() {
        let rig = Rig::full("held-engine-back").await;
        *rig.posted.down.lock().unwrap() = 3;
        rig.park(message());
        assert_eq!(rig.free().await.len(), 1);

        let gone = Rig::full("held-engine-gone").await;
        *gone.posted.down.lock().unwrap() = usize::MAX;
        let sent = send_held(gone.posted.clone(), Duration::from_millis(1), "s".into(), message(), None).await;
        assert!(sent.is_err(), "nobody took it");
        assert_eq!(*gone.posted.down.lock().unwrap(), usize::MAX - HELD_FAILURES as usize);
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
        assert!(rig.door.hold("s", "k", message(), None, held_sender(&rig.app)));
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
