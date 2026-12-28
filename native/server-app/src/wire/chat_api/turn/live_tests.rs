//! A turn that says nothing (CHAT-REL-03) and the work a closed one left
//! running, with a provider that answers what the test tells it.

use std::sync::atomic::{AtomicBool, AtomicUsize};

use topics_server_providers::registry::ports::{ProviderFactory, ProviderHolds, RegistrySettings};
use topics_server_chat_api::ports::AbortPorts;
use topics_server_providers::{AbortReason, Capability, ChatMessage, CompletionOptions, CompletionResult, ProviderError, SendOutcome};

use super::*;

/// `alive`: what it answers about its process, `None` for one that cannot tell.
#[derive(Default)]
struct Fake {
    alive: Mutex<Option<bool>>,
    background: AtomicBool,
    resyncs: AtomicUsize,
    aborts: Mutex<Vec<AbortReason>>,
}

#[async_trait::async_trait]
impl Provider for Fake {
    fn name(&self) -> &str {
        "fake"
    }
    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(SendOutcome::default())
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        Ok(CompletionResult::default())
    }
    fn is_turn_process_alive(&self, _: &str) -> Option<bool> {
        *lock(&self.alive)
    }
    async fn resync_stream(&self, _: &str) -> bool {
        self.resyncs.fetch_add(1, Ordering::SeqCst);
        true
    }
    fn has_background_work(&self, _: &str) -> bool {
        self.background.load(Ordering::SeqCst)
    }
    async fn abort(&self, _: &str, _: Option<&str>, reason: AbortReason) -> Result<(), ProviderError> {
        lock(&self.aborts).push(reason);
        self.background.store(false, Ordering::SeqCst);
        Ok(())
    }
}

struct Makes(Arc<Fake>);

impl ProviderFactory for Makes {
    fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        Ok(self.0.clone())
    }
    fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
        Ok(())
    }
}

impl RegistrySettings for Makes {
    fn ai_provider(&self) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> String {
        "cli".into()
    }
}

impl ProviderHolds for Makes {
    fn is_held(&self, _: &str) -> bool {
        false
    }
}

/// The server of `sender_tests`, with the fake as its only provider.
async fn with_fake(name: &str) -> (Arc<App>, Arc<Fake>) {
    let app = server(name).await;
    let fake = Arc::new(Fake::default());
    let makes = Arc::new(Makes(fake.clone()));
    let registry = Registry::new(makes.clone(), makes.clone(), makes);
    registry.register(&ProviderConfig::new("openai")).expect("fake");
    registry.set_default("fake").expect("default");
    app.services.swap(Arc::new(registry));
    (app, fake)
}

/// Runs the clocks of a turn as its driver does, until `done` or ten seconds.
async fn run(turn: &mut ChatStream, mut done: impl FnMut() -> bool) -> bool {
    use topics_server_core::js::now_ms;
    let until = now_ms() + 10_000;
    while now_ms() < until {
        turn.advance(now_ms());
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// A turn of the chat `b` whose provider never says a word.
fn silent_turn(app: &Arc<App>, grace_ms: i64, hard_ms: i64) -> ChatStream {
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    lock(&ports.live).provider = app.services.get::<Registry>().try_get(None);
    let input = api::TurnInput { session_key: "topic:b".into(), topic: ports.topic_by_id("b"), provider_name: "fake".into(), ..api::TurnInput::default() };
    ChatStream::start(Arc::new(ports), input, Windows { soft_ms: 50, grace_ms, hard_ms })
}

/// The text of the row of the turn and whether it is still open.
fn answer(app: &App) -> (String, bool) {
    app.ctx
        .db
        .read_blocking(|db| db.query_row("SELECT COALESCE(content, ''), partial FROM messages WHERE session_key = 'topic:b' AND role = 'assistant'", [], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0))))
        .expect("row")
}

