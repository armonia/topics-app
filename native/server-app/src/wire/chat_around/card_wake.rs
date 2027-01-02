//! `services/card-outcome-wake.ts` in the server without Bun: the chat that
//! opened a card is woken with its outcome. `server-tasks` decides; here are its
//! clock, the frames it watches and the post to the chat route.
//!
//! One thread owns the queue. Frames leave from inside writes of the board and
//! from inside the chat route itself, so whoever sends one only queues it.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_agents_around::agents::wake_window;
use topics_server_chat::api::HeldTurns;
use topics_server_core::js::now_ms;
use topics_server_tasks::side::cards::outcome_news::{read_told, write_told};
use topics_server_tasks::side::cards::outcome_registry::{CardOutcomeRegistry, CoverWindows};
use topics_server_tasks::side::cards::outcome_wake::{Batch, CardFrame, CardOutcomeWake, Step, ToldStore, Turn, WakeContext, WakeTimes};
use topics_server_tasks::TaskError;

use crate::wire::chat::route;
use crate::wire::tasks::Board;
use crate::App;

/// How long the thread sleeps with nothing to deliver, before looking whether the
/// server is still there.
const IDLE: Duration = Duration::from_secs(1);

enum Message {
    Frame(Box<CardFrame>),
    Resume(String),
    Posted(String, Batch, Option<u16>),
}

#[derive(Default)]
pub(crate) struct CardWake {
    /// Also read by the sub-agent wake, so that a result adds no turn about a
    /// card whose outcome is on its way.
    registry: Mutex<CardOutcomeRegistry>,
    /// Set by [`start`]: before it a frame is dropped, as in Bun.
    sender: Mutex<Option<Sender<Message>>>,
}

impl CardWake {
    fn send(&self, message: Message) {
        if let Some(sender) = self.sender.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            let _ = sender.send(message);
        }
    }

    /// Every `task:*` frame that carries a card.
    pub(crate) fn observe(&self, card: &Value) {
        match serde_json::from_value::<CardFrame>(card.clone()) {
            Ok(frame) => self.send(Message::Frame(Box::new(frame))),
            Err(error) => eprintln!("[card-wake] a card frame that cannot be read: {error}"),
        }
    }

    pub(crate) fn names_noted_card(&self, session_key: &str, text: &str, windows: CoverWindows, now: i64) -> bool {
        self.registry.lock().unwrap_or_else(PoisonError::into_inner).text_names_noted_card(session_key, text, windows, now)
    }
}

/// The paused project of a chat resumed: what was parked for it goes.
pub(crate) fn hold_until_resumed(app: &App, project_id: &str, session_key: &str) {
    let (Some(held), Some(wake)) = (app.services.find::<HeldTurns>(), app.services.find::<CardWake>()) else {
        eprintln!("[card-wake] not wired: server-chat::HeldTurns, {session_key} is not resumed with its project");
        return;
    };
    let session = session_key.to_string();
    held.hold_until_resumed(project_id, &format!("card-outcome-wake:{session_key}"), move || {
        wake.send(Message::Resume(session.clone()));
        Ok(())
    });
}

/// `card_outcome_told`, taking the writer for one statement: the turn a delivery
/// starts writes its rows while the queue is still waiting for its answer.
struct Told<'a>(&'a App);

fn database(error: impl std::fmt::Display) -> TaskError {
    TaskError::new("database", error.to_string())
}

impl ToldStore for Told<'_> {
    fn read(&self, session_key: &str, task_id: &str) -> topics_server_tasks::Result<Vec<String>> {
        self.0.ctx.db.read_blocking(|c| Ok(read_told(c, session_key, task_id))).map_err(database)?
    }

    fn write(&self, session_key: &str, task_id: &str, facts: &[String], now: &str) -> topics_server_tasks::Result<()> {
        self.0.ctx.db.write_blocking(|c| Ok(write_told(c, session_key, task_id, facts, now))).map_err(database)?
    }
}

