//! What the CLI engine says on its own, told to the chat it is about: the
//! `ClaudeCodeProvider.observe*` of `server/boot/tracker.ts` and
//! `server/boot/reattach.ts`.
//!
//! Every call comes under the engine's lock: whatever writes or waits is done
//! after it, on a thread of its own.

use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_attention::api::{topic_subject, ProcessEnd};
use topics_server_chat::api::{run_headless_woken, TurnSource};
use topics_server_claude_code::api::{Error, SessionTracker};
use topics_server_claude_code::ports::engine::{EngineObservers, WokenAnswer};
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_claude_code::turn::persistent_process::{ClosedWhy, OwedChange};
use topics_server_claude_code::turn::woken::WakeTicket;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_fleet::api::commands::Commands;
use topics_server_shared::server::wake_adoption::{running_task_owns_topic, stopped_subagent_chat, wake_verdict, WakeTopic, WakeVerdict};

use super::{lock, ClaudeCodeEngine, Store};
use crate::wire::{agents_around, chat, chat_api};
use crate::App;

pub(super) struct Observers {
    pub app: Weak<App>,
    pub runtime: Handle,
}

/// The chat of a session: its topic and whether it is archived.
fn topic_of(db: &Connection, session_key: &str) -> rusqlite::Result<Option<WakeTopic>> {
    db.query_row("SELECT id, archived FROM topics WHERE session_key = ?", [session_key], |r| {
        Ok(WakeTopic { id: r.get(0)?, archived: Some(r.get::<_, Option<i64>>(1)?.unwrap_or(0) != 0), provider: None })
    })
    .optional()
}

/// May a turn the CLI opened by itself be written in its chat?
fn verdict(db: &Connection, session_key: &str) -> rusqlite::Result<WakeVerdict> {
    let topic = topic_of(db, session_key)?;
    Ok(wake_verdict(topic.as_ref(), |id| running_task_owns_topic(db, id), |id| stopped_subagent_chat(db, id), None))
}

/// How long a wake waits for the turn that is opening in its chat.
const OPENING_MAX: Duration = Duration::from_secs(60);

/// Sends the wake once nobody is opening a turn in its chat. `None`: whoever was took this turn too.
fn once_it_is_open(opening: impl Fn() -> bool, held: impl Fn() -> bool, mut send: impl FnMut() -> Result<Value, String>) -> Option<Result<Value, String>> {
    let began = Instant::now();
    loop {
        while opening() && began.elapsed() < OPENING_MAX {
            std::thread::sleep(Duration::from_millis(50));
        }
        if !held() {
            return None;
        }
        let sent = send();
        let refused = sent.as_ref().is_ok_and(|end| end["cause"] == "turn-in-flight");
        // Taken again between the look and the door.
        if !refused || !opening() || began.elapsed() >= OPENING_MAX {
            return Some(sent);
        }
    }
}

/// Drives the turn through the chat route, as any other, until it ends.
fn adopt(app: &Arc<App>, runtime: &Handle, session_key: &str, events: &[Value], ticket: WakeTicket) {
    if let Some(tracker) = app.services.find::<Tracker>() {
        // The Monitor has delivered: left armed, the end of this turn would put
        // the chat back to watching, with nobody watching.
        let _inside = runtime.enter();
        tracker.note_watch_delivered(session_key, None);
    }
    let held = || app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()).is_none_or(|engine| engine.holds_woken_turn(session_key, ticket));
    let send = || run_headless_woken(&*app.services.get::<chat::Headless>(), session_key, events);
    match once_it_is_open(|| chat_api::turn::is_opening(app, session_key), held, send) {
        Some(Ok(end)) if end["end"] != "end_turn" => eprintln!("[woken] {session_key}: {end}"),
        Some(Ok(_)) => {}
        Some(Err(error)) => eprintln!("[woken] {session_key} not adopted: {error}"),
        None => eprintln!("[woken] {session_key}: the turn that was opening took it"),
    }
    // After an adoption nothing is held any more. Refused before it, the turn is
    // dropped here instead of landing in the next one somebody asks for.
    if let Some(engine) = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get()) {
        let _inside = runtime.enter();
        engine.abandon_woken_turn(session_key, ticket);
    }
}