/// CHAT-REL-03, the grace window: extended for a live process, which is asked to
/// re-attach each time, and final for a dead one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_turn_is_closed_only_when_its_process_is_gone() {
    let (app, fake) = with_fake("live-grace").await;
    *lock(&fake.alive) = Some(true);
    let mut turn = silent_turn(&app, 100, 600_000);
    let extended = run(&mut turn, || fake.resyncs.load(Ordering::SeqCst) >= 3).await;
    assert_eq!(answer(&app), (String::new(), true), "closed while its process was alive");
    assert!(extended, "the provider is asked to re-attach at every extension");
    *lock(&fake.alive) = Some(false);
    assert!(run(&mut turn, || !answer(&app).1).await, "a dead process is waited for");
    assert!(answer(&app).0.contains("Response timed out"), "{:?}", answer(&app));
}

/// CHAT-REL-03, the hard cap.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_hard_cap_spares_a_live_process_and_closes_a_provider_that_cannot_tell() {
    let (app, fake) = with_fake("live-hard").await;
    *lock(&fake.alive) = Some(true);
    // The grace window never expires here: only the cap can close the turn.
    let mut turn = silent_turn(&app, 600_000, 200);
    let start = std::time::Instant::now();
    run(&mut turn, || start.elapsed() > Duration::from_millis(900)).await;
    assert_eq!(answer(&app), (String::new(), true), "closed while its process was alive");
    *lock(&fake.alive) = None;
    assert!(run(&mut turn, || !answer(&app).1).await, "nobody vouches for this turn");
    assert!(answer(&app).0.contains("Hard timeout"), "{:?}", answer(&app));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_on_a_chat_without_a_turn_stops_the_work_its_last_turn_left() {
    use topics_server_chat_around::goal_continuation::{GoalContinuation, TurnEnd};
    let (app, fake) = with_fake("live-stop").await;
    let stop = || ask(&app, "POST", "/api/chat/abort", &[], json!({ "sessionKey": "topic:b" }));
    let nothing = (200, json!({ "ok": false, "reason": "no_active_stream", "cleared": false }));
    assert_eq!(stop().await, nothing);

    let now = topics_server_core::js::now_ms();
    app.ctx.db.write(move |db| Ok(topics_server_chat_around::goals::set_goal(db, "b", "ship it", None, now).is_ok())).await.expect("goal");
    let goals = app.services.get::<GoalContinuation>();
    let ended = TurnEnd { session_key: "topic:b".into(), topic_id: "b".into(), end: "end_turn".into(), background_work: true, used_tools: true, ..TurnEnd::default() };
    goals.on_turn_end(ended).await;
    assert!(goals.is_waiting("topic:b"), "control: the goal waits for the work");

    fake.background.store(true, Ordering::SeqCst);
    assert_eq!(stop().await, (200, json!({ "ok": true, "reason": "background_stopped", "cleared": false })));
    assert_eq!(*lock(&fake.aborts), [AbortReason::User]);
    assert!(!goals.is_waiting("topic:b"), "the goal waits for work that is gone");
    assert_eq!(stop().await, nothing);
}

/// Whose Stop it was decides what else it reaches: a person's takes the work of
/// the chat with it, a machine's only recycles the turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_cause_of_a_stop_is_written_as_it_was_said() {
    let (app, fake) = with_fake("live-cause").await;
    *lock(&fake.alive) = Some(true);
    let _turn = silent_turn(&app, 600_000, 600_000);
    let stopped = ask(&app, "POST", "/api/chat/abort", &[], json!({ "sessionKey": "topic:b", "cause": "stall" })).await;
    assert_eq!(stopped.0, 200);
    let ends = app.services.get::<crate::wire::chat::TurnEnds>();
    assert_eq!(ends.read("topic:b").expect("an end").0["cause"], "user", "only the server names a machine cause");

    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, true).expect("ports");
    let (said, reaches) = (|c: &str| ports.stop_cause(&HeaderMap::new(), &c.into()), |c: &str| ports.stops_subagents(&HeaderMap::new(), &c.into()));
    assert_eq!((said("stall"), said("user")), ("stall".into(), "user".into()));
    assert!(reaches("user") && !reaches("stall") && !reaches("send-now"));
}

