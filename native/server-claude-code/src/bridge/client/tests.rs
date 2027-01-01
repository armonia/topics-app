//! The cases of Bun's client tests (`server/lib/ai-bridge-*.test.ts`) against a
//! fake daemon that answers exactly when the test says.
//!
//! @covers RUNTIME-28

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

use super::*;
use crate::bridge::daemon_argv::{ai_bridge_daemon_launch, Launch, AI_BRIDGE_DAEMON_FLAG};
use crate::bridge::errors::should_recycle_socket;

struct Daemon {
    path: String,
    frames: UnboundedReceiver<Value>,
    /// `None` hangs up.
    say: UnboundedSender<Option<Value>>,
}

impl Daemon {
    /// The next request of the client, pings aside.
    async fn next(&mut self) -> Value {
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(5), self.frames.recv()).await.ok().flatten().expect("a frame");
            if frame["type"] != "ping" {
                return frame;
            }
        }
    }

    fn say(&self, frame: Value) {
        let _ = self.say.send(Some(frame));
    }

    fn hang_up(&self) {
        let _ = self.say.send(None);
    }
}

fn daemon() -> Daemon {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let path = std::env::temp_dir()
        .join(format!("abt-{}-{}.sock", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)))
        .to_string_lossy()
        .into_owned();
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path).expect("bind");
    let (got, frames) = unbounded_channel();
    let (say, mut said) = unbounded_channel::<Option<Value>>();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            loop {
                tokio::select! {
                    line = lines.next_line() => match line {
                        Ok(Some(line)) => { let _ = got.send(serde_json::from_str(&line).unwrap_or_default()); }
                        _ => break,
                    },
                    frame = said.recv() => match frame {
                        Some(Some(frame)) => { let _ = write.write_all(format!("{frame}\n").as_bytes()).await; }
                        _ => break,
                    },
                }
            }
        }
    });
    Daemon { path, frames, say }
}

fn client(d: &Daemon) -> AiBridgeClient {
    let launch = Launch { cmd: "false".into(), args: Vec::new() };
    let mut config = ClientConfig::new(d.path.clone(), std::env::temp_dir().join("abt-store"), launch);
    config.ack = Duration::from_millis(400);
    config.attach_ack = Duration::from_millis(400);
    config.spawn_ack = Duration::from_millis(400);
    config.max_ack = Duration::from_millis(900);
    config.stall_tick = Duration::from_millis(20);
    AiBridgeClient::new(config)
}

#[derive(Default)]
struct Exits(Mutex<Vec<Option<i32>>>);

impl SessionHandlers for Exits {
    fn on_data(&self, _chunk: &[u8], _offset: u64) {}
    fn on_exit(&self, code: Option<i32>, _end: Option<u64>) {
        lock(&self.0).push(code);
    }
}

fn opts() -> SpawnOpts {
    SpawnOpts { cli_path: "claude".into(), args: Vec::new(), cwd: "/".into(), env: Default::default(), pool: None }
}

fn attached(end: u64, alive: bool) -> Value {
    json!({ "type": "attached", "id": "t", "endOffset": end, "alive": alive, "exitCode": null })
}

fn with_rid(mut frame: Value, rid: &Value) -> Value {
    frame["rid"] = rid.clone();
    frame
}

fn attach_task(c: &AiBridgeClient) -> tokio::task::JoinHandle<Result<AttachResult, BridgeError>> {
    let c = c.clone();
    tokio::spawn(async move { c.attach("t", 0, None).await })
}

fn spawn_task(c: &AiBridgeClient) -> tokio::task::JoinHandle<Result<SpawnAck, BridgeError>> {
    let c = c.clone();
    tokio::spawn(async move { c.spawn("t", opts()).await })
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(60)).await;
}