impl Observers {
    /// `work` with the topic of the session, off the engine's lock. A session
    /// without a chat has nobody to tell.
    fn tell(&self, session_key: &str, work: impl FnOnce(&Arc<App>, &str, &str) + Send + 'static) {
        let Some(app) = self.app.upgrade() else { return };
        let key = session_key.to_owned();
        self.runtime.spawn_blocking(move || match app.ctx.db.read_blocking(|db| topic_of(db, &key)) {
            Ok(Some(topic)) => work(&app, &key, &topic.id),
            Ok(None) => {}
            Err(error) => eprintln!("[claude-code] {key}: its chat is not told what the CLI said: {error}"),
        });
    }
}

impl EngineObservers for Observers {
    fn woken_turn(&self, session_key: &str, events: Vec<Value>, ticket: WakeTicket) -> Result<WokenAnswer, Error> {
        let Some(app) = self.app.upgrade() else { return Ok(WokenAnswer::Declined) };
        let verdict = app.ctx.db.read_blocking(|db| verdict(db, session_key)).map_err(|e| Error(e.to_string()))?;
        if verdict != "adopt" {
            eprintln!("[woken] {session_key}: a turn the CLI opened by itself is dropped ({verdict})");
            return Ok(WokenAnswer::Declined);
        }
        eprintln!("[woken] {session_key}: the CLI opened a turn by itself, adopting it");
        let (key, runtime) = (session_key.to_owned(), self.runtime.clone());
        // A turn may last hours: not on a thread of the blocking pool.
        let started = std::thread::Builder::new().name("woken-turn".into()).spawn(move || adopt(&app, &runtime, &key, &events, ticket));
        started.map(|_| WokenAnswer::Pending).map_err(|e| Error(e.to_string()))
    }

    fn turn_released(&self, session_key: &str) {
        // The import cursor jumps past what the turn wrote.
        let Some(tracker) = self.app.upgrade().and_then(|app| app.services.find::<Tracker>()) else { return };
        let key = session_key.to_owned();
        self.runtime.spawn_blocking(move || tracker.sync_import_offset_to_end(&key));
    }

    /// Said at once: an opening told after its end would leave the chat busy.
    fn cli_turn(&self, session_key: &str, open: bool) {
        if let Some(app) = self.app.upgrade() {
            chat::set_turn(&app, session_key, TurnSource::Cli, open);
        }
    }

    fn background_closed(&self, session_key: &str, tasks: &[String], why: ClosedWhy, cron: bool) {
        let closed = [(tasks.to_vec(), why.as_str().to_owned(), cron)];
        self.tell(session_key, move |app, key, topic_id| chat_api::post_closed_work(app, key, topic_id, &closed));
    }

    /// What the chat waited on will never answer. The open turn is the route's to close.
    fn process_ended(&self, session_key: &str, cause: &'static str, by_person: bool) {
        self.tell(session_key, move |app, _, topic_id| {
            let Some(store) = app.services.find::<Store>() else { return };
            let end = ProcessEnd { cause: cause.into(), by_person, turn_closed_by_route: true, ..ProcessEnd::default() };
            lock(&store).process_ended(&topic_subject(topic_id), &end);
        });
    }

    fn background_changed(&self, session_key: &str) {
        // The chat's waits are rewritten, then every window refetches its background:
        // told alone, the chat stayed "waiting" until its next turn.
        self.tell(session_key, |app, key, _| {
            // A shell the CLI no longer lists may have exited: its row closes now, and a server's sign with it.
            if let Some(commands) = app.services.find::<Commands>() {
                commands.settle_ended_shells(key);
            }
            agents_around::sync_waits(app, key);
        });
    }

