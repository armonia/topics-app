//! A node that fails: the breakers, the cancel of a run that refuses or never
//! answers, and the cloud's wall.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Ctx;

use super::super::super::engine_ports::EngineState;
use super::super::RemoteNodes;
use super::*;
use crate::App;

struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn world() -> (tokio::runtime::Runtime, Folder, RemoteNodes) {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let path = std::env::temp_dir().join(format!("remote-failure-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&path).unwrap();
    let folder = Folder(std::fs::canonicalize(path).unwrap());
    let server = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let data = folder.0.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let app = {
        let _entered = server.enter();
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, folder.0.clone(), 1)
    };
    let _ = app.services.get::<EngineState>().runtime.set(server.handle().clone());
    (server, folder, RemoteNodes { app })
}

fn sql(app: &Arc<App>, statements: &str) {
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
}

/// The engine's runtime: one thread, as `Handle::spawn` builds it.
fn engine() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
}

fn run_of(url: &str) -> Value {
    json!({ "baseUrl": url, "token": "0123456789abcdef0123", "runId": "run-1" })
}

#[test]
fn two_failures_open_a_breaker_and_a_success_or_a_fresh_beat_closes_it() {
    let (_server, _folder, lane) = world();
    breaker_failure(&lane, "wake", "far");
    assert_eq!(breaker_open_until(&lane, "wake", "far"), None);
    breaker_failure(&lane, "wake", "far");
    let until = breaker_open_until(&lane, "wake", "far").expect("open");
    assert!(until > js::now_ms() as i64 + 14 * 60_000);
    assert_eq!(breaker_open_until(&lane, "hang", "far"), None, "the two breakers are apart");
    breaker_success(&lane, "wake", "far");
    assert_eq!(breaker_open_until(&lane, "wake", "far"), None);

    breaker_failure(&lane, "hang", "far");
    breaker_failure(&lane, "hang", "far");
    assert!(breaker_open_until(&lane, "hang", "far").is_some());
    std::thread::sleep(Duration::from_millis(20));
    let now = js::iso_time(js::now_ms() as i64);
    sql(&lane.app, &format!("INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at) VALUES ('far', 'far', 'far.invalid', 'x64', 'linux', '1', '{now}', '{now}', 'http://far.invalid', 'x', 'x')"));
    assert!(breaker_alive(&lane, "wake", "far"));
    assert_eq!(breaker_open_until(&lane, "hang", "far"), None, "the node beat after the last failure");
}

#[test]
fn a_node_that_refuses_the_cancel_says_its_status() {
    let (_server, _folder, lane) = world();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let node = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let _ = socket.read(&mut [0; 4096]);
        socket.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 2\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{}").unwrap();
    });
    let error = engine().block_on(cancel_run(&lane, &run_of(&url))).expect_err("refused");
    assert_eq!((error.node, error.status, error.reason.as_deref()), (true, Some(404), Some("not_found")), "{error}");
    node.join().unwrap();
}

#[test]
fn a_node_that_accepts_and_never_answers_holds_no_thread_and_is_given_up_on() {
    let (_server, _folder, lane) = world();
    // Bound and never accepted: the kernel completes the handshake, nobody answers.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    engine().block_on(async {
        let asked = Instant::now();
        let mut cancel = cancel_run(&lane, &run_of(&url));
        let mut ticks = 0;
        let mut beat = tokio::time::interval(Duration::from_millis(100));
        let error = loop {
            tokio::select! {
                answer = &mut cancel => break answer.expect_err("no answer"),
                _ = beat.tick() => ticks += 1,
            }
        };
        assert!(asked.elapsed() < CANCEL_BOUND + Duration::from_secs(2), "{:?}", asked.elapsed());
        // The engine's only thread went on with its other work all along.
        assert!(ticks > 50, "{ticks} ticks in {:?}", asked.elapsed());
        assert_eq!(error.reason.as_deref(), Some("unreachable"), "{error}");
    });
}

#[test]
fn the_weekly_wall_of_the_cloud_is_read_and_held() {
    let (_server, _folder, lane) = world();
    assert_eq!(parse_cloud_weekly_limit(&lane, "tests failed"), None);
    let limit = parse_cloud_weekly_limit(&lane, "You've hit your weekly limit · resets soon").expect("the wall");
    let until = limit["untilMs"].as_i64().expect("an integer");
    assert!(until > js::now_ms() as i64);

    set_provider_hold(&lane, &json!({ "untilMs": until, "window": "seven_day", "reason": limit["reason"], "provider": "claude-cloud" })).unwrap();
    let holds = lane.app.services.get::<ProviderHolds>();
    assert_eq!(holds.provider_hold(holds.now(), Some("claude-cloud")).expect("held").window, "seven_day");
    assert!(holds.provider_hold(holds.now(), None).is_none(), "only the cloud waits");

    let label = hour_label(&lane, until);
    assert_eq!((label.len(), label.as_bytes()[2]), (5, b':'), "{label}");
    assert!(is_model_unavailable(&lane, "Reason: no coding agent is available for model \"x\"."));
    assert!(!is_model_unavailable(&lane, "git worktree failed"));
}
