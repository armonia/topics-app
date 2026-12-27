//! Silent turns of the engines that run one child per turn, down to the child:
//! the provider is the server's own, and its command line is a script.

use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::SweepState;
use topics_server_core::js::now_ms;
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_providers::Provider;
use topics_server_review::checks::gate::ChecksLane;
use topics_server_shared::server::provider_hold::ProviderHolds;

use super::*;
use crate::wire::review::ChecksGate;

const KEY: &str = "topic:abcdef12";
const MINUTE: i64 = 60_000;

/// The engines find their programs through the environment, which is one.
static PROGRAMS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}");
}

/// A server with one chat on `engine`, whose program is `script`.
async fn with_engine(engine: &str, name: &str, script: &str) -> (Arc<App>, Arc<dyn Provider>) {
    let app = crate::wire::nodes::test_app(name);
    let program = app.ctx.home.join(engine);
    std::fs::write(&program, format!("#!/bin/sh\n{script}\n")).expect("program");
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).expect("mode");
    std::env::set_var(format!("{}_BIN", engine.to_uppercase()), &program);
    let provider = app.services.get::<Registry>().register(&ProviderConfig::new(engine)).expect("engine");
    let home = app.ctx.home.to_string_lossy().into_owned();
    let row = format!("INSERT INTO topics (id, name, slug, session_key, provider, project_path, created_at, updated_at) VALUES ('abcdef12-topic', 't', 't', '{KEY}', '{engine}', '{home}', 'x', 'x')");
    app.ctx.db.write(move |db| db.execute_batch(&row)).await.expect("topic");
    (app, provider)
}

/// Sends a message; the answer is read on, as a page would.
fn say(app: &Arc<App>) {
    let app = app.clone();
    tokio::spawn(async move {
        let body = json!({ "sessionKey": KEY, "messages": [{ "role": "user", "content": "go" }] }).to_string();
        let answer = super::route::post(&app, "/api/chat", body).await.expect("chat");
        assert!(answer.status().is_success(), "{}", answer.status());
        let _ = super::route::drain(answer.into_body()).await;
    });
}

/// One pass of the sweep on a chat that last spoke `ago` milliseconds ago.
async fn sweep(app: &Arc<App>, state: &Arc<Mutex<SweepState>>, ago: i64) {
    app.services.get::<PromptService>().streams().update_stream_activity(now_ms() - ago, KEY, None);
    let (app, state, handle) = (app.clone(), state.clone(), Handle::current());
    tokio::task::spawn_blocking(move || super::stale::pass(&app, &handle, &mut state::lock(&state)).expect("pass")).await.expect("sweep");
}

fn open(app: &App) -> bool {
    app.services.get::<PromptService>().streams().is_streaming(KEY).is_some()
}

/// The stop of the sweep reaches the child too, or it works on after its turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_child_is_waited_for_and_one_given_up_is_stopped() {
    let _programs = PROGRAMS.lock().await;
    for engine in ["codex", "muse"] {
        let (app, provider) = with_engine(engine, &format!("silent-{engine}"), "exec sleep 120").await;
        say(&app);
        let alive = || provider.is_turn_process_alive(KEY) == Some(true);
        until("the child never started", || open(&app) && alive()).await;

        let state = Arc::default();
        for _ in 0..2 {
            sweep(&app, &state, 4 * MINUTE).await;
            assert!(open(&app), "{engine}: closed while its child was alive");
        }
        assert!(alive(), "{engine}");

        // Past the ten minutes a live child without a tool is given up.
        sweep(&app, &Arc::default(), 11 * MINUTE).await;
        assert!(!open(&app), "{engine}: never given up");
        until("the child outlived its turn", || !alive()).await;
    }
}

/// A delivery waits for our checks for longer than a tool may run.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_delivery_waiting_for_our_checks_is_not_a_hung_tool() {
    let _programs = PROGRAMS.lock().await;
    let (app, provider) = with_engine("codex", "our-checks", "exec sleep 120").await;
    let card = "INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('t1', 'p', 'A card', 'in_progress', 'abcdef12-topic', 'x', 'x')";
    app.ctx.db.write(move |db| db.execute_batch(card)).await.expect("card");
    say(&app);
    until("the child never started", || open(&app) && provider.is_turn_process_alive(KEY) == Some(true)).await;
    let prompt = app.services.get::<PromptService>();
    let row = prompt.streams().is_streaming(KEY).map(|s| s.message_id.clone()).expect("row");
    let tool = json!({ "toolCalls": [{ "id": "d1", "name": "update_task", "status": "running", "startedAt": now_ms() - 40 * MINUTE }] });
    let writer = prompt.clone();
    app.ctx.db.write(move |db| Ok(writer.thread(db).update_last_message(KEY, tool.as_object().expect("object"), Some(&row)).map(drop).map_err(|e| e.to_string()))).await.expect("write").expect("tool");

    let gate = app.services.get::<ChecksGate>();
    let (over, wait) = tokio::sync::oneshot::channel::<()>();
    gate.leg("t1", None, 1, move |_: ChecksLane| async move {
        let _ = wait.await;
        Ok(None)
    })
    .await;
    sweep(&app, &Arc::default(), 4 * MINUTE).await;
    assert!(open(&app), "closed while it waited for our checks");

    drop(over);
    until("the round never ended", || !gate.is_running("t1")).await;
    sweep(&app, &Arc::default(), 4 * MINUTE).await;
    assert!(!open(&app), "control: the same tool with no round of checks is hung");
}

/// The wall a CLI names in its error holds it, and the chat moves on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_spent_codex_plan_is_held_and_the_chat_moves_to_the_next_engine() {
    let _programs = PROGRAMS.lock().await;
    let said = json!({ "type": "turn.failed", "error": { "message": "You've hit your usage limit. Try again at Dec 30th, 2099 5:00 PM." } });
    let (app, _codex) = with_engine("codex", "spent-plan", &format!("cat > /dev/null\ncat <<'END'\n{said}\nEND\nexit 1")).await;
    std::env::set_var("MUSE_BIN", app.ctx.home.join("codex"));
    app.services.get::<Registry>().register(&ProviderConfig::new("muse")).expect("muse");
    say(&app);
    let holds = app.services.get::<ProviderHolds>();
    until("the wall was not recorded", || holds.is_provider_held("codex", holds.now())).await;
    let pinned = || app.ctx.db.read_blocking(|db| db.query_row("SELECT provider FROM topics WHERE session_key = ?", [KEY], |r| r.get::<_, String>(0))).expect("topic");
    until("the chat stayed on a spent plan", || pinned() == "muse").await;
    until("the turn stayed open", || !open(&app)).await;
    let rows = app.ctx.db.read_blocking(|db| Ok(app.services.get::<PromptService>().thread(db).load_active_thread(KEY, Default::default()).expect("rows"))).expect("read");
    let last = rows.last().cloned().map(Value::Object).unwrap_or_default();
    assert!(last["content"].as_str().is_some_and(|c| c.contains("questa chat passa a muse")), "{last}");
}