/// A tool event used to rewrite the whole row, twice: a turn cost its length squared.
/// Counted by the database, whichever connection writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_tools_of_a_long_turn_do_not_rewrite_its_row_at_every_event() {
    use topics_server_chat_api::ports::{StreamPorts, TurnBody};
    let (app, _fake) = with_fake("live-row-writes").await;
    // By a connection of its own: the server's writer changes no schema.
    let file = app.ctx.db.read_blocking(|db| Ok(db.path().map(str::to_string))).expect("path").expect("a file");
    let schema = topics_server_core::rusqlite::Connection::open(file).expect("open");
    schema.execute_batch("CREATE TABLE row_writes (n INTEGER); CREATE TRIGGER count_row_writes AFTER UPDATE ON messages BEGIN INSERT INTO row_writes VALUES (1); END;").expect("trigger");
    drop(schema);
    let count = |query: &'static str| app.ctx.db.read_blocking(move |db| db.query_row(query, [], |r| r.get::<_, i64>(0))).expect("count");
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    let (key, row) = ("topic:b", StreamPorts::open_partial_row(&ports, "topic:b", ""));
    let row = row["id"].as_str().expect("row").to_string();
    StreamPorts::register_body_flush(&ports, key);
    let mut blocks: Vec<Value> = Vec::new();
    let persist = |blocks: &[Value]| {
        let body = TurnBody { session_key: key, row_id: &row, blocks, content: "said", thinking: "", tracked_tools: blocks.len(), reattach_snapshot: None };
        StreamPorts::persist_body(&ports, body, false, blocks.iter().map(|b| b.to_string().len()).sum(), false);
    };
    for i in 0..60 {
        let id = format!("t{i}");
        let call = json!({ "id": id, "name": "Read", "status": "running", "args": { "path": "x".repeat(200) } });
        StreamPorts::add_tool_call(&ports, key, call.clone(), &row);
        blocks.push(json!({ "kind": "tool", "toolCall": call }));
        persist(&blocks);
        StreamPorts::update_tool_result(&ports, key, &id, "done", None, 5, &row);
        blocks[i]["toolCall"]["status"] = "success".into();
        persist(&blocks);
    }
    let writes = count("SELECT COUNT(*) FROM row_writes");
    assert!(writes > 0 && writes <= 25, "{writes} writes of the row for 60 tools");

    // A question is on the row at once, and so is its answer.
    let asking = || StreamPorts::read_row_body(&ports, &row).expect("body")["blocksJson"].as_str().is_some_and(|b| b.contains("waiting_for_input"));
    blocks[59]["toolCall"]["status"] = "waiting_for_input".into();
    persist(&blocks);
    assert!(asking(), "a question waits for the throttle");
    blocks[59]["toolCall"]["status"] = "success".into();
    persist(&blocks);
    assert!(!asking(), "an answered question is still on the row");

    // What is owed lands by itself, and whoever reads the row before gets it whole.
    let tools = |row: &str| StreamPorts::read_row_body(&ports, row).expect("body")["blocksJson"].as_str().map_or(0, |b| b.matches("\"toolCall\"").count());
    blocks.push(json!({ "kind": "tool", "toolCall": { "id": "late", "status": "running" } }));
    persist(&blocks);
    assert_eq!(tools(&row), 60, "control: this write is deferred");
    let until = std::time::Instant::now() + Duration::from_secs(20);
    while tools(&row) < 61 && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(tools(&row), 61, "the deferred write never came");
    blocks.push(json!({ "kind": "tool", "toolCall": { "id": "later", "status": "running" } }));
    persist(&blocks);
    assert!(app.services.get::<topics_server_chat::api::TurnBodyFlushers>().flush(key));
    let body = StreamPorts::read_row_body(&ports, &row).expect("body");
    assert_eq!((tools(&row), &body["content"]), (62, &json!("said")));
}