struct Driver {
    app: Weak<App>,
    runtime: Handle,
    sender: Sender<Message>,
    queue: CardOutcomeWake,
    /// When each waiting chat is asked again; absent: now.
    due: HashMap<String, Instant>,
    posting: HashSet<String>,
}

impl Driver {
    fn run(mut self, messages: Receiver<Message>) {
        // The ports of the board wait on async neighbours from this thread.
        let runtime = self.runtime.clone();
        let _inside = runtime.enter();
        loop {
            let now = Instant::now();
            let wait = self.due.values().map(|at| at.saturating_duration_since(now)).min().unwrap_or(IDLE).min(IDLE);
            let message = match messages.recv_timeout(wait) {
                Ok(message) => Some(message),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            let Some(app) = self.app.upgrade() else { return };
            if let Some(message) = message {
                if let Err(error) = self.take(&app, message) {
                    eprintln!("[card-wake] {error}");
                }
            }
            self.deliver(&app);
        }
    }

    fn context<T>(&mut self, app: &Arc<App>, call: impl FnOnce(&mut CardOutcomeWake, &mut WakeContext) -> T) -> Option<T> {
        let (board, wake) = (app.services.find::<Board>()?, app.services.find::<CardWake>()?);
        let told = Told(app);
        let mut registry = wake.registry.lock().unwrap_or_else(PoisonError::into_inner);
        let mut cx = WakeContext { db: &told, ports: &*board, registry: &mut registry, now: now_ms() };
        Some(call(&mut self.queue, &mut cx))
    }

    fn take(&mut self, app: &Arc<App>, message: Message) -> topics_server_tasks::Result<()> {
        match message {
            Message::Frame(frame) => self.context(app, |queue, cx| queue.observe(cx, &frame)).unwrap_or(Ok(())),
            Message::Resume(session) => self.context(app, |queue, cx| queue.resume(cx, &session)).unwrap_or(Ok(())),
            Message::Posted(session, batch, status) => {
                self.posting.remove(&session);
                if let Some(step) = self.context(app, |queue, cx| queue.posted(cx, &session, batch, status)) {
                    self.later(session, step?);
                }
                Ok(())
            }
        }
    }

    fn later(&mut self, session: String, step: Step) {
        match step {
            Step::Sleep(ms) => drop(self.due.insert(session, Instant::now() + Duration::from_millis(ms.max(0) as u64))),
            Step::Idle => drop(self.due.remove(&session)),
        }
    }

    fn deliver(&mut self, app: &Arc<App>) {
        for session in self.queue.waiting_chats() {
            if self.posting.contains(&session) || self.due.get(&session).is_some_and(|at| *at > Instant::now()) {
                continue;
            }
            match self.context(app, |queue, cx| queue.prepare(cx, &session)) {
                Some(Ok(Turn::Step(step))) => self.later(session, step),
                Some(Ok(Turn::Post(batch))) => self.post(app.clone(), session, batch),
                Some(Err(error)) => {
                    eprintln!("[card-wake] {session}: {error}");
                    self.later(session, Step::Sleep(self.queue.times.poll_ms));
                }
                None => return,
            }
        }
    }

    fn post(&mut self, app: Arc<App>, session: String, batch: Batch) {
        self.due.remove(&session);
        self.posting.insert(session.clone());
        let sender = self.sender.clone();
        self.runtime.spawn(async move {
            let body = topics_server_core::js::stringify(&batch.body);
            let response = route::post_from(&app, body, batch.sender.clone()).await.map_err(|e| eprintln!("[card-wake] {session}: {e}")).ok();
            let status = response.as_ref().map(|r| r.status().as_u16());
            let _ = sender.send(Message::Posted(session, batch, status));
            // Read to the end: dropping the body would cancel the turn.
            if let Some(response) = response {
                if let Err(error) = route::drain(response.into_body()).await {
                    eprintln!("[card-wake] stream: {error}");
                }
            }
        });
    }
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(CardWake::default()));
}

