//! The tracker inside a tokio runtime, with fake ports: the path the server
//! takes and the parity driver does not (timers, writes from async threads).
//! Behaviour itself is proven by `parity-session.test.ts`.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

use super::jsval;
use super::tracker::*;
use crate::api::{Error, IngestResult, Phase, SessionState, SessionTracker};
use crate::ports::session::*;

struct Fake;

impl Attention for Fake {
    fn counting_tasks(&self, _: &str) -> u64 {
        0
    }
    fn observe_tasks_emptied(&self, _: Box<dyn Fn(&str) + Send + Sync>) {}
    fn process_ended_crash(&self, _: &str) -> Result<(), Error> {
        Ok(())
    }
    fn remove_monitor_tasks(&self, _: &str) -> bool {
        false
    }
    fn hook_tasks(&self, _: &str, _: &Value, _: i64) {}
    fn sync_attention(&self, _: &str, _: &SessionState, _: &SessionState, _: Option<&str>, _: bool, _: i64) {}
    fn transcript_turn_started(&self, _: &str, _: &SessionState) {}
    fn transcript_ends(&self) -> Box<dyn TranscriptEnds> {
        Box::new(Fake)
    }
}

impl TranscriptEnds for Fake {
    fn read(&mut self, _: &str, _: &str, _: i64, _: bool) {}
    fn expire(&mut self, _: &str, _: &SessionState, _: i64) {}
    fn emptied(&mut self, _: &str, _: i64) {}
    fn woke(&mut self, _: &str) {}
    fn drained(&mut self, _: &str, _: i64) -> bool {
        false
    }
    fn parked(&mut self, _: &str) {}
}

impl HookOrdering for Fake {
    fn event_time(&self, _: Option<&Value>, arrived_at: i64) -> i64 {
        arrived_at
    }
    fn dedup_key(&self, sid: &str, event: &str, _: Option<&Value>) -> String {
        format!("{sid}|{event}")
    }
    fn order(&self) -> Box<dyn HookOrder> {
        Box::new(Fake)
    }
}

impl HookOrder for Fake {
    fn admit(&mut self, _: &str, _: &str, _: Option<&Value>, _: i64) -> Verdict {
        Verdict::InOrder
    }
    fn opened(&mut self, _: &str, _: i64) -> bool {
        true
    }
}

impl Transcripts for Fake {
    fn read_tail_window(&self, _: &str, _: u64, _: u64) -> Result<TailWindow, Error> {
        Ok(TailWindow::default())
    }
    fn note_big_tail_read(&self, _: &str, _: u64) {}
    fn find_fork_continuation(&self, _: &str, _: u64, _: &dyn Fn(&str) -> bool, _: &dyn Fn(&str, f64) -> bool) -> Result<ForkResult, Error> {
        Ok(ForkResult::default())
    }
    fn parse_transcript_delta(&self, _: &str, _: Option<&str>) -> Delta {
        Delta::default()
    }
    fn claude_project_dir_name(&self, cwd: &str) -> String {
        cwd.replace('/', "-")
    }
}

impl Host for Fake {
    fn attention_subject(&self, key: Option<&str>, sid: &str) -> Option<String> {
        Some(key.unwrap_or(sid).to_string())
    }
}

#[derive(Default)]
struct Recorded(Mutex<Vec<Value>>);

impl Frames for Recorded {
    fn publish(&self, frame: Value) {
        self.0.lock().unwrap().push(frame);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hook_writes_its_row_and_sends_one_coalesced_frame() {
    let path = std::env::temp_dir().join(format!("claude-session-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT NOT NULL, created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'dormant', phase_updated_at TEXT, jsonl_path TEXT,
           jsonl_offset INTEGER NOT NULL DEFAULT 0, pending_approval_json TEXT, last_tool_json TEXT, last_hook_at TEXT,
           rev INTEGER NOT NULL DEFAULT 0, error_json TEXT, import_offset INTEGER);
         INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES ('k', 'sid', '', '');",
    )
    .unwrap();
    let frames = Arc::new(Recorded::default());
    let mut options = Options::new("/nowhere");
    options.coalesce_window_ms = 20;
    let tracker = Tracker::new(
        Deps {
            db: Db::new(Some(path.clone()), ["claude_code_sessions".to_string()]),
            runtime: Handle::current(),
            frames: frames.clone(),
            scheduler: Arc::new(TokioScheduler(Handle::current())),
            now: system_clock(),
            attention: Arc::new(Fake),
            hooks: Arc::new(Fake),
            transcripts: Arc::new(Fake),
            host: Arc::new(Fake),
            import_sink: None,
        },
        options,
    );
    for event in ["UserPromptSubmit", "Stop"] {
        let got = tracker.ingest_hook(&json!({ "hook_event_name": event, "session_id": "sid" }), None);
        assert!(matches!(got, IngestResult::Ok { changed: true, .. }), "{got:?}");
    }
    assert!(tracker.start_import_sweep(None).is_none());
    let reaper = tracker.start_reaper(Some(5));
    tokio::time::sleep(Duration::from_millis(80)).await;
    reaper.abort();
    assert_eq!(tracker.get_session("sid").map(|s| s.phase), Some(Phase::AwaitingUser));
    let sent = frames.0.lock().unwrap().clone();
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["type"], "session:state");
    assert_eq!(sent[0]["state"]["phase"], "awaiting-user");
    assert_eq!(sent[0]["state"]["importOffset"], Value::Null);
    let phase: String = db.query_row("SELECT phase FROM claude_code_sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(phase, "awaiting-user");
    let _ = std::fs::remove_file(&path);
}

#[test]
fn dates_and_lone_surrogates_read_as_in_javascript() {
    assert_eq!(jsval::date_parse("2026-01-02T03:04:05.007+01:00"), Some(1_767_319_445_007));
    assert_eq!(jsval::date_parse("2026-01-02T03:04:05,007Z"), None);
    assert_eq!(jsval::parse(r#"["\ud800","\udc00x","\ud83d\ude00"]"#), Some(json!(["\u{fffd}", "\u{fffd}x", "😀"])));
    assert_eq!(jsval::parse("{\"a\":"), None);
}
