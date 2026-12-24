//! Cases of the Bun tests that need no other side to be judged.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::global_orchestrator_session as orchestrator;
use super::session_rate::RateTracker;
use super::topics_check::*;
use super::topics_check_daily::parse_verdict;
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
    assert_eq!(voices(&series(108), &settings)[1].detail, "9 h su 12 h"); // allow-italian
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