    fn config_owed(&self, session_key: &str, changes: &[OwedChange]) {
        let named = |change: &OwedChange| match change {
            OwedChange::Autonomy => "autonomy",
            OwedChange::Model => "model",
            OwedChange::Effort => "effort",
        };
        let changes: Vec<String> = changes.iter().map(|c| named(c).to_owned()).collect();
        self.tell(session_key, move |app, key, topic_id| chat_api::post_owed_changes(app, key, topic_id, &changes));
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use std::sync::Mutex;
    use std::time::Duration;

    use topics_server_attention::api::{topic_subject, AttentionStore, TaskMap};
    use topics_server_chat::api::TurnLedger;
    use topics_server_prompt::service::PromptService;

    use super::*;

    const KEY: &str = "topic:abcdef12";

    async fn server(name: &str) -> (Arc<App>, Observers) {
        let app = crate::wire::nodes::test_app(name);
        let rows = format!(
            "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES ('abcdef12-topic', 't', 't', '{KEY}', 'claude-code', 'x', 'x');
             INSERT INTO topics (id, name, slug, session_key, provider, archived, created_at, updated_at) VALUES ('of-card', 'c', 'c', 'topic:card', 'claude-code', 1, 'x', 'x');
             INSERT INTO topics (id, name, slug, session_key, provider, archived, created_at, updated_at) VALUES ('put-away', 'a', 'a', 'topic:away', 'claude-code', 1, 'x', 'x');
             INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('t1', 'p', 'A card', 'in_progress', 'of-card', 'x', 'x');"
        );
        app.ctx.db.write(move |db| db.execute_batch(&rows)).await.expect("rows");
        let observers = Observers { app: Arc::downgrade(&app), runtime: Handle::current() };
        (app, observers)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_woken_turn_lands_only_in_a_chat_that_takes_turns() {
        let (app, _) = server("woken-verdict").await;
        let told = |key: &str| app.ctx.db.read_blocking(|db| verdict(db, key)).expect("verdict");
        assert_eq!(told(KEY), "adopt");
        assert_eq!(told("topic:card"), "adopt", "the chat of a card at work is born archived");
        assert_eq!(told("topic:away"), "archived");
        assert_eq!(told("topic:nobody"), "no-topic");
    }

    /// The 409 of the chat route and the queue of every window read the ledger.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_turn_of_the_cli_holds_the_chat_open_until_it_ends() {
        let (app, observers) = server("woken-ledger").await;
        let open = || lock(&app.services.get::<Mutex<TurnLedger>>()).is_open(KEY, &[]);
        observers.cli_turn(KEY, true);
        assert!(open());
        observers.cli_turn(KEY, false);
        assert!(!open());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_background_work_a_clock_closed_is_said_in_the_chat() {
        let (app, observers) = server("woken-closed").await;
        observers.background_closed(KEY, &["Watch the build".into()], ClosedWhy::Silent, false);
        let rows = || {
            let prompt = app.services.get::<PromptService>();
            app.ctx.db.read_blocking(|db| Ok(prompt.thread(db).load_active_thread(KEY, Default::default()).expect("rows"))).expect("read")
        };
        for _ in 0..200 {
            if !rows().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let said = Value::from(rows().into_iter().map(Value::Object).collect::<Vec<_>>());
        assert_eq!(said.as_array().map(Vec::len), Some(1), "{said}");
        let notice = &said[0]["blocks"][0];
        assert_eq!((&notice["kind"], &notice["event"], &notice["why"]), (&json!("background-notice"), &json!("closed"), &json!("silent")), "{said}");
        assert_eq!(notice["tasks"], json!(["Watch the build"]));
    }

    /// Background work that ends between turns leaves the chat's waits at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ended_background_work_leaves_the_chats_waits() {
        let (app, observers) = server("background-waits").await;
        crate::wire::attention::start(&app);
        crate::wire::agents_around::start(&app);
        let store = app.services.get::<Mutex<AttentionStore>>();
        let subject = topic_subject("abcdef12-topic");
        let held = || store.lock().unwrap_or_else(|p| p.into_inner()).get_attention(&subject)["background"].clone();
        let command = json!({ "kind": "command", "label": "run_command", "startedAt": "2026-01-01T00:00:00.000Z" });
        let held_one = || held().as_array().map(Vec::len) == Some(1);
        // The boot of the two services rewrites the state once: set it until it stays.
        for _ in 0..40 {
            store.lock().unwrap_or_else(|p| p.into_inner()).set_background_tasks(&subject, &TaskMap::from_iter([("command".to_string(), command.clone())]));
            tokio::time::sleep(Duration::from_millis(500)).await;
            if held_one() {
                break;
            }
        }
        assert!(held_one(), "{}", held());
        observers.background_changed(KEY);
        for _ in 0..800 {
            if held().as_array().is_none_or(Vec::is_empty) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the chat still waits: {}", held());
    }

    /// BGVIS-09: the detector looks at the shells up to 32 s apart, the CLI says it at once.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_shell_that_exited_closes_when_the_cli_changes_its_tasks() {
        use topics_server_fleet::api::commands::NewShell;
        let (_at, app) = crate::wire::switch_on_tests::built("shell-ended").await;
        let observers = Observers { app: Arc::downgrade(&app), runtime: Handle::current() };
        let commands = app.services.get::<Commands>();
        let mut shell = std::process::Command::new("sleep").arg("3017").spawn().expect("sleep");
        let id = commands.register_background_shell(NewShell {
            session_key: "topic:t".into(), topic_id: Some("t".into()), shell_id: "bg1".into(),
            command: "sleep 3017".into(), cwd: "/tmp".into(), owner_pid: Some(std::process::id()), output_path: None,
        });
        let running = || commands.service_snapshot().0.iter().any(|r| r.process_id == id);
        for _ in 0..200 {
            if commands.row(&id).is_some_and(|r| r.pid.is_some()) {
                break;
            }
            crate::wire::fleet::processes::resolve_shell(commands.clone(), id.clone());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(commands.row(&id).and_then(|r| r.pid), Some(i64::from(shell.id())));
        observers.background_changed("topic:t");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(running(), "a shell still alive was closed");

        shell.kill().expect("kill");
        shell.wait().expect("wait");
        observers.background_changed("topic:t");
        for _ in 0..40 {
            if !running() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the row of a shell that exited waits for the detector");
    }

    /// A restart's pick-up is opening the chat when the CLI wakes by itself: two streams on one turn.
    /// The wake waits, and comes in only if the pick-up left that turn.
    /// @covers TIMEDOUT-03
    #[test]
    fn a_wake_waits_for_the_turn_that_is_opening_and_is_not_lost() {
        use std::cell::Cell;
        let (looks, sent) = (Cell::new(0), Cell::new(0));
        let opening = || { looks.set(looks.get() + 1); looks.get() < 4 };
        let send = || { sent.set(sent.get() + 1); Ok(serde_json::json!({ "end": "end_turn" })) };
        assert!(once_it_is_open(opening, || looks.get() >= 4, send).is_some_and(|end| end.is_ok()));
        assert_eq!((looks.get(), sent.get()), (4, 1));
        // The pick-up took the turn: nothing is sent.
        assert!(once_it_is_open(|| false, || false, send).is_none());
        assert_eq!(sent.get(), 1);
        // Somebody took the chat between the look and the door: it is tried again.
        let (looks, tries) = (Cell::new(0), Cell::new(0));
        let opening = || { looks.set(looks.get() + 1); looks.get() == 2 };
        let end = once_it_is_open(opening, || true, || {
            tries.set(tries.get() + 1);
            Ok(match tries.get() { 1 => serde_json::json!({ "end": "cancelled", "cause": "turn-in-flight" }), _ => serde_json::json!({ "end": "end_turn" }) })
        });
        assert_eq!((tries.get(), end.expect("sent").expect("end")["end"].as_str()), (2, Some("end_turn")));
    }
}
