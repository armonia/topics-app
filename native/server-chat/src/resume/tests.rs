//! The properties that matter most here, with no Bun beside: nothing of an
//! answer is lost by the sweeps, and a cut turn is resent exactly once per pass.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::boot_partial_sweep::KeptPartials;
use super::native_chat_lock::NativeChatLocks;
use super::permission_bridge::{PermissionBridge, WaitFailure, DEFAULT_BUFFER_TTL_MS};
use super::person_key_approval::PersonKeyApprovals;
use super::resume_gate::{ResumeGate, ResumeRefusal};
use super::resume_sweep_clock::ResumeSweepClock;
use super::shared_question_prose::question_to_prose;
use super::stale_stream_sweep::{rescue_by_owner, RescueOwner};
use super::{js_prefix, parse_time};
use crate::ports::{HoldChange, HumanHold, ResumeRole};

fn database() -> Connection {
    let db = Connection::open_in_memory().expect("database");
    db.execute_batch(
        "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, partial INTEGER DEFAULT 0,
         timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER, end_reason TEXT, streamed_at TEXT);
         INSERT INTO messages (id, session_key, role, content, blocks, partial, sort_order) VALUES
         ('a', 's', 'assistant', 'every piece that arrived', '[{\"kind\":\"text\",\"text\":\"every piece\"}]', 1, 0);",
    )
    .expect("schema");
    db
}

#[test]
fn the_boot_sweep_closes_a_partial_row_without_losing_a_character() {
    let db = database();
    KeptPartials::default().run_boot_partial_sweep(&db, true, &Default::default()).expect("sweep");
    let (content, blocks, partial): (String, String, i64) =
        db.query_row("SELECT content, blocks, partial FROM messages WHERE id = 'a'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).expect("row");
    assert_eq!((content.as_str(), partial), ("every piece that arrived", 0));
    assert!(blocks.contains("every piece"));
    let notice: (String, i64) = db.query_row("SELECT parent_id, sort_order FROM messages WHERE id != 'a'", [], |r| Ok((r.get(0)?, r.get(1)?))).expect("notice");
    assert_eq!(notice, ("a".to_string(), 1));
}

struct Hold(Mutex<Vec<bool>>);

impl HumanHold for Hold {
    fn changed(&self, change: HoldChange) {
        self.0.lock().expect("log").push(change.held);
    }
}

#[test]
fn a_click_reaches_a_leg_waiting_on_another_thread_or_the_next_one() {
    let hold = Arc::new(Hold(Default::default()));
    let bridge = PermissionBridge::new(hold.clone());
    assert!(bridge.begin("s", "t", 1000, 0, None));
    let leg = bridge.begin_wait("s", "t", 0);
    let clicker = bridge.clone();
    std::thread::spawn(move || clicker.deliver("s", "t", "allow", 0, DEFAULT_BUFFER_TTL_MS));
    assert_eq!(leg.wait(std::time::Duration::from_secs(5)).expect("decision"), "allow");

    assert!(bridge.begin("s", "u", 1000, 0, None));
    assert!(bridge.deliver("s", "u", "deny", 0, DEFAULT_BUFFER_TTL_MS));
    assert_eq!(bridge.take_buffered("s", "u", DEFAULT_BUFFER_TTL_MS), None, "stale after its TTL");
    assert!(bridge.begin("s", "v", 1000, 0, None));
    let leg = bridge.begin_wait("s", "v", 0);
    assert_eq!(leg.wait(std::time::Duration::from_millis(1)).expect_err("leg").code, WaitFailure::Timeout);
    assert_eq!(*hold.0.lock().expect("log"), [true, false, true, false, true]);
}

#[test]
fn a_checkout_lock_serves_one_at_a_time() {
    let locks = Arc::new(NativeChatLocks::default());
    let inside = Arc::new(Mutex::new((0, 0)));
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let (locks, inside) = (locks.clone(), inside.clone());
            std::thread::spawn(move || {
                locks.with_lock("c", || {
                    let mut count = inside.lock().expect("count");
                    count.0 += 1;
                    count.1 = count.1.max(count.0);
                    drop(count);
                    std::thread::sleep(std::time::Duration::from_millis(2));
                    inside.lock().expect("count").0 -= 1;
                })
            })
        })
        .collect();
    threads.into_iter().for_each(|t| t.join().expect("thread"));
    assert_eq!(inside.lock().expect("count").1, 1);
    locks.claim("c", 5.0);
    assert_eq!(locks.last_claim("c"), 5.0);
    locks.set_live_source(Some(Box::new(|| vec!["c".into()])));
    assert!(locks.is_live("c") && !locks.is_live("d"));
}

struct Role(Option<ResumeRefusal>);

impl ResumeRole for Role {
    fn refusal(&self) -> Option<ResumeRefusal> {
        self.0
    }
    fn quiet_skip(&self, _what: &str) {}
}

