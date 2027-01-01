//! Cases of the Bun tests that need no other side to be judged.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::global_orchestrator_session as orchestrator;
use super::session_rate::RateTracker;
use super::topics_check::*;
use super::topics_check_daily::parse_verdict;
use super::topics_check_green_review::green_not_queued_cards;
use super::topics_hooks::{merge_hooks, topics_hooks_settings};
use super::topics_secret_path::is_topics_secret_path;
use crate::ports::OrchestratorHost;

const NOW: i64 = 1_795_348_800_000;

fn sample(at: i64, slots: i64) -> Sample {
    let machine = MachineSample { id: "n1".into(), name: Some("n1".into()), online: true, slots: Some(slots), cards: 0, heartbeat_at: 0 };
    Sample { at, todo: 3, machines: vec![machine], ..Default::default() }
}

#[test]
fn the_seats_voice_turns_red_at_one_hour() {
    let series = |lost: i64| (0..144).map(|i| sample(NOW - (143 - i) * SAMPLE_INTERVAL_MS, if i < 144 - lost { 4 } else { 0 })).collect::<Vec<_>>();
    let settings = parse_settings(None);
    assert!(!voices(&series(11), &settings)[1].red);
    assert!(voices(&series(12), &settings)[1].red);
    assert_eq!(voices(&series(108), &settings)[1].detail, "9 ore su 12"); // allow-italian
}

#[test]
fn unreadable_settings_fall_back() {
    let settings = parse_settings(Some("{nope"));
    assert_eq!(settings.investigation.per_day, 3);
    assert!(settings.checks.is_empty() && settings.dead_man_url.is_empty());
}

#[test]
fn a_reset_counter_states_no_rate() {
    let mut tracker = RateTracker::default();
    tracker.observe("a", 100.0, 0);
    tracker.observe("a", 400.0, 10_000);
    assert_eq!(tracker.rate("a", 10_000), Some(30.0));
    tracker.observe("a", 1.0, 12_000);
    assert_eq!(tracker.rate("a", 12_000), None);
}

#[test]
fn small_rules() {
    assert!(is_topics_secret_path("x/.Topics-Secrets/key"));
    assert_eq!(parse_verdict("\nred: broken"), Some(("red", "broken".to_string())));
    assert_eq!(parse_verdict("reddish"), None);
    let ours = topics_hooks_settings("/s.sh");
    let merged = merge_hooks(ours.get("hooks"), ours.get("hooks"));
    assert_eq!(merged["Stop"].as_array().map(Vec::len), Some(2));
}

struct NoTopics;

impl OrchestratorHost for NoTopics {
    fn topic_by_id(&self, _db: &Connection, _id: &str) -> Option<Value> {
        None
    }
    fn save_topic(&self, _db: &Connection, _topic: &Value) -> Result<(), String> {
        Err("disk full".into())
    }
    fn create_topic(&self) -> Result<Value, String> {
        Ok(json!({ "id": "g", "sessionKey": "topic:g", "provider": "codex" }))
    }
    fn now_iso(&self) -> String {
        String::new()
    }
}

#[test]
fn a_failed_ensure_registers_nothing_and_leaves_no_transaction() {
    let Ok(db) = Connection::open_in_memory() else { panic!("no database") };
    assert!(db.execute_batch("CREATE TABLE global_orchestrator_sessions (scope TEXT PRIMARY KEY, topic_id TEXT, created_at TEXT, updated_at TEXT)").is_ok());
    assert!(orchestrator::ensure_global_orchestrator_session(&db, &NoTopics).is_err());
    assert!(db.is_autocommit());
    assert!(orchestrator::list_global_orchestrator_topic_ids(&db).is_empty());
}

struct ReviewHost;

impl crate::ports::ProofRunner for ReviewHost {
    fn run_bounded(&self, _argv: &[String], _timeout_ms: i64) -> crate::ports::ProofRun {
        crate::ports::ProofRun { code: 0, timed_out: false, missing: false }
    }
}

impl crate::ports::CheckHost for ReviewHost {
    fn board(&self) -> crate::ports::BoardConstants {
        crate::ports::BoardConstants { node_unreachable_error: String::new(), waiting_memory_reason: String::new(), plan_spent_note: String::new(), empty_run_pin_ms: 0 }
    }
    fn status_event_enters(&self, _: &str, _: &str) -> bool {
        false
    }
    fn owner_names(&self) -> Vec<String> {
        Vec::new()
    }
    fn wait_on_person(&self, row: &Value, _: &[String]) -> Option<String> {
        row["human_ask"].as_str().map(|_| "ask".to_string())
    }
    fn agent_is_working(&self, state: Option<&str>) -> bool {
        state == Some("working")
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        text == "ok?"
    }
    fn agent_asks_in_thread(&self, comments: &[Value]) -> bool {
        comments.iter().any(|c| c["content"] == "which one?")
    }
    fn queue_reasons(&self, _: &Connection, _: &[Value], _: &str) -> Result<crate::ports::BoardBatch, String> {
        Ok(Default::default())
    }
    fn local_hostname(&self) -> String {
        String::new()
    }
    fn paused_board_notes(&self, _: &Connection, _: i64) -> Vec<String> {
        Vec::new()
    }
    fn ping(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

#[test]
fn a_green_review_card_nobody_lands_is_stuck_after_the_threshold() {
    let db = Connection::open_in_memory().unwrap();
    let old = topics_server_core::js::iso_time(NOW - 3 * 3_600_000);
    let fresh = topics_server_core::js::iso_time(NOW - 3_600_000);
    db.execute_batch(
        "CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER DEFAULT 0, checks_state TEXT, delivery_commit TEXT, checks_commit TEXT,
           land_intent TEXT, landing_state TEXT, review_at TEXT, checks_at TEXT, dispatch_state TEXT, stage TEXT, description TEXT, human_ask TEXT, human_ask_class TEXT);
         CREATE TABLE task_comments (task_id TEXT, author TEXT, content TEXT, kind TEXT, created_at TEXT);
         INSERT INTO task_comments VALUES ('asked', 'agent', 'which one?', 'comment', 'x');",
    )
    .unwrap();
    for (id, commit, checked, ask, at) in [
        ("green", "abc", "abc", None, &old),
        ("approval", "abc", "abc", Some("ok?"), &old),
        ("question", "abc", "abc", Some("which colour?"), &old),
        ("asked", "abc", "abc", None, &old),
        ("stale", "abc", "def", None, &old),
        ("young", "abc", "abc", None, &fresh),
    ] {
        db.execute(
            "INSERT INTO tasks (id, status, checks_state, delivery_commit, checks_commit, review_at, human_ask) VALUES (?, 'review', 'pass', ?, ?, ?, ?)",
            topics_server_core::rusqlite::params![id, commit, checked, at, ask],
        )
        .unwrap();
    }
    let found = green_not_queued_cards(&db, NOW, 2.0, &[], &ReviewHost).unwrap();
    assert_eq!(found.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["green", "approval"]);
    let sample = Sample { at: NOW, stuck: found, ..Default::default() };
    let said = voices(&[sample], &parse_settings(None));
    assert_eq!(said[0].detail, "2 card ferme (2 verdi da unire): 6 ore perse"); // allow-italian
}
