//! What the parity test cannot ask of Bun: the timers, the real processes and
//! the ports that read this server's own stores.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::bridge::{Beat, BridgeCreateAcks};
use super::live_terminals::{ChangeLog, LiveTerminal, LiveTerminals, Outside, RunError, Runner, SystemRunner};
use super::live_work::{cli_child_weight, native_child_weight};
use super::ports::{ContextSize, SessionUsage, TopicsTerminalsPort, UsagePort};
use super::probes::{append_frozen_note, capture_with_deadline};
use super::system_load::LoadTopReporter;

#[tokio::test(flavor = "current_thread")]
async fn a_beat_never_overlaps_and_outlives_a_failed_round() {
    let rounds = Arc::new(AtomicUsize::new(0));
    let counted = rounds.clone();
    let beat = Beat::start("test", Duration::from_millis(5), move || {
        let n = counted.fetch_add(1, Ordering::SeqCst);
        async move {
            if n == 0 {
                return Err("boom".to_string());
            }
            std::future::pending().await
        }
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(rounds.load(Ordering::SeqCst), 2);
    drop(beat);
}

#[tokio::test(flavor = "current_thread")]
async fn a_wait_times_out_and_leaves_the_register() {
    let acks = BridgeCreateAcks::default();
    assert_eq!(acks.wait("a", 10).await, Err("Bridge did not ack create within 10ms".to_string()));
    assert_eq!(acks.size(), 0);
}

#[cfg(unix)]
#[test]
fn a_child_that_ignores_the_deadline_does_not_hold_the_caller() {
    let started = std::time::Instant::now();
    assert!(capture_with_deadline(&["/bin/sh", "-c", "trap '' TERM; exec sleep 5"], 100, &[]).is_none());
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[cfg(unix)]
#[test]
fn the_runner_tells_a_timeout_from_a_failure() {
    let timeout = SystemRunner.run("/bin/sleep", &["5"], 50).err();
    assert_eq!(timeout.and_then(|e| e.killed), Some(true));
    let failed = SystemRunner.run("/bin/sh", &["-c", "echo why >&2; exit 1"], 4000).err();
    assert_eq!(failed.map(|e| (e.stderr, e.code)), Some(("why\n".to_string(), Some(json!(1)))));
    assert!(SystemRunner.run("/nonexistent", &[], 100).is_err_and(|e| e.code == Some(json!("ENOENT"))));
}

#[test]
fn the_frozen_note_is_appended() {
    let path = std::env::temp_dir().join(format!("frozen-note-{}", std::process::id()));
    assert!(append_frozen_note(&path, 1000));
    assert!(std::fs::read_to_string(&path).is_ok_and(|t| t.contains("congelato 1 s")));
    let _ = std::fs::remove_file(path);
}

struct Usage;
impl UsagePort for Usage {
    fn read_native_usage(&self, key: &str) -> Option<SessionUsage> {
        (key == "used").then(|| SessionUsage { billable_tokens: 10, cache_read_tokens: 2, cost_usd: Some(0.125) })
    }
    fn measured_context(&self, _: &str, model: Option<&str>) -> Option<ContextSize> {
        model.map(|_| ContextSize { used: 5, size: 9, estimated: true })
    }
    fn find_claude_transcript(&self, _: &str, id: &str) -> Option<String> {
        (id != "gone").then(|| id.to_string())
    }
    fn read_transcript(&self, _: &str) -> (SessionUsage, Option<ContextSize>) {
        (SessionUsage::default(), None)
    }
    fn estimate_basis(&self, _: &[f64]) -> Option<Value> {
        None
    }
}

#[test]
fn a_child_weighs_only_what_its_provider_reported() {
    assert!(native_child_weight(&Usage, None, Some("m")).is_none());
    assert!(native_child_weight(&Usage, Some("none"), None).is_none());
    assert_eq!(native_child_weight(&Usage, Some("used"), None).map(|w| (w.cost_cents, w.used_tokens)), Some((13, None)));
    assert_eq!(native_child_weight(&Usage, Some("none"), Some("m")).map(|w| (w.used_tokens, w.estimated)), Some((Some(5), true)));
    assert!(cli_child_weight(&Usage, "/w", None).is_none());
    assert!(cli_child_weight(&Usage, "/w", Some("gone")).is_none());
    assert!(cli_child_weight(&Usage, "/w", Some("here")).is_none());
}

#[test]
fn the_load_line_is_written_once_per_interval_above_the_threshold() {
    let mut reporter = LoadTopReporter::new(1);
    let mut ps = || Some("1 0 2.0 server".to_string());
    assert!(reporter.report(24.0, 0, &mut ps, &[]).is_none());
    assert!(reporter.report(30.0, 0, &mut ps, &[]).is_some());
    assert!(reporter.report(30.0, 299_999, &mut ps, &[]).is_none());
    assert!(reporter.report(30.0, 300_000, &mut ps, &[]).is_some());
}

/// A Mac whose `ps` answers `ps` and counts how often Terminal.app is asked.
struct Mac {
    ps: String,
    asked: usize,
}

impl Runner for Mac {
    fn run(&mut self, file: &str, _: &[&str], _: u64) -> Result<String, RunError> {
        match file {
            "ps" => Ok(self.ps.clone()),
            "osascript" => {
                self.asked += 1;
                Ok("/dev/ttys001\tbuild\n".into())
            }
            _ => Ok(String::new()),
        }
    }
}

struct Quiet;

impl ChangeLog for Quiet {
    fn changed(&mut self, _: &str, _: Option<&str>) {}
    fn log(&mut self, _: &str) {}
}

impl TopicsTerminalsPort for Quiet {
    fn topics(&self) -> Option<Vec<LiveTerminal>> {
        Some(Vec::new())
    }
    fn topics_screen(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn topics_send(&self, _: &str, _: &str) -> bool {
        false
    }
}

/// The rows of one poll, the deferred read included, as the server's job runs it.
fn poll(list: &mut LiveTerminals, mac: &mut Mac, now: i64) -> usize {
    let mut log = Quiet;
    let mut out = Outside { runner: mac, topics: &Quiet, log: &mut log, now };
    list.list(true, &mut out);
    if list.refresh_due {
        list.refresh_terminal_app(&mut out);
    }
    list.list(false, &mut out).len()
}

const TERMINAL_OPEN: &str = "500 1 ?? 0 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal\n\
                             600 500 s001 600 login\n";

/// @covers LIVETERM-05
#[test]
fn a_closed_terminal_app_is_never_asked() {
    let mut list = LiveTerminals::new(false, true, None);
    let mut mac = Mac { ps: "1 0 ?? 0 /sbin/launchd\n".into(), asked: 0 };
    for minute in 1..=10 {
        assert_eq!(poll(&mut list, &mut mac, minute * 60_000), 0);
    }
    assert_eq!(mac.asked, 0);
}

#[test]
fn terminal_app_is_asked_again_only_when_its_ttys_change_or_the_titles_are_old() {
    let mut list = LiveTerminals::new(false, true, None);
    let mut mac = Mac { ps: TERMINAL_OPEN.into(), asked: 0 };
    for minute in 1..=10 {
        assert_eq!(poll(&mut list, &mut mac, minute * 60_000), 1);
    }
    assert_eq!(mac.asked, 1);
    mac.ps.push_str("700 500 s002 700 login\n");
    poll(&mut list, &mut mac, 11 * 60_000);
    assert_eq!(mac.asked, 2);
    poll(&mut list, &mut mac, 21 * 60_000);
    assert_eq!(mac.asked, 3);
}