#[test]
fn a_wake_waits_for_the_lease_and_runs_once() {
    let gate = ResumeGate::default();
    let ran = Arc::new(Mutex::new(0));
    let count = ran.clone();
    assert!(!gate.when_resume_allowed(&Role(Some(ResumeRefusal::NotPrimary)), "w", move || *count.lock().expect("count") += 1));
    assert!(!gate.when_resume_allowed(&Role(Some(ResumeRefusal::Quiet)), "q", || panic!("never on a quiet copy")));
    gate.primary_acquired(&Role(Some(ResumeRefusal::NotPrimary)));
    gate.primary_acquired(&Role(None));
    gate.primary_acquired(&Role(None));
    assert_eq!(*ran.lock().expect("count"), 1);
    assert!(gate.sweep_refused(Some(ResumeRefusal::Quiet)) && !gate.sweep_refused(None));
}

#[test]
fn the_clock_runs_one_nudge_and_chains_the_periodic_sweep() {
    let (sent, swept) = std::sync::mpsc::channel();
    let period = std::time::Duration::from_millis(40);
    let clock = ResumeSweepClock::new(period, std::time::Duration::from_millis(5), move || { let _ = sent.send(()); });
    clock.nudge();
    clock.nudge();
    let wait = std::time::Duration::from_secs(5);
    swept.recv_timeout(wait).expect("nudged");
    assert!(swept.recv_timeout(std::time::Duration::from_millis(30)).is_err(), "one pending nudge only");
    clock.start();
    swept.recv_timeout(wait).expect("periodic");
    swept.recv_timeout(wait).expect("chained");
    clock.stop();
}

/// The registered sweep is the one a cut row nudges, from anywhere in the server.
#[test]
fn a_nudge_from_anywhere_reaches_the_registered_sweep() {
    use super::resume_sweep_clock::{nudge_resume_soon, register_resume_nudge};
    let (sent, swept) = std::sync::mpsc::channel();
    let period = std::time::Duration::from_secs(3600);
    let clock = ResumeSweepClock::new(period, std::time::Duration::from_millis(5), move || { let _ = sent.send(()); });
    register_resume_nudge(Some(clock.clone()));
    nudge_resume_soon();
    swept.recv_timeout(std::time::Duration::from_secs(5)).expect("nudged");
    register_resume_nudge(None);
    clock.stop();
}

#[test]
fn a_key_approval_is_used_once() {
    let approvals = PersonKeyApprovals::default();
    approvals.approve("f", 0);
    assert!(approvals.consume("f", 600_000) && !approvals.consume("f", 0));
    approvals.approve("f", 0);
    assert!(!approvals.consume("f", 600_001));
    assert!(approvals.may_announce(20_000) && !approvals.may_announce(34_999) && approvals.may_announce(35_000));
}

struct Owner(Option<Result<bool, String>>);

impl RescueOwner for Owner {
    fn name(&self) -> String {
        "p".into()
    }
    fn resync_stream(&self, _session: &str) -> Option<Result<bool, String>> {
        self.0.clone()
    }
}

#[test]
fn a_rescue_that_cannot_act_says_why() {
    let mut said = Vec::new();
    assert!(!rescue_by_owner("s", None, |m| said.push(m)));
    for outcome in [None, Some(Ok(false)), Some(Err("boom".to_string()))] {
        assert!(!rescue_by_owner("s", Some(&Owner(outcome)), |m| said.push(m)));
    }
    assert!(rescue_by_owner("s", Some(&Owner(Some(Ok(true)))), |_| panic!("nothing to say")));
    assert_eq!(said.len(), 4);
    assert!(said[3].ends_with("failed in provider p: boom"));
}

#[test]
fn a_question_fence_reads_as_prose() {
    let parse = |_: &str| Some(("Cost $5?".to_string(), vec!["yes".to_string(), "no".to_string()]));
    let got = question_to_prose("before\n```question\nbody\n```\nafter", parse);
    assert_eq!(got, "before\nCost $5?\n\n- yes\n- no\nafter");
    assert_eq!(question_to_prose("```question", |_| None), "```question");
    assert_eq!(question_to_prose("plain", parse), "plain");
}

#[test]
fn times_and_cuts_read_as_javascript_reads_them() {
    assert_eq!(parse_time("1970-01-01T00:00:00.000Z"), 0.0);
    assert_eq!(parse_time("2026-01-02T03:04:05.007Z"), 1_767_323_045_007.0);
    assert_eq!(parse_time("2026-01-02T04:04:05+01:00"), 1_767_323_045_000.0);
    assert!(parse_time("yesterday").is_nan() && parse_time("").is_nan());
    assert_eq!(js_prefix("ab😀", 3), "ab\u{fffd}");
    let frame: Value = super::boot_partial_sweep::thread_changed_frame(&json!({ "id": "t" }), "s");
    assert_eq!(frame["topic"], json!({ "id": "t", "sessionKey": "s" }));
}