/// Bytes of other sessions keep the bridge busy, not mute, past the cap.
async fn chatter(d: &Daemon, times: u32) {
    for _ in 0..times {
        d.say(json!({ "type": "data", "id": "other", "offset": 0, "chunk": "" }));
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn an_old_daemon_is_answered_oldest_first() {
    let mut d = daemon();
    let c = client(&d);
    let first = attach_task(&c);
    d.next().await;
    let second = attach_task(&c);
    d.next().await;
    d.say(json!({ "type": "attached", "id": "other", "endOffset": 0, "alive": true }));
    d.say(json!({ "type": "list", "sessions": [] }));
    d.say(attached(10, true));
    d.say(attached(0, false));
    let (first, second) = (first.await.expect("task").expect("ack"), second.await.expect("task").expect("ack"));
    assert_eq!((first.end_offset, first.alive, first.protocol), (10, true, 1));
    assert!(!second.alive);
}

#[tokio::test]
async fn a_rid_answers_its_request_or_nobody() {
    let mut d = daemon();
    let c = client(&d);
    let spawning = spawn_task(&c);
    let spawn = d.next().await;
    c.write_stdin("t", "hello\n", None).expect("sent");
    let write = d.next().await;
    assert_ne!(write["rid"], spawn["rid"]);
    d.say(with_rid(json!({ "type": "error", "id": "t", "error": "no live session" }), &write["rid"]));
    settle().await;
    assert!(!spawning.is_finished());
    d.say(with_rid(json!({ "type": "spawned", "id": "t", "pid": 4242 }), &spawn["rid"]));
    assert_eq!(spawning.await.expect("task").expect("ack"), SpawnAck { pid: Some(4242), resumed: false });

    let attaching = attach_task(&c);
    let attach = d.next().await;
    d.say(with_rid(json!({ "type": "error", "id": "t", "error": "store open failed" }), &attach["rid"]));
    let error = attaching.await.expect("task").expect_err("an error is no dead session");
    assert_eq!(error.message(), "ai-bridge: store open failed");
}

#[tokio::test]
async fn an_exit_before_the_ack_of_the_spawn_in_flight_is_the_old_childs() {
    let mut d = daemon();
    let c = client(&d);
    let first = spawn_task(&c);
    let a = d.next().await;
    c.kill_session("t");
    d.next().await;
    let exits = Arc::new(Exits::default());
    c.register_handlers("t", exits.clone());
    let second = spawn_task(&c);
    let b = d.next().await;
    d.say(with_rid(json!({ "type": "spawned", "id": "t", "pid": 1 }), &a["rid"]));
    d.say(json!({ "type": "killed", "id": "t" }));
    d.say(json!({ "type": "exit", "id": "t", "exitCode": 143 }));
    settle().await;
    assert!(lock(&exits.0).is_empty());
    d.say(with_rid(json!({ "type": "spawned", "id": "t", "pid": 2 }), &b["rid"]));
    d.say(json!({ "type": "exit", "id": "t", "exitCode": 0 }));
    assert_eq!(second.await.expect("task").expect("ack").pid, Some(2));
    assert_eq!(first.await.expect("task").expect("ack").pid, Some(1));
    settle().await;
    assert_eq!(*lock(&exits.0), [Some(0)]);
}

#[tokio::test]
async fn a_refused_spawn_is_named_and_does_not_leave_the_window_open() {
    let mut d = daemon();
    let c = client(&d);
    let exits = Arc::new(Exits::default());
    c.register_handlers("t", exits.clone());
    let spawning = spawn_task(&c);
    let spawn = d.next().await;
    d.say(with_rid(json!({ "type": "error", "id": "t", "error": "spawn failed: ENOENT" }), &spawn["rid"]));
    let error = spawning.await.expect("task").expect_err("refused");
    assert!(matches!(error, BridgeError::SpawnRefused(_)));
    assert_eq!(error.message(), "ai-bridge spawn: spawn failed: ENOENT");
    d.say(json!({ "type": "exit", "id": "t", "exitCode": 1 }));
    settle().await;
    assert_eq!(*lock(&exits.0), [Some(1)]);
}

/// Gets a `list` answered with a rid, so the client knows the daemon echoes them.
async fn echoing(d: &mut Daemon, c: &AiBridgeClient) {
    let listing = {
        let c = c.clone();
        tokio::spawn(async move { c.list_sessions().await })
    };
    let list = d.next().await;
    d.say(with_rid(json!({ "type": "list", "sessions": [] }), &list["rid"]));
    listing.await.expect("task").expect("list");
}

#[tokio::test]
async fn past_the_cap_attach_whole_and_spawn_take_the_late_ack() {
    let mut d = daemon();
    let c = client(&d);
    echoing(&mut d, &c).await;
    let whole = {
        let c = c.clone();
        tokio::spawn(async move { c.attach_whole("t", 0, None).await })
    };
    let attach = d.next().await;
    chatter(&d, 24).await;
    assert!(!whole.is_finished());
    d.say(with_rid(attached(42, true), &attach["rid"]));
    assert_eq!(whole.await.expect("task").expect("late ack").end_offset, 42);

    let spawning = spawn_task(&c);
    let spawn = d.next().await;
    chatter(&d, 24).await;
    d.say(with_rid(json!({ "type": "spawned", "id": "t", "pid": 4242 }), &spawn["rid"]));
    assert_eq!(spawning.await.expect("task").expect("late ack").pid, Some(4242));
}

#[tokio::test]
async fn past_the_cap_the_socket_going_first_fails_it() {
    let mut d = daemon();
    let c = client(&d);
    echoing(&mut d, &c).await;
    let whole = {
        let c = c.clone();
        tokio::spawn(async move { c.attach_whole("t", 0, None).await })
    };
    d.next().await;
    chatter(&d, 24).await;
    d.hang_up();
    let error = whole.await.expect("task").expect_err("no late ack");
    assert!(matches!(error, BridgeError::AckStalled { retryable: false, .. }), "{error}");
    assert!(error.message().contains("tetto 1s"), "{error}");
}

#[tokio::test]
async fn with_no_rid_echo_there_is_no_late_reply() {
    let mut d = daemon();
    let c = client(&d);
    let whole = attach_task(&c);
    d.next().await;
    chatter(&d, 24).await;
    let error = whole.await.expect("task").expect_err("cap");
    assert!(matches!(error, BridgeError::AckStalled { late: None, retryable: false, .. }), "{error}");
}

#[tokio::test]
async fn a_mute_daemon_is_asked_again_on_a_new_socket_then_fails_retryable() {
    let mut d = daemon();
    let c = client(&d);
    let listing = {
        let c = c.clone();
        tokio::spawn(async move { c.list_sessions().await })
    };
    for _ in 0..3 {
        assert_eq!(d.next().await["type"], "list");
        // The fake serves one socket at a time: it lets the old one go.
        tokio::time::sleep(Duration::from_millis(450)).await;
    }
    let error = listing.await.expect("task").expect_err("mute");
    assert!(error.is_retryable(), "{error}");
    assert!(error.message().starts_with("ai-bridge: ack timeout (list, muto da"), "{error}");
}

// @covers RUNTIME-27
#[tokio::test]
async fn a_wait_the_server_slept_through_says_so_in_the_failure() {
    let mut d = daemon();
    let mut config = client(&d).config().clone();
    config.stall_forgiveness = Duration::from_millis(100);
    let c = AiBridgeClient::new(config);
    let whole = attach_task(&c);
    d.next().await;
    // The test runtime has one thread: this stalls the client's own timers.
    std::thread::sleep(Duration::from_millis(1600));
    let error = whole.await.expect("task").expect_err("cap");
    assert!(error.message().contains("tetto 1s, server stuck "), "{error}");
}

#[tokio::test]
async fn a_dropped_socket_is_reopened_and_the_callbacks_run_once() {
    let mut d = daemon();
    let c = client(&d);
    c.ensure_connected().await.expect("connect");
    let fired = Arc::new(AtomicU64::new(0));
    let count = fired.clone();
    let _unsubscribe = c.on_reconnect(move || {
        count.fetch_add(1, Ordering::SeqCst);
    });
    d.hang_up();
    tokio::time::sleep(Duration::from_millis(800)).await;
    echoing(&mut d, &c).await;
    assert_eq!(fired.load(Ordering::SeqCst), 1);
    c.dispose();
    let error = c.list_sessions().await.expect_err("closed");
    assert_eq!(error.message(), "ai-bridge: client chiuso");
}

#[test]
fn the_watchdog_takes_our_stalls_off_the_silence() {
    assert!(should_recycle_socket(100_000, 0, 0, 45_000));
    assert!(!should_recycle_socket(100_000, 0, 99_000, 45_000));
    assert!(!should_recycle_socket(100_000, 99_000, 0, 45_000));

    let launch = Launch { cmd: String::new(), args: Vec::new() };
    let mut config = ClientConfig::new(String::new(), Default::default(), launch);
    config.watchdog_every = Duration::from_millis(500);
    config.pong_timeout = Duration::from_millis(1500);
    config.stall_forgiveness = Duration::from_millis(100);
    // Every beat comes late: a mute daemon is recycled all the same.
    let mut mute = Watchdog::new(0, &config);
    assert!((1..=8).any(|beat| mute.recycle(beat * 1100, 1, 1)));
    // One that answers after each beat keeps its socket.
    let mut answering = Watchdog::new(0, &config);
    assert!((1..=8).all(|beat| !answering.recycle(beat * 1100, (beat - 1) * 1100 + 10, 1)));
    // A single long stall is not the daemon's silence.
    assert!(!Watchdog::new(0, &config).recycle(300_000, 1, 1));
}

#[test]
fn the_daemon_is_launched_with_our_own_executable() {
    let checkout = ai_bridge_daemon_launch("/repo/server/lib", "/bin/bun", |p| p == "/repo/runtime/bridges/ai-bridge.mjs");
    assert_eq!(checkout, Launch { cmd: "/bin/bun".into(), args: vec!["/repo/runtime/bridges/ai-bridge.mjs".into()] });
    let bundled = ai_bridge_daemon_launch("/$bunfs/root", "/app/topics-server", |_| false);
    assert_eq!(bundled, Launch { cmd: "/app/topics-server".into(), args: vec![AI_BRIDGE_DAEMON_FLAG.into()] });
}

/// A process that stands for a daemon, reaped as soon as it ends.
fn stand_in() -> (u32, std::thread::JoinHandle<()>) {
    let mut child = std::process::Command::new("sleep").arg("30").spawn().expect("sleep");
    let pid = child.id();
    (pid, std::thread::spawn(move || drop(child.wait())))
}

fn quick_retirement() -> RetireTiming {
    RetireTiming { every: Duration::from_millis(20), empty_for: Duration::from_millis(100), end: Duration::from_secs(5) }
}

/// One look at the daemon, answering its `list` with these sessions.
async fn look(d: &mut Daemon, c: &AiBridgeClient, sessions: Value) -> Retirement {
    let looking = {
        let c = c.clone();
        tokio::spawn(async move { c.retire_inherited_daemon(quick_retirement()).await })
    };
    let list = d.next().await;
    assert_eq!(list["type"], "list");
    d.say(with_rid(json!({ "type": "list", "sessions": sessions }), &list["rid"]));
    looking.await.expect("task")
}

/// @covers RUSTSRV-34
#[tokio::test]
async fn an_earlier_daemon_is_kept_while_it_runs_a_session_and_closed_after() {
    let mut d = daemon();
    let c = client(&d);
    c.ensure_connected().await.expect("connect");
    assert_eq!(c.retire_inherited_daemon(quick_retirement()).await, Retirement::Unknown);
    let (pid, ended) = stand_in();
    d.say(json!({ "type": "pong", "pid": pid, "live": 1 }));
    settle().await;

    let alive = json!([{ "id": "t", "alive": true }]);
    assert_eq!(look(&mut d, &c, alive.clone()).await, Retirement::Waiting);
    // Its session ended: not closed at once, and a new one starts the wait over.
    assert_eq!(look(&mut d, &c, json!([{ "id": "t", "alive": false }])).await, Retirement::Waiting);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(look(&mut d, &c, alive).await, Retirement::Waiting);
    assert_eq!(look(&mut d, &c, json!([])).await, Retirement::Waiting);
    assert!(!ended.is_finished());

    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(look(&mut d, &c, json!([])).await, Retirement::Retired);
    ended.join().expect("the earlier daemon was ended");
}

/// @covers RUSTSRV-34
#[tokio::test]
async fn our_own_daemon_is_never_closed() {
    let d = daemon();
    let c = client(&d);
    c.ensure_connected().await.expect("connect");
    let (pid, ended) = stand_in();
    d.say(json!({ "type": "pong", "pid": pid, "live": 0, "program": crate::bridge::DAEMON_PROGRAM }));
    settle().await;
    assert_eq!(c.retire_inherited_daemon(quick_retirement()).await, Retirement::Ours);
    assert!(!ended.is_finished());
    crate::bridge::platform::signal_pid(pid, crate::bridge::platform::SIGKILL);
}

/// @covers RUSTSRV-34
#[tokio::test]
async fn the_daemon_already_there_is_taken_without_a_chat_asking() {
    let d = daemon();
    let c = client(&d);
    let watching = {
        let c = c.clone();
        tokio::spawn(async move { c.retire_inherited_daemons(quick_retirement()).await })
    };
    settle().await;
    d.say(json!({ "type": "pong", "pid": std::process::id(), "live": 0, "program": crate::bridge::DAEMON_PROGRAM }));
    tokio::time::timeout(Duration::from_secs(5), watching).await.expect("connected, and it is ours").expect("task");
}

/// @covers RUSTSRV-34
#[tokio::test]
async fn a_session_born_while_the_last_look_is_on_its_way_keeps_the_daemon() {
    let mut d = daemon();
    let c = client(&d);
    c.ensure_connected().await.expect("connect");
    let (pid, ended) = stand_in();
    d.say(json!({ "type": "pong", "pid": pid, "live": 0 }));
    settle().await;
    assert_eq!(look(&mut d, &c, json!([])).await, Retirement::Waiting);
    tokio::time::sleep(Duration::from_millis(150)).await;

    let looking = {
        let c = c.clone();
        tokio::spawn(async move { c.retire_inherited_daemon(quick_retirement()).await })
    };
    let list = d.next().await;
    assert_eq!(list["type"], "list");
    // The daemon answers the list without the session, then the spawn: both are
    // read before the look goes on.
    let spawning = spawn_task(&c);
    let spawn = d.next().await;
    assert_eq!(spawn["type"], "spawn");
    d.say(with_rid(json!({ "type": "list", "sessions": [] }), &list["rid"]));
    d.say(with_rid(json!({ "type": "spawned", "id": "t", "pid": 4242 }), &spawn["rid"]));
    assert_eq!(looking.await.expect("task"), Retirement::Waiting);
    spawning.await.expect("task").expect("spawned");
    assert!(!ended.is_finished());
    crate::bridge::platform::signal_pid(pid, crate::bridge::platform::SIGKILL);
}
