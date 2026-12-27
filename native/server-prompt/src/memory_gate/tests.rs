use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;

use super::*;
use crate::ports::*;

struct Slow {
    release: Mutex<mpsc::Receiver<()>>,
    entered: mpsc::SyncSender<()>,
    rounds: AtomicUsize,
}

impl MemoryStartPorts for Slow {
    type Task = &'static str;
    fn get_task(&self, _: &str, _: &str) -> Result<Option<&'static str>, String> {
        Ok(Some(if self.rounds.load(Ordering::SeqCst) == 0 { "todo" } else { "in_progress" }))
    }
    fn status<'a>(&self, task: &'a &'static str) -> &'a str {
        task
    }
    fn is_in_flight(&self, _: &str) -> bool {
        self.rounds.load(Ordering::SeqCst) > 0
    }
    fn is_remote_task(&self, _: &&'static str) -> bool {
        false
    }
    fn is_memory_waiter(&self, _: &&'static str) -> bool {
        true
    }
    fn local_memory_seat_taken(&self) -> bool {
        false
    }
    fn checks_running(&self) -> i64 {
        0
    }
    fn dispatch(&self, _: &str) -> Result<(), String> {
        let _ = self.entered.send(());
        let _ = self.release.lock().map(|r| r.recv());
        self.rounds.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn notify_queue(&self) {}
}

#[test]
fn a_second_request_shares_the_first_and_another_card_waits_its_turn() {
    let (release, receiver) = mpsc::channel();
    let (entered, inside) = mpsc::sync_channel(1);
    let controller = MemoryStartController::new(Slow { release: Mutex::new(receiver), entered, rounds: AtomicUsize::new(0) });
    std::thread::scope(|scope| {
        let first = scope.spawn(|| controller.start_anyway("p", "a"));
        inside.recv().expect("dispatch entered");
        assert!(controller.has_pending("a"));
        assert_eq!(controller.selected_task("p").as_deref(), Some("a"));
        let second = scope.spawn(|| controller.start_anyway("p", "a"));
        let other = controller.start_anyway("p", "b").expect("answer");
        assert_eq!(other.code, Some("memory_slot_busy"));
        std::thread::sleep(std::time::Duration::from_millis(50));
        release.send(()).expect("release");
        let first = first.join().expect("first").expect("result");
        assert!(first.ok);
        assert_eq!(second.join().expect("second").expect("result"), first);
    });
    assert_eq!(controller.ports.rounds.load(Ordering::SeqCst), 1);
    assert!(!controller.has_pending("a"));
}

struct Ledger;

impl CardPeakPorts for Ledger {
    fn total_mem_bytes(&self) -> f64 {
        64e9
    }
    fn note_check_tree(&self, _: &str, _: Option<f64>) {}
    fn check_peak_mb(&self, _: &str) -> Option<f64> {
        Some(2048.0)
    }
    fn check_tree_mb(&self, _: &str) -> Option<f64> {
        Some(512.0)
    }
    fn descendant_pids(&self, pid: i64) -> Vec<i64> {
        vec![pid, pid + 1]
    }
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64> {
        (pid == 7).then_some(100.0)
    }
}

#[test]
fn the_round_in_flight_counts_in_the_observed_peak() {
    let peaks = CardPeaks::new(Ledger);
    peaks.record("a", 1.0, 0);
    assert_eq!(peaks.observed_peak_gb("a"), Some(2.0));
    assert_eq!(peaks.live_tree_gb("a"), Some(0.5));
    assert_eq!(peaks.tree_footprint_kb(7), Some(100.0));
    assert_eq!(peaks.tree_footprint_kb(1), None);
    peaks.record("big", 65.0, 0);
    assert_eq!(peaks.recent_gb(), [1.0]);
}

struct Ps(Mutex<i64>);

impl MemoryOwnersPorts for Ps {
    fn read_ps(&self) -> Option<String> {
        Some(" 2 1 900000 /usr/bin/other".into())
    }
    fn responsible_pid(&self, _: i64) -> Option<i64> {
        None
    }
    fn proc_footprint_kb(&self, _: i64) -> Option<f64> {
        None
    }
    fn our_markers(&self) -> Vec<String> {
        Vec::new()
    }
    fn now_ms(&self) -> i64 {
        self.0.lock().map(|t| *t).unwrap_or(0)
    }
}

#[test]
fn an_old_reading_of_the_owners_is_not_served() {
    let reader = MemoryOwnersReader::new(Ps(Mutex::new(0)), 1, true);
    reader.sample();
    assert_eq!(reader.latest().len(), 1);
    *reader.ports.0.lock().expect("clock") = OWNERS_STALE_MS;
    assert!(reader.latest().is_empty());
    let blind = MemoryOwnersReader::new(Ps(Mutex::new(0)), 1, false);
    blind.sample();
    assert!(blind.latest().is_empty());
}

#[test]
fn a_half_is_rounded_away_from_zero() {
    assert_eq!(util::fixed1(0.25), "0.3");
    assert_eq!(util::fixed1(1.25), "1.3");
    assert_eq!(util::fixed1(2.45), "2.5");
    assert_eq!(util::fixed1(0.0), "0.0");
}
