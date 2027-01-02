//! A turn that says nothing (CHAT-REL-03) and the work a closed one left
//! running, with a provider that answers what the test tells it.

use std::sync::atomic::{AtomicBool, AtomicUsize};

use topics_server_chat_api::ports::{AbortPorts, StreamPorts};
use topics_server_providers::{AbortReason, Capability, ChatMessage, CompletionOptions, CompletionResult, ProviderError, SendOutcome};

use crate::wire::chat_api::test_provider::only_provider;
use super::*;

/// `alive`: what it answers about its process, `None` for one that cannot tell.
#[derive(Default)]
pub(super) struct Fake {
    alive: Mutex<Option<bool>>,
    background: AtomicBool,
    resyncs: AtomicUsize,
    aborts: Mutex<Vec<AbortReason>>,
    /// `Some`: it can pick a turn up again, and how many times it was asked to.
    reattached: Mutex<Option<usize>>,
    /// `Some`: why it refuses every message.
    refuses: Mutex<Option<&'static str>>,
    /// The judge of the silent turns is asked under the name of Claude Code.
    named: std::sync::OnceLock<&'static str>,
    /// What it says when asked whether a silent turn is stuck.
    verdict: Mutex<&'static str>,
}

#[async_trait::async_trait]
impl Provider for Fake {
    fn name(&self) -> &str {
        self.named.get().copied().unwrap_or("fake")
    }
    fn capabilities(&self) -> &[Capability] {
        &[Capability::Streaming]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        match *lock(&self.refuses) {
            Some(why) => Err(ProviderError(why.into())),
            None => Ok(SendOutcome::default()),
        }
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        Ok(CompletionResult { content: lock(&self.verdict).to_string(), ..CompletionResult::default() })
    }
    fn is_turn_process_alive(&self, _: &str) -> Option<bool> {
        *lock(&self.alive)
    }
    async fn resync_stream(&self, _: &str) -> bool {
        self.resyncs.fetch_add(1, Ordering::SeqCst);
        true
    }
    fn reattaches(&self) -> bool {
        lock(&self.reattached).is_some()
    }
    async fn reattach(&self, _: &str, _: Handler, _: Option<&str>) -> Result<topics_server_providers::api::ReattachState, ProviderError> {
        *lock(&self.reattached).get_or_insert_default() += 1;
        Ok(topics_server_providers::api::ReattachState::Live)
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

/// The server of `sender_tests`, with the fake as its only provider.
pub(super) async fn with_fake(name: &str) -> (Arc<App>, Arc<Fake>) {
    let app = server(name).await;
    let fake = fake_on(&app);
    (app, fake)
}

pub(super) fn fake_on(app: &App) -> Arc<Fake> {
    let fake = Arc::new(Fake::default());
    only_provider(app, fake.clone());
    fake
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

/// The engine of a turn the clock gave up can still answer. Its words went to the window
/// and not to the row: at the next reload they were gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_that_comes_after_the_close_stays_on_the_row_under_the_cut() {
    let (app, fake) = with_fake("live-late").await;
    *lock(&fake.alive) = Some(false);
    let mut turn = silent_turn(&app, 100, 600_000);
    assert!(run(&mut turn, || !answer(&app).1).await, "never closed");
    let cut = answer(&app).0;
    turn.on_event(ProviderEvent::Done(Value::Null));
    assert_eq!(answer(&app).0, cut, "the turn ending twice wrote something");

    turn.on_event(ProviderEvent::TextDelta("The words ".into()));
    turn.on_event(ProviderEvent::TextDelta("that came late.".into()));
    turn.on_event(ProviderEvent::Done(Value::Null));
    assert_eq!(answer(&app), (format!("{cut}\n\nThe words that came late."), false));
    let blocks = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE session_key = 'topic:b' AND role = 'assistant'", [], |r| r.get(0))).expect("blocks");
    let blocks = topics_server_db::decode_col(&blocks).expect("readable").unwrap_or_default();
    assert!(blocks.contains("Response timed out") && blocks.contains("The words that came late."), "{blocks}");
}

/// After a restart a message sent again was picked up a second time: two streams on one row.
/// The provider spoke to the second; the first heard nothing, and when the process went idle
/// it wrote its timeout over the answer.
/// @covers TIMEDOUT-02
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stream_nobody_speaks_to_leaves_the_answer_of_the_other_alone() {
    for (name, grace_ms, hard_ms) in [("live-deaf-grace", 150, 600_000), ("live-deaf-hard", 600_000, 250)] {
        let (app, fake) = with_fake(name).await;
        *lock(&fake.alive) = Some(true);
        let mut deaf = silent_turn(&app, grace_ms, hard_ms);
        let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
        lock(&ports.live).provider = app.services.get::<Registry>().try_get(None);
        let input = api::TurnInput { session_key: "topic:b".into(), topic: ports.topic_by_id("b"), provider_name: "fake".into(), is_reattach: true, ..api::TurnInput::default() };
        let mut heard = ChatStream::start(Arc::new(ports), input, Windows { soft_ms: 600_000, grace_ms: 600_000, hard_ms: 600_000 });
        assert_eq!(heard.row_id(), deaf.row_id(), "control: one row for both");
        heard.on_event(ProviderEvent::TextDelta("The whole answer.".into()));
        heard.on_event(ProviderEvent::Done(Value::Null));
        assert_eq!(answer(&app), ("The whole answer.".into(), false));

        *lock(&fake.alive) = Some(false);
        let start = std::time::Instant::now();
        run(&mut deaf, || start.elapsed() > Duration::from_millis(900)).await;
        assert!(deaf.finalized(), "{name}: it waits for ever");
        assert_eq!(answer(&app), ("The whole answer.".into(), false), "{name}");
        assert_eq!(*lock(&fake.aborts), [], "{name}: the provider was told to stop the turn that came next");
    }
}

/// The dispatcher of a card after a restart: the turn it goes to pick up is the one a
/// command's wake has just opened here. It follows that one, and reads its real end.
/// @covers TIMEDOUT-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_already_followed_here_is_not_picked_up_a_second_time() {
    use topics_server_chat::api::{run_headless_reattach, HeadlessOptions};
    for (name, last, expected) in [
        ("live-once-done", ProviderEvent::Done(Value::Null), "end_turn"),
        ("live-once-error", ProviderEvent::Error("the model went away".into()), "error"),
    ] {
        let (app, fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        *lock(&fake.alive) = Some(true);
        *lock(&fake.reattached) = Some(0);
        let mut turn = silent_turn(&app, 600_000, 600_000);
        let headless = app.services.get::<crate::wire::chat::Headless>();
        let dispatcher = tokio::task::spawn_blocking(move || run_headless_reattach(&*headless, "topic:b", HeadlessOptions::default(), Some("fake"), true));
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(*lock(&fake.reattached), Some(0), "{name}: a second stream on the turn");
        assert!(!dispatcher.is_finished(), "{name}: the dispatcher thinks the turn is over");

        turn.on_event(ProviderEvent::TextDelta("The whole answer.".into()));
        turn.on_event(last);
        // Who opened the turn takes its end first, as a headless driver does.
        app.services.get::<crate::wire::chat::TurnEnds>().take("topic:b");
        let end = tokio::time::timeout(Duration::from_secs(20), dispatcher).await.expect("it waits for ever").expect("join").expect("end");
        assert_eq!(end["end"], expected, "{name}: {end}");
        assert!(answer(&app).0.starts_with("The whole answer."), "{name}");
    }
}

/// The stream that held the turn goes before its end is written, or writes none: who
/// waited must not hear that a cut turn ended well.
/// @covers TIMEDOUT-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn who_waits_for_a_followed_turn_never_takes_a_cut_for_a_good_end() {
    use topics_server_chat::api::{run_headless_reattach, HeadlessOptions};
    use topics_server_prompt::service::PromptService;
    for (name, written, on_row, expected) in [
        ("live-cut-late", true, "closed-outside", "cancelled"),
        ("live-cut-mute", false, "error", "error"),
        ("live-done-mute", false, "done", "end_turn"),
    ] {
        let (app, fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        *lock(&fake.alive) = Some(true);
        *lock(&fake.reattached) = Some(0);
        let turn = silent_turn(&app, 600_000, 600_000);
        let headless = app.services.get::<crate::wire::chat::Headless>();
        let dispatcher = tokio::task::spawn_blocking(move || run_headless_reattach(&*headless, "topic:b", HeadlessOptions::default(), Some("fake"), true));
        tokio::time::sleep(Duration::from_millis(1500)).await;

        let row = turn.row_id().to_string();
        let path = app.ctx.db.read_blocking(|db| Ok(db.path().unwrap_or_default().to_string())).expect("path");
        {
            let db = topics_server_core::rusqlite::Connection::open(path).expect("open");
            db.execute("UPDATE messages SET partial = 0, end_reason = ? WHERE id = ?", [on_row, row.as_str()]).expect("row");
            let prompt = app.services.get::<PromptService>();
            prompt.end_stream(&prompt.thread(&db), "topic:b", &topics_server_prompt::EndStreamOpts::default());
        }
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(!dispatcher.is_finished(), "{name}: it did not wait for the end to be written");
        if written {
            app.services.get::<crate::wire::chat::TurnEnds>().record("topic:b", serde_json::json!({ "end": "cancelled", "cause": "watchdog" }));
        }
        let end = tokio::time::timeout(Duration::from_secs(20), dispatcher).await.expect("it waits for ever").expect("join").expect("end");
        assert_eq!(end["end"], expected, "{name}: {end}");
    }
}

/// A turn the provider refused wrote no end, and who had opened it read a normal one: a card
/// counted as delivered with nothing done. The end of a Stop already written stays.
/// @covers TIMEDOUT-04
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_that_never_started_is_not_a_turn_that_ended_well() {
    use topics_server_chat::api::{run_headless_turn, HeadlessOptions};
    for (name, why, cause) in [("live-refused", "spawn ENOENT", "provider-error"), ("live-limited", "429 rate limit", "rate-limit")] {
        let (app, fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        *lock(&fake.refuses) = Some(why);
        let headless = app.services.get::<crate::wire::chat::Headless>();
        let card = tokio::task::spawn_blocking(move || run_headless_turn(&*headless, "topic:b", "go", HeadlessOptions::default(), None, &[]));
        let end = tokio::time::timeout(Duration::from_secs(30), card).await.expect("it waits for ever").expect("join").expect("end");
        assert_eq!((&end["end"], &end["cause"]), (&json!("error"), &json!(cause)), "{name}: {end}");
    }

    let (app, _fake) = with_fake("live-stopped-first").await;
    let mut turn = silent_turn(&app, 600_000, 600_000);
    let ends = app.services.get::<crate::wire::chat::TurnEnds>();
    ends.record("topic:b", json!({ "end": "cancelled", "cause": "user" }));
    turn.close_turn_with_failure("aborted");
    assert_eq!(ends.read("topic:b").expect("an end").0["cause"], "user", "a person's Stop became an error, and the card tries again");
}

/// Its stream was closed between the refusal and the first look: the wait ran out, and the turn
/// was sent again.
/// @covers TIMEDOUT-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_that_ended_as_it_was_refused_is_read_from_its_row() {
    use topics_server_chat::ports::HeadlessHost;
    let (app, _fake) = with_fake("live-ended-meanwhile").await;
    crate::wire::chat::start(&app);
    let turn = silent_turn(&app, 600_000, 600_000);
    let row = turn.row_id().to_string();
    app.services.get::<crate::wire::chat::TurnEnds>().record("topic:b", json!({ "end": "max_tokens" }));
    app.services.get::<topics_server_prompt::service::PromptService>().streams().forget("topic:b");
    tokio::time::sleep(Duration::from_millis(50)).await;
    let headless = app.services.get::<crate::wire::chat::Headless>();
    let waited = tokio::task::spawn_blocking(move || headless.follow_live("topic:b", Some(&row), topics_server_core::js::now_ms(), 600_000));
    let end = tokio::time::timeout(Duration::from_secs(10), waited).await.expect("it waits for a turn that is over").expect("join").expect("end");
    assert_eq!(end["end"], "max_tokens");

    // Its stream still there: an end from before it opened is of an earlier try of the same message.
    let (app, _fake) = with_fake("live-earlier-try").await;
    crate::wire::chat::start(&app);
    app.services.get::<crate::wire::chat::TurnEnds>().record("topic:b", json!({ "end": "end_turn" }));
    tokio::time::sleep(Duration::from_millis(50)).await;
    let turn = silent_turn(&app, 600_000, 600_000);
    let (row, closed) = (turn.row_id().to_string(), turn.row_id().to_string());
    let headless = app.services.get::<crate::wire::chat::Headless>();
    let waited = tokio::task::spawn_blocking(move || headless.follow_live("topic:b", Some(&row), topics_server_core::js::now_ms(), 600_000));
    tokio::time::sleep(Duration::from_millis(600)).await;
    app.ctx.db.write(move |db| db.execute("UPDATE messages SET partial = 0, end_reason = 'error' WHERE id = ?", [closed])).await.expect("row");
    app.services.get::<topics_server_prompt::service::PromptService>().streams().forget("topic:b");
    let end = tokio::time::timeout(Duration::from_secs(20), waited).await.expect("it waits for ever").expect("join").expect("end");
    assert_eq!(end["end"], "error", "{end}");
}

/// The end of the turn before, written late, was read as the one of the turn followed; and an end
/// written just before the wait began was not read at all, so a row that says `done` hid it.
/// @covers TIMEDOUT-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn who_waits_for_a_followed_turn_reads_the_end_of_that_one() {
    use topics_server_chat::api::{run_headless_reattach, HeadlessOptions};
    use topics_server_prompt::service::PromptService;
    for (name, of_turn, end, on_row, expected) in [("live-other-end", "u-before", "end_turn", "error", "error"), ("live-own-end", "u-mine", "max_tokens", "done", "max_tokens")] {
        let (app, fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        *lock(&fake.alive) = Some(true);
        *lock(&fake.reattached) = Some(0);
        let turn = silent_turn(&app, 600_000, 600_000);
        let row = turn.row_id().to_string();
        sql(&app, "INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u-mine', 'topic:b', 'user', 'go', 0, 'x', 0)".into()).await;
        let mine = row.clone();
        app.ctx.db.write(move |db| db.execute("UPDATE messages SET parent_id = 'u-mine' WHERE id = ?", [mine])).await.expect("parent");
        let headless = app.services.get::<crate::wire::chat::Headless>();
        let dispatcher = tokio::task::spawn_blocking(move || run_headless_reattach(&*headless, "topic:b", HeadlessOptions::default(), Some("fake"), true));
        tokio::time::sleep(Duration::from_millis(1200)).await;
        app.services.get::<crate::wire::chat::TurnEnds>().record("topic:b", json!({ "end": end, "turnId": of_turn }));
        app.ctx.db.write(move |db| db.execute("UPDATE messages SET partial = 0, end_reason = ? WHERE id = ?", [on_row, row.as_str()])).await.expect("row");
        app.services.get::<PromptService>().streams().forget("topic:b");
        let found = tokio::time::timeout(Duration::from_secs(20), dispatcher).await.expect("it waits for ever").expect("join").expect("end");
        assert_eq!(found["end"], expected, "{name}: {found}");
    }
}

/// A wake arms no stall watch and the clocks of a stream spare a live process: whoever waits
/// for that turn is the only one left to notice that it is stuck.
/// @covers TIMEDOUT-03
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_followed_turn_that_is_stuck_is_judged_and_a_working_one_is_left_alone() {
    use topics_server_chat::api::{run_headless_reattach, HeadlessOptions};
    for (name, verdict, talks) in [("live-stuck", "stuck", false), ("live-slow", "alive", false), ("live-talks", "stuck", true)] {
        let (app, fake) = (server(name).await, Arc::new(Fake::default()));
        fake.named.set("claude-code").expect("name");
        only_provider(&app, fake.clone());
        crate::wire::chat::start(&app);
        *lock(&fake.alive) = Some(true);
        *lock(&fake.reattached) = Some(0);
        *lock(&fake.verdict) = verdict;
        sql(&app, "INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'go', 0, 'x', 0)".into()).await;
        let mut turn = silent_turn(&app, 600_000, 600_000);
        let headless = app.services.get::<crate::wire::chat::Headless>();
        let options = HeadlessOptions { idle_ms: Some(1200), ..HeadlessOptions::default() };
        let dispatcher = tokio::task::spawn_blocking(move || run_headless_reattach(&*headless, "topic:b", options, Some("claude-code"), true));
        for _ in 0..12 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            if talks {
                turn.on_event(ProviderEvent::TextDelta("A word. ".into()));
            }
        }
        if verdict == "stuck" && !talks {
            let end = tokio::time::timeout(Duration::from_secs(20), dispatcher).await.expect("nobody judges it").expect("join").expect("end");
            assert_eq!((&end["end"], &end["cause"]), (&json!("cancelled"), &json!("stall")), "{name}: {end}");
            assert_eq!(*lock(&fake.aborts), [AbortReason::Stall], "{name}");
        } else {
            assert!(!dispatcher.is_finished() && lock(&fake.aborts).is_empty(), "{name}: a working turn was stopped");
            // A turn that ends with no word at all is an error of its own.
            turn.on_event(ProviderEvent::TextDelta("Done.".into()));
            turn.on_event(ProviderEvent::Done(Value::Null));
            let end = tokio::time::timeout(Duration::from_secs(20), dispatcher).await.expect("it waits for ever").expect("join").expect("end");
            assert_eq!(end["end"], "end_turn", "{name}: {end}");
        }
    }
}

/// The Stop was left to a task: on a loaded computer it ran after the next message was sent.
/// One thread here, so a task cannot have run yet.
/// @covers TIMEDOUT-01
#[tokio::test(flavor = "current_thread")]
async fn a_stop_has_reached_the_provider_before_its_route_answers() {
    let (app, fake) = with_fake("live-stop-now").await;
    *lock(&fake.alive) = Some(true);
    let _turn = silent_turn(&app, 600_000, 600_000);
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    lock(&ports.live).provider = app.services.get::<Registry>().try_get(None);
    AbortPorts::provider_abort(&ports, "topic:b", "user");
    assert_eq!(*lock(&fake.aborts), [AbortReason::User], "whoever writes next is stopped in its place");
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

/// @covers ASK-15
/// ASK-15: releasing the wait alone handed the model an error, and it went on
/// without the person in a chat nobody sees any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn archiving_a_chat_that_waits_for_an_answer_stops_its_turn_and_keeps_the_question() {
    use crate::wire::chat_around::outbound::route_on_card;
    use crate::wire::tasks::Board;
    use topics_server_shared::server::ask_user_bridge::{AskUserBridge, AskUserBridgeOptions};
    use topics_server_tasks::side::runs::ask_routing::RoutedAsks;
    for with_turn in [true, false] {
        let (app, fake) = with_fake(&format!("live-archive-{with_turn}")).await;
        *lock(&fake.alive) = Some(true);
        let mut turn = silent_turn(&app, 600_000, 600_000);
        let question = json!([{ "kind": "tool", "toolCall": {
            "id": "ask-1", "name": "ask_user_question", "status": "waiting_for_input", "args": { "questions": [{ "question": "Which colour?" }] },
        } }]).to_string();
        app.ctx.db.write(move |db| db.execute("UPDATE messages SET blocks = ? WHERE session_key = 'topic:b' AND role = 'assistant'", [question])).await.expect("question");
        let streams = app.services.get::<topics_server_prompt::service::PromptService>();
        if !with_turn {
            // A turn no route follows: there is no stream to stop.
            streams.streams().forget("topic:b");
        }
        sql(&app, "INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('t1', 'p', 'A card', 'in_progress', 'b', 'x', 'x')".into()).await;
        let (board, asks) = (app.services.get::<Board>(), app.services.get::<RoutedAsks>());
        let bridge = app.services.get::<AskUserBridge>();
        bridge.begin_ask("topic:b", None, Some("Which colour?"));
        let asked = vec![json!({ "question": "Which colour?", "header": "colour", "class": "decision", "options": [{ "label": "Blue" }, { "label": "Red" }] })];
        let routed = tokio::task::block_in_place(|| route_on_card(&app.ctx, &board, &asks, "topic:b", asked)).expect("route").expect("the chat has a card");
        assert!(routed.shown, "control: the question is on the card");
        let (told, heard) = std::sync::mpsc::channel();
        bridge.wait_for_answer("topic:b", AskUserBridgeOptions { timeout_ms: Some(600_000), ..Default::default() }, move |end| drop(told.send(end.is_err())));

        assert_eq!(ask(&app, "DELETE", "/api/topics/b", &[], json!({ "archived": true })).await.0, 200);
        let over = || streams.streams().is_streaming("topic:b").is_none() && !bridge.has_pending_ask("topic:b");
        assert!(run(&mut turn, over).await, "with a turn: {with_turn}: the turn still waits");
        // The bridge drops the question first and tells the waiter right after.
        assert_eq!(heard.recv_timeout(std::time::Duration::from_secs(5)), Ok(true), "the wait of the tool ends without an answer");
        if with_turn {
            assert_eq!(*lock(&fake.aborts), [AbortReason::Superseded], "the agent was not told to stop");
        }
        // On the card the question stays too, its thread says nothing else, and the leg that ends closes nothing.
        assert_eq!(asks.pending("t1").map(|p| p.ask_id), routed.ask_id);
        let closed = tokio::task::block_in_place(|| asks.close(&*board, routed.ask_id.as_deref(), "nobody waits"));
        let said = app.ctx.db.read_blocking(|db| db.query_row("SELECT COUNT(*) FROM task_comments WHERE task_id = 't1'", [], |r| r.get::<_, i64>(0))).expect("thread");
        assert_eq!((closed, said), (false, 1));
        let call = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE session_key = 'topic:b' AND role = 'assistant'", [], |r| r.get::<_, topics_server_core::rusqlite::types::Value>(0))).expect("row");
        let call = topics_server_db::decode_col(&call).expect("column").expect("blocks");
        let call = serde_json::from_str::<Value>(&call).expect("json")[0]["toolCall"].clone();
        assert_eq!((&call["status"], &call["askerGone"], &call["askEnded"]), (&json!("waiting_for_input"), &json!(true), &Value::Null), "{call}");
    }
}

/// The board's card answers through the review route: an agent stopped on its question must hear it there, because a
/// resume waits for the end of the turn and the turn waits for the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_from_a_card_in_review_reaches_the_agent_that_waits_for_it() {
    use crate::wire::{chat_around::outbound::route_on_card, tasks::Board};
    use topics_server_shared::server::ask_user_bridge::{AskUserBridge, AskUserBridgeOptions};
    use topics_server_tasks::side::runs::ask_routing::RoutedAsks;
    let (app, _fake) = with_fake("live-card-answer").await;
    sql(&app, "INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('t1', 'p', 'A card', 'review', 'b', 'x', 'x')".into()).await;
    let (board, asks, bridge) = (app.services.get::<Board>(), app.services.get::<RoutedAsks>(), app.services.get::<AskUserBridge>());
    bridge.begin_ask("topic:b", None, Some("When?"));
    let asked = vec![
        json!({ "question": "When?", "header": "when", "class": "decision", "options": [{ "label": "At 18", "description": "the night before" }, "At 9"] }),
        json!({ "question": "New ones too?", "header": "who", "class": "decision", "options": ["Yes", "No"] }),
    ];
    let routed = tokio::task::block_in_place(|| route_on_card(&app.ctx, &board, &asks, "topic:b", asked)).expect("route").expect("the chat has a card");
    assert!(routed.shown, "control: the questions are on the card");
    let (told, heard) = std::sync::mpsc::channel();
    bridge.wait_for_answer("topic:b", AskUserBridgeOptions { timeout_ms: Some(600_000), ..Default::default() }, move |end| drop(told.send(end.ok().map(|a| json!(a)))));
    let words = "When?\n\u{2192} At 18 (the night before)\n\nNew ones too?\n\u{2192} No";
    let (status, card) = ask(&app, "POST", "/api/boards/p/tasks/t1/review", &[("x-topics-action-origin", "interface".to_string())], json!({ "decision": "reject", "comment": words })).await;
    assert_eq!((status, &card["status"]), (200, &json!("review")), "{card}");
    assert_eq!(heard.recv_timeout(std::time::Duration::from_secs(5)), Ok(Some(json!({ "when": "At 18", "who": "No" }))));
    assert!(asks.pending("t1").is_none(), "the question is over");
    let said = app.ctx.db.read_blocking(|db| db.query_row("SELECT content FROM task_comments WHERE task_id = 't1' AND author = 'user'", [], |r| r.get::<_, String>(0))).expect("thread");
    assert_eq!(said, words);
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

/// A turn taken back after a restart keeps the row it found until it ends. Reading that row
/// again at every event, and copying the timeline for every window, held whole cores and
/// gigabytes for minutes. Measured against one reading of the same row, on the same machine.
/// @covers PERF-REATTACH-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_taken_back_reads_its_row_once_and_shares_its_timeline() {
    use topics_server_chat_api::ports::{StreamPorts, TurnBody};
    let (app, _fake) = with_fake("live-reattach-cost").await;
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    let key = "topic:b";
    let row = StreamPorts::open_partial_row(&ports, key, "")["id"].as_str().expect("row").to_string();
    StreamPorts::start_stream(&ports, key, &row, true, true);
    let tool = |i: usize| json!({ "kind": "tool", "toolCall": { "id": format!("t{i}"), "name": "Read", "status": "success", "result": "x".repeat(40), "args": { "a": 1, "b": [1, 2, 3], "c": "d" } } });
    let mut old: Vec<Value> = (0..20_000).map(tool).collect();
    old[1]["toolCall"]["userResponse"] = "at 18".into();
    let text = serde_json::to_string(&old).expect("text");
    let snapshot = json!({ "content": "a longer answer", "thinking": null, "toolCallsJson": null, "blocksJson": text });
    let started = std::time::Instant::now();
    drop(serde_json::from_str::<Value>(&text).expect("read"));
    let one_reading = started.elapsed();