pub(super) fn start(app: &Arc<App>) {
    start_with(app, WakeTimes {
        quiet_ms: wake_window::calm_wake_quiet_ms() as i64,
        max_wait_ms: wake_window::calm_wake_max_ms() as i64,
        ..WakeTimes::default()
    });
}

fn start_with(app: &Arc<App>, times: WakeTimes) {
    let wake = app.services.get::<CardWake>();
    let (sender, messages) = channel();
    let mut queue = CardOutcomeWake::default();
    queue.times = times;
    let driver = Driver { app: Arc::downgrade(app), runtime: Handle::current(), sender: sender.clone(), queue, due: HashMap::new(), posting: HashSet::new() };
    match std::thread::Builder::new().name("card-wake".into()).spawn(move || driver.run(messages)) {
        Ok(_) => *wake.sender.lock().unwrap_or_else(PoisonError::into_inner) = Some(sender),
        Err(error) => eprintln!("[card-wake] no thread, no chat is woken by its card: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::json;
    use topics_server_core::js::iso_time;
    use topics_server_hub::local::LocalHub;
    use topics_server_providers::registry::config::ProviderConfig;
    use topics_server_providers::registry::Registry;

    use super::*;

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn built(name: &str) -> (Scratch, Arc<App>) {
        let at = Scratch(std::env::temp_dir().join(format!("topics-card-wake-{name}-{}", std::process::id())));
        std::fs::create_dir_all(&at.0).unwrap();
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
        let app = App::build(ctx, at.0.clone(), 1);
        (at, app)
    }

    /// The rows of the chat that carry a card outcome.
    fn woken(app: &App) -> Vec<String> {
        app.ctx
            .db
            .read_blocking(|db| {
                let mut statement = db.prepare("SELECT content FROM messages WHERE session_key = 'topic:t' AND role = 'user' ORDER BY sort_order")?;
                let rows = statement.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .unwrap()
    }

    fn told(app: &App) -> Vec<String> {
        Told(app).read("topic:t", "card-1").unwrap()
    }

    async fn until(what: impl Fn() -> bool) -> bool {
        for _ in 0..400 {
            if what() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        false
    }

    /// A provider whose endpoint refuses the connection: the chat route takes the
    /// turn, and the turn then fails on its own.
    fn some_provider(app: &App) {
        let mut config = ProviderConfig::new("openai-compatible");
        config.0.insert("endpoint".into(), json!({ "id": "none", "label": "none", "baseUrl": "http://127.0.0.1:9/v1", "kind": "openai-compatible" }));
        let registry = app.services.get::<Registry>();
        let provider = registry.register(&config).unwrap();
        registry.set_default(provider.name()).unwrap();
    }

    /// A frame the windows get is what wakes: the chat that opened the card gets
    /// one turn through the chat route, and only one for the same delivery.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_card_in_review_wakes_the_chat_that_opened_it_once() {
        let (_at, app) = built("review");
        app.ctx
            .db
            .write(|db| db.execute_batch("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x')"))
            .await
            .unwrap();
        some_provider(&app);
        start_with(&app, WakeTimes { poll_ms: 20, busy_retry_ms: 20, debounce_ms: 20, quiet_ms: 20, max_wait_ms: 1_000, fresh_ms: 60_000 });
        let hub = app.services.get::<LocalHub>();
        let frame = json!({ "type": "task:updated", "task": {
            "id": "card-1", "text": "ship it", "status": "review", "openerTopicId": "t", "deliveryCommit": "abc", "updatedAt": iso_time(now_ms()), "recentComments": []
        } });
        hub.broadcast_to_all(frame.clone());
        assert!(until(|| !woken(&app).is_empty()).await, "no turn was started");
        let rows = woken(&app);
        assert!(rows[0].contains("<card-outcome task_id=\"card-1\" status=\"review\""), "{}", rows[0]);
        assert!(until(|| told(&app) == ["commit:abc"]).await, "{:?}", told(&app));
        hub.broadcast_to_all(frame);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(woken(&app).len(), 1);
    }

    async fn call(app: &Arc<App>, method: &str, path: &str, body: serde_json::Value) -> (u16, serde_json::Value) {
        let api = app.services.get::<topics_server_tasks_api::TasksApi>();
        let request = topics_server_tasks_api::Request { method: method.into(), path: path.into(), body: body.to_string().into_bytes(), ..Default::default() };
        tokio::task::spawn_blocking(move || {
            let outcome = api.handle(&request).expect("a route");
            outcome.after.into_iter().for_each(|job| job());
            (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
        })
        .await
        .unwrap()
    }

    /// A card born from a chat, waiting with a fixed resume, is put in the backlog by an agent:
    /// it will not resume by itself, so the chat that promised a time is told, even archived.
    ///
    /// @covers KANBAN-PARKED-WAIT-01
    #[tokio::test(flavor = "multi_thread")]
    async fn a_waiting_card_put_in_the_backlog_tells_the_chat_it_came_from() {
        let (at, app) = built("postponed");
        let project = at.0.to_string_lossy().into_owned();
        app.ctx
            .db
            .write(move |db| {
                for topic in ["t", "other"] {
                    db.execute(
                        "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?1, ?1, ?1, 'topic:' || ?1, ?2, 'x', 'x')",
                        [topic, &project],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();
        some_provider(&app);
        start_with(&app, WakeTimes { poll_ms: 20, busy_retry_ms: 20, debounce_ms: 20, quiet_ms: 20, max_wait_ms: 1_000, fresh_ms: 60_000 });

        let (status, card) = call(&app, "POST", "/api/sessions/topic:t/tasks", json!({ "text": "Colours of the folders" })).await;
        assert_eq!(status, 201, "{card}");
        // A request without a session proof names no chat: the card's origin is written here.
        app.ctx.db.write(|db| db.execute("UPDATE tasks SET origin_topic_id = 't', created_by_topic_id = 't'", [])).await.unwrap();
        let path = format!("/api/sessions/topic:other/tasks/{}", card["id"].as_str().unwrap());
        let (status, waiting) = call(&app, "POST", &format!("{path}/defer"), json!({ "reason": "the release is not out", "minutes": 30 })).await;
        assert_eq!((status, &waiting["dispatchState"]), (200, &json!("waiting")), "{waiting}");
        // The person closed the chat after the card was born.
        app.ctx
            .db
            .write(|db| {
                db.execute("UPDATE topics SET archived = 1 WHERE id = 't'", [])?;
                db.execute("INSERT OR REPLACE INTO retirements (kind, ref_id, reason, retired_at) VALUES ('topic', 't', 'archive', '9999-01-01')", [])
            })
            .await
            .unwrap();

        // An agent that gives no reason is asked for one, and nothing moves.
        let (status, refused) = call(&app, "PATCH", &path, json!({ "status": "backlog" })).await;
        assert_eq!((status, &refused["code"]), (409, &json!("parked_wait_needs_reason")), "{refused}");

        let (status, parked) = call(&app, "PATCH", &path, json!({ "status": "backlog", "reason": "it waits for the release of the weekend" })).await;
        assert_eq!((status, &parked["status"]), (200, &json!("backlog")), "{parked}");
        // The route's frame goes out through the front door, which this bench does not serve.
        app.services.get::<LocalHub>().broadcast_to_all(json!({ "type": "task:updated", "task": parked }));

        let told = || woken(&app).into_iter().filter(|row| row.contains("status=\"postponed\"")).collect::<Vec<_>>();
        assert!(until(|| !told().is_empty()).await, "the chat was not told: {:?}", woken(&app));
        let row = &told()[0];
        assert!(row.contains("Colours of the folders"), "{row}");
        assert!(row.contains("it waits for the release of the weekend"), "{row}");
        let archived: i64 = app.ctx.db.read_blocking(|db| db.query_row("SELECT COALESCE(archived, 0) FROM topics WHERE id = 't'", [], |r| r.get(0))).unwrap();
        assert_eq!(archived, 0, "the chat stays archived");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(told().len(), 1);
    }
}