    let produced: Vec<Value> = [0, 1].map(|i| json!({ "kind": "tool", "toolCall": { "id": format!("t{i}"), "status": "running" } })).into();
    let persist = |blocks: &[Value]| {
        let body = TurnBody { session_key: key, row_id: &row, blocks, content: "a", thinking: "", tracked_tools: blocks.len(), reattach_snapshot: Some(&snapshot) };
        StreamPorts::persist_body(&ports, body, false, 1000, false);
    };
    // The first event writes the row whole: it is not what repeats.
    persist(&produced[..1]);
    let started = std::time::Instant::now();
    for _ in 0..60 {
        persist(&produced);
    }
    let spent = started.elapsed();
    // Read at every event, the row cost two readings each: 120. A loaded machine gives 15 to 19.
    assert!(spent < one_reading * 40, "60 events took {spent:?}, one reading of the row takes {one_reading:?}");

    // What a window is shown is the replay, with the person's answer, and no copy per window.
    let shown = || ports.prompt.streams().all().into_iter().find(|s| s.session_key == key).and_then(|s| s.replayed_blocks).expect("the replay");
    let (one, other) = (shown(), shown());
    assert!(Arc::ptr_eq(&one, &other), "two windows, two copies of the timeline");
    assert_eq!((one.len(), &one[1]["toolCall"]["userResponse"]), (2, &json!("at 18")));
    // The row does not shrink under what it held.
    assert_eq!(lock(&ports.body.unsaved).blocks.len(), 20_000);
    assert_eq!(lock(&ports.body.unsaved).replayed.clone().expect("replayed").0, "a longer answer");
}

/// A window that connects at any moment of a turn taken back gets every piece said so far: the
/// timeline is handed over every ten, and what came after it was missing for the rest of the turn.
/// @covers CCLI-04
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_that_connects_during_a_replay_misses_no_piece() {
    use topics_server_chat_api::ports::{StreamPorts, TurnBody};
    use crate::wire::chat::hub_ports::catchup_frames;
    let (app, _fake) = with_fake("live-reattach-pieces").await;
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    let key = "topic:b";
    let row = StreamPorts::open_partial_row(&ports, key, "")["id"].as_str().expect("row").to_string();
    StreamPorts::start_stream(&ports, key, &row, true, true);
    let snapshot = json!({ "content": "1 2 3 ", "thinking": null, "toolCallsJson": null, "blocksJson": r#"[{"kind":"text","text":"1 2 3 "}]"# });
    StreamPorts::open_replay(&ports, key, &row, &snapshot, &[]);
    let shown = || {
        let frame = catchup_frames(&app, &|_| true).into_iter().find(|f| f["sessionKey"] == key).expect("frame");
        let text = |kind: &str| frame["blocks"].as_array().into_iter().flatten().filter(|b| b["kind"] == kind).filter_map(|b| b["text"].as_str()).collect::<String>();
        assert_eq!((text("text"), text("thinking")), (frame["content"].as_str().unwrap_or_default().to_string(), frame["thinking"].as_str().unwrap_or_default().to_string()));
        frame
    };
    let (mut said, mut blocks) = (String::new(), vec![json!({ "kind": "text", "text": "" })]);
    for piece in 1..=25 {
        said.push_str(&format!("{piece} "));
        blocks[0]["text"] = said.clone().into();
        StreamPorts::update_stream_content(&ports, key, &said, "");
        if piece % 10 == 0 {
            let body = TurnBody { session_key: key, row_id: &row, blocks: &blocks, content: &said, thinking: "", tracked_tools: 0, reattach_snapshot: Some(&snapshot) };
            StreamPorts::persist_body(&ports, body, true, 100, false);
        }
        assert_eq!(shown()["content"], json!(said), "after piece {piece}");
    }
    // Reasoning after the text is a block of its own, and so is the text that follows it.
    StreamPorts::update_stream_content(&ports, key, &said, "hm");
    StreamPorts::update_stream_content(&ports, key, &format!("{said}26 "), "hm");
    let kinds: Vec<Value> = shown()["blocks"].as_array().expect("blocks").iter().map(|b| b["kind"].clone()).collect();
    assert_eq!(kinds, ["text", "thinking", "text"]);
}

/// The final write of an answer is refused while another holds the database: it
/// is owed, not lost.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_final_write_the_database_refused_lands_once_it_is_free() {
    let (app, _) = with_fake("live-busy-final").await;
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    ports.db("short wait", |db| db.busy_timeout(Duration::from_millis(50)));
    let row = "INSERT INTO messages (id, session_key, role, content, timestamp, partial) VALUES ('r1', 'topic:b', 'assistant', '', '2026-01-01', 1)";
    app.ctx.db.write(move |db| db.execute_batch(row)).await.expect("row");
    let path = app.ctx.db.read_blocking(|db| Ok(db.path().expect("file").to_string())).expect("path");
    let holder = topics_server_core::rusqlite::Connection::open(path).expect("second connection");
    holder.execute_batch("BEGIN IMMEDIATE").expect("held");

    let patch = json!({ "content": "the answer", "clearsPartial": true });
    assert!(StreamPorts::update_message(&ports, "topic:b", patch, Some("r1")).is_none());
    holder.execute_batch("COMMIT").expect("released");
    for _ in 0..200 {
        if answer(&app) == ("the answer".to_string(), false) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("never written: {:?}", answer(&app));
}

/// PROJECT-15: the chats of a deleted project stay, and none goes on spending
/// where the person no longer sees it. The chats of the others are not touched.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deleting_a_project_stops_the_turns_of_its_chats() {
    let (app, fake) = with_fake("live-project").await;
    sql(&app, "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/work/project', 'x', 'x'), ('q', 'q', 'q', '/work/other', 'x', 'x')".into()).await;
    let _turn = silent_turn(&app, 600_000, 600_000);
    let streams = app.services.get::<topics_server_prompt::service::PromptService>();
    let working = || streams.streams().is_streaming("topic:b").is_some();
    assert!(working());

    assert_eq!(ask(&app, "DELETE", "/api/projects/q", &[], json!({})).await.0, 200);
    assert!(working() && lock(&fake.aborts).is_empty(), "another project's chat was stopped");
    assert_eq!(ask(&app, "DELETE", "/api/projects/nobody", &[], json!({})).await.0, 404);
    assert!(working(), "a refusal stopped a chat");

    let (status, said) = ask(&app, "DELETE", "/api/projects/p", &[], json!({})).await;
    assert_eq!((status, &said["ok"]), (200, &json!(true)), "{said}");
    assert_eq!(lock(&fake.aborts).len(), 1, "the engine was not told to stop");
    assert!(!working(), "the turn goes on after its project is gone");
    let open = app.ctx.db.read(|db| db.query_row("SELECT COUNT(*) FROM messages WHERE session_key = 'topic:b' AND partial != 0", [], |r| r.get::<_, i64>(0))).await.expect("messages");
    assert_eq!(open, 0, "an answer is still being written");
    let chats = app.ctx.db.read(|db| db.query_row("SELECT COUNT(*) FROM topics WHERE id = 'b' AND archived = 0", [], |r| r.get::<_, i64>(0))).await.expect("chats");
    assert_eq!(chats, 1, "the chat itself stays");
}

/// The error at the end of the answer and its text, as the window reads them.
fn last_error(app: &App) -> String {
    let blocks = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE session_key = 'topic:b' AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1", [], |r| r.get(0))).expect("blocks");
    let blocks: Vec<Value> = serde_json::from_str(&topics_server_db::decode_col(&blocks).expect("readable").unwrap_or_default()).expect("json");
    blocks.iter().rev().find(|b| b["kind"] == "error").and_then(|b| b["text"].as_str()).unwrap_or_default().to_string()
}

/// A turn an outage cut asked the person to send the message again while the sweep was about to do it:
/// the work ran twice. It asks only where nobody will.
/// @covers RESUME-07
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cut_turn_asks_for_the_message_again_only_when_nobody_sends_it() {
    let person = "INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'go', 0, 'x', 0)";
    let machine = r#"INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'done', '[{"kind":"process-exit","wake":true}]', 0, 'x', 0)"#;
    let outage = || ProviderEvent::Done(json!({ "turnEnd": { "end": "error", "cause": "api-unavailable", "detail": "API 503" } }));
    let limit = || ProviderEvent::Error("API 429: rate limit, every retry was spent".into());
    for (name, row, event, resumes) in [
        ("cut-of-a-person", person, outage(), true),
        ("cut-of-a-machine", machine, outage(), false),
        ("cut-by-the-limit", person, limit(), true),
    ] {
        let (app, _fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        sql(&app, row.into()).await;
        let mut turn = silent_turn(&app, 600_000, 600_000);
        turn.on_event(ProviderEvent::TextDelta("Half an answer.".into()));
        turn.on_event(event);
        let said = last_error(&app);
        assert!(said.starts_with("Turno interrotto"), "{name}: {said}");
        assert_eq!((said.contains("Riprende da solo"), said.contains("nuovo messaggio")), (resumes, !resumes), "{name}: {said}");
    }
}

/// An answer cut short, and one the model refused, said nothing: an empty bubble, or half a text with no word on why.
/// @covers RESUME-07
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_cut_short_or_refused_says_why_and_what_to_do() {
    for (name, end, text, why, what) in [
        ("cut-short", json!({ "end": "max_tokens" }), "Half an answer.", "Risposta tagliata", "un pezzo alla volta"),
        ("cut-before-a-word", json!({ "end": "max_tokens" }), "", "Risposta tagliata", "in più pezzi"),
        ("refused", json!({ "end": "refusal", "detail": "not this" }), "", "rifiutata dal modello: not this", "riformulalo"),
    ] {
        let (app, _fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        let mut turn = silent_turn(&app, 600_000, 600_000);
        if !text.is_empty() {
            turn.on_event(ProviderEvent::TextDelta(text.into()));
        }
        turn.on_event(ProviderEvent::Done(json!({ "turnEnd": end })));
        let said = last_error(&app);
        assert!(said.contains(why) && said.contains(what), "{name}: {said}");
    }
}

/// After «too many requests» the message went out again at every pass, into the same wall.
/// @covers RESUME-07
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_the_limit_cut_goes_out_again_only_when_an_account_is_free() {
    use topics_server_native_agent::access::{Access, AccessPorts, Env};
    use topics_server_native_agent::host::access::{Files, Holds, Models, Security};

    let app = server("limit-still-full").await;
    let fake = Arc::new(Fake::default());
    fake.named.set("claude-code").expect("named once");
    only_provider(&app, fake);
    let limited = Arc::new(AtomicBool::new(true));
    let says = limited.clone();
    let accounts = move || {
        let limited = says.load(Ordering::SeqCst);
        async move { axum::Json(json!({ "profiles": [{ "limited": limited }] })) }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("port");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, axum::Router::new().route("/api/profiles", axum::routing::get(accounts))).await });
    let home = app.ctx.home.to_string_lossy().into_owned();
    let lookup = move |name: &str| match name {
        "HOME" => Some(home.clone()),
        "ANTHROPIC_BASE_URL" | "TOPICS_SWITCHBOARD_URL" => Some(url.clone()),
        _ => None,
    };
    let ports = AccessPorts { files: Arc::new(Files), security: Arc::new(Security), holds: Arc::new(Holds::over(Box::new(|| None))), models: Arc::new(Models) };
    app.services.swap(Arc::new(Access::new(Env::new(lookup, false), ports)));

    let at = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 5 * 60_000);
    let notice = topics_server_shared::server::cancelled_notice::RATE_LIMIT_NOTICE.trim_start_matches("⚠️ ");
    sql(&app, format!("INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'go', 0, '{at}', 0);")).await;
    sql(&app, format!(r#"INSERT INTO messages (id, session_key, role, content, blocks, parent_id, partial, timestamp, sort_order) VALUES ('a0', 'topic:b', 'assistant', 'half', '[{{"kind":"error","text":"{}"}}]', 'u0', 0, '{at}', 1);"#, notice.replace('\'', "''"))).await;

    let sent_again = || {
        let blocks = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE id = 'a0'", [], |r| r.get(0))).expect("blocks");
        topics_server_db::decode_col(&blocks).expect("readable").unwrap_or_default().contains("ripreso")
    };
    let resume = crate::wire::chat::resume::Resume::new(app.clone(), tokio::runtime::Handle::current());
    for (full, expected) in [(true, false), (false, true)] {
        limited.store(full, Ordering::SeqCst);
        let resume = resume.clone();
        // The pass waits for the turn it opened: this one never ends, its trace is written before.
        std::thread::spawn(move || resume.pass(None));
        for _ in 0..if full { 60 } else { 400 } {
            if sent_again() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(sent_again(), expected, "every account full: {full}");
    }
}
