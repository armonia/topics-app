//! The line on a machine that is easy, busy or full. @covers TURN-CEILING-01

use super::*;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

#[derive(Default)]
struct Rig {
    now: AtomicI64,
    active: Mutex<Vec<String>>,
    load: Mutex<Option<f64>>,
    heat: Mutex<HeatReading>,
    people: Mutex<Vec<String>>,
    cut: Mutex<Vec<String>>,
    said: Mutex<Vec<(String, bool)>>,
    marks: Mutex<HashMap<String, i64>>,
    looks: AtomicUsize,
}

impl TurnCeilingHost for Rig {
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn active_sessions(&self) -> Vec<String> {
        self.looks.fetch_add(1, Ordering::SeqCst);
        self.active.lock().unwrap().clone()
    }
    fn load_per_core(&self) -> Option<f64> {
        *self.load.lock().unwrap()
    }
    fn heat(&self) -> HeatReading {
        self.heat.lock().unwrap().clone()
    }
    fn person_waits(&self, session_key: &str) -> bool {
        self.people.lock().unwrap().iter().any(|p| p == session_key)
    }
    fn resumes_cut(&self, session_key: &str) -> bool {
        self.cut.lock().unwrap().iter().any(|p| p == session_key)
    }
    fn on_queued(&self, session_key: &str, queued: bool) {
        self.said.lock().unwrap().push((session_key.to_string(), queued));
    }
    fn line_marks(&self) -> Vec<(String, i64)> {
        self.marks.lock().unwrap().iter().map(|(k, v)| (k.clone(), *v)).collect()
    }
    fn mark_line(&self, session_key: &str, since: i64) {
        self.marks.lock().unwrap().insert(session_key.to_string(), since);
    }
    fn forget_line(&self, session_key: &str) {
        self.marks.lock().unwrap().remove(session_key);
    }
}

fn rig(max_active: Option<usize>) -> (Arc<TurnCeiling>, Arc<Rig>) {
    let host = Arc::new(Rig::default());
    let mut config = turn_ceiling_defaults(12, None);
    config.max_active = max_active.unwrap_or(config.max_active);
    config.most_active = max_active.unwrap_or(config.most_active);
    config.poll_ms = 3_600_000;
    (Arc::new(TurnCeiling::new(host.clone(), config)), host)
}

async fn settled(task: &tokio::task::JoinHandle<()>) -> bool {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    task.is_finished()
}

#[test]
fn the_ceiling_and_the_group_come_from_the_cores_and_the_env_overrides_the_ceiling() {
    let by_cores = turn_ceiling_defaults(12, None);
    assert_eq!((by_cores.max_active, by_cores.wave_size), (12, 4));
    assert_eq!(by_cores.most_active, 24);
    let asked = turn_ceiling_defaults(12, Some("6"));
    assert_eq!((asked.max_active, asked.most_active), (6, 6));
    assert_eq!(turn_ceiling_defaults(1, Some("nope")).max_active, 2);
}

#[test]
fn a_full_machine_holds_a_turn_unless_nothing_at_all_is_open() {
    let (ceiling, host) = rig(None);
    *host.load.lock().unwrap() = Some(7.5);
    host.heat.lock().unwrap().cpu_pct = Some(99.0);
    assert!(ceiling.try_admit("first"));
    assert!(!ceiling.try_admit("second"));
}

#[test]
fn admissions_go_out_a_group_per_window() {
    let (ceiling, host) = rig(None);
    let went: Vec<bool> = (1..=5).map(|i| ceiling.try_admit(&format!("s{i}"))).collect();
    assert_eq!(went, [true, true, true, true, false]);
    host.now.fetch_add(30_000, Ordering::SeqCst);
    assert!(ceiling.try_admit("s5"));
}

/// @covers TURN-CEILING-05
#[tokio::test]
async fn a_hot_machine_holds_a_turn_until_a_person_releases_it() {
    let (ceiling, host) = rig(None);
    host.active.lock().unwrap().push("person".into());
    *host.heat.lock().unwrap() = HeatReading { busy: true, at_limit: Some("too hot".into()), cpu_pct: None };
    assert_eq!(ceiling.full().as_deref(), Some("too hot"));
    let (woken, other) = (tokio::spawn(ceiling.admit("woken")), tokio::spawn(ceiling.admit("other")));
    ceiling.pump();
    assert!(!settled(&woken).await);
    ceiling.release("woken");
    assert!(settled(&woken).await && !settled(&other).await);
    assert_eq!(ceiling.queued(), ["other"]);
    assert!(ceiling.try_admit("woken"), "a busy chat does not send it back to the line");
}

#[tokio::test]
async fn an_old_waiter_starts_over_the_ceiling() {
    let (ceiling, host) = rig(Some(1));
    host.active.lock().unwrap().push("parent".into());
    let child = tokio::spawn(ceiling.admit("child"));
    ceiling.pump();
    assert!(!settled(&child).await);
    host.now.fetch_add(20 * 60_000, Ordering::SeqCst);
    ceiling.pump();
    assert!(settled(&child).await);
    // It waited: a busy chat does not send it back to the end of the line.
    assert!(ceiling.try_admit("child"));
}

#[tokio::test]
async fn a_waiter_looks_at_the_line_again_by_itself() {
    let host = Arc::new(Rig::default());
    host.active.lock().unwrap().push("busy".into());
    let mut config = turn_ceiling_defaults(1, Some("1"));
    config.poll_ms = 5;
    let ceiling = Arc::new(TurnCeiling::new(host.clone(), config));
    let waiting = ceiling.admit("next");
    host.active.lock().unwrap().clear();
    tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("admitted");
}

/// Seventeen chats in line looked seventeen times every two seconds (27/12): three
/// quarters of the server's CPU went to reading the same rows again.
#[tokio::test]
async fn a_long_line_is_looked_at_once_for_everybody() {
    let host = Arc::new(Rig::default());
    host.active.lock().unwrap().push("busy".into());
    let mut config = turn_ceiling_defaults(1, Some("1"));
    config.poll_ms = 50;
    let ceiling = Arc::new(TurnCeiling::new(host.clone(), config));
    let line: Vec<_> = (0..20).map(|i| tokio::spawn(ceiling.admit(&format!("s{i}")))).collect();
    let (before, from) = (host.looks.load(Ordering::SeqCst), Instant::now());
    tokio::time::sleep(Duration::from_millis(400)).await;
    let looks = host.looks.load(Ordering::SeqCst) - before;
    let most = from.elapsed().as_millis() as usize / 50 + 1;
    assert!(looks > 0 && looks <= most, "{looks} looks for a line of 20, at most {most}");
    line.iter().for_each(|task| task.abort());
}

/// Every reading costs the last row of every open chat.
#[tokio::test]
async fn a_look_that_moves_nobody_reads_the_open_chats_once() {
    let (ceiling, host) = rig(Some(1));
    host.active.lock().unwrap().push("busy".into());
    let waiting = tokio::spawn(ceiling.admit("next"));
    let before = host.looks.load(Ordering::SeqCst);
    ceiling.pump();
    assert_eq!(host.looks.load(Ordering::SeqCst) - before, 1);
    host.active.lock().unwrap().clear();
    host.now.fetch_add(61_000, Ordering::SeqCst);
    ceiling.pump();
    assert!(settled(&waiting).await, "the line still moves");
}

#[test]
fn an_admission_that_never_opens_a_turn_gives_its_place_back() {
    let (ceiling, host) = rig(Some(2));
    host.active.lock().unwrap().push("a".into());
    assert!(ceiling.try_admit("ghost"));
    assert!(ceiling.full().is_some());
    host.now.fetch_add(61_000, Ordering::SeqCst);
    assert!(ceiling.full().is_none());
}

#[tokio::test]
async fn a_parent_whose_child_waited_passes_once_ahead_of_the_line() {
    let (ceiling, host) = rig(Some(1));
    host.active.lock().unwrap().push("other".into());
    drop(ceiling.admit("in-line"));
    ceiling.credit("parent");
    ceiling.use_credit("parent");
    assert!(ceiling.try_admit("parent"));
    host.now.fetch_add(61_000, Ordering::SeqCst);
    ceiling.use_credit("parent");
    assert!(!ceiling.try_admit("parent"));
}

#[tokio::test]
async fn a_chat_in_line_that_a_person_wrote_in_leaves_it_wherever_it_stands() {
    let (ceiling, host) = rig(Some(1));
    host.active.lock().unwrap().push("other".into());
    let (first, written) = (tokio::spawn(ceiling.admit("first")), tokio::spawn(ceiling.admit("written-in")));
    *host.active.lock().unwrap() = vec!["other".into(), "written-in".into()];
    ceiling.pump();
    assert!(settled(&written).await && !settled(&first).await);
    assert_eq!(ceiling.queued(), ["first"]);
    assert_eq!(host.said.lock().unwrap().last(), Some(&("written-in".to_string(), false)));
}

/// The night of 30/12: the load stood between 1.8 and 2.1 per core with a third
/// of the CPU free, and 75 turns of 79 started only because they were overdue.
fn busy_night() -> (Arc<TurnCeiling>, Arc<Rig>) {
    let (ceiling, host) = rig(None);
    host.active.lock().unwrap().push("person".into());
    *host.load.lock().unwrap() = Some(1.9);
    *host.heat.lock().unwrap() = HeatReading { cpu_pct: Some(70.0), busy: true, at_limit: None };
    (ceiling, host)
}

/// Who left the line so far, first one first.
fn went(host: &Rig) -> Vec<String> {
    host.said.lock().unwrap().iter().filter(|(_, queued)| !queued).map(|(session, _)| session.clone()).collect()
}

/// Two seconds at a time, as the poll looks at the line.
fn pass(ceiling: &TurnCeiling, host: &Rig, ms: i64) {
    for _ in 0..ms / 2_000 {
        host.now.fetch_add(2_000, Ordering::SeqCst);
        ceiling.pump();
    }
}

/// @covers TURN-CEILING-07
#[tokio::test]
async fn a_busy_machine_with_free_cpu_moves_the_line_one_at_a_time() {
    let (ceiling, host) = busy_night();
    assert!(ceiling.try_admit("first"));
    for n in 0..8 {
        drop(ceiling.admit(&format!("s{n}")));
    }
    assert_eq!(ceiling.queued().len(), 8);
    for started in 1..=8 {
        pass(&ceiling, &host, 18_000);
        assert_eq!(went(&host).len(), started - 1, "a pause to see what the one before weighs");
        pass(&ceiling, &host, 2_000);
        assert_eq!(went(&host).len(), started);
    }
    assert!(host.now.load(Ordering::SeqCst) <= 3 * 60_000, "everybody within three minutes");
}

/// @covers TURN-CEILING-07
#[tokio::test]
async fn a_full_cpu_or_a_limit_reached_stops_the_line() {
    for full in [
        HeatReading { cpu_pct: Some(100.0), ..HeatReading::default() },
        HeatReading { cpu_pct: Some(40.0), busy: true, at_limit: Some("memory".into()) },
    ] {
        let (ceiling, host) = busy_night();
        let room = std::mem::replace(&mut *host.heat.lock().unwrap(), full);
        drop(ceiling.admit("woken"));
        pass(&ceiling, &host, 19 * 60_000);
        assert_eq!(went(&host), Vec::<String>::new());
        *host.heat.lock().unwrap() = room;
        pass(&ceiling, &host, 2_000);
        assert_eq!(went(&host), ["woken"]);
    }
}

/// @covers TURN-CEILING-07
#[tokio::test]
async fn a_machine_nobody_can_measure_lets_turns_through() {
    let (ceiling, host) = busy_night();
    *host.heat.lock().unwrap() = HeatReading::default();
    assert!(ceiling.try_admit("first"));
    drop(ceiling.admit("second"));
    pass(&ceiling, &host, 20_000);
    assert_eq!(went(&host), ["second"]);
}

/// @covers TURN-CEILING-07
#[test]
fn two_that_wake_together_start_one_at_a_time() {
    let (ceiling, _host) = busy_night();
    let start = Arc::new(std::sync::Barrier::new(2));
    let both = ["a", "b"].map(|session| {
        let (ceiling, start) = (ceiling.clone(), start.clone());
        std::thread::spawn(move || {
            start.wait();
            ceiling.try_admit(session)
        })
    });
    let admitted = both.into_iter().map(|t| t.join().unwrap()).filter(|went| *went).count();
    assert_eq!(admitted, 1);
}

/// @covers TURN-CEILING-07
#[tokio::test]
async fn who_has_a_person_waiting_goes_first_but_never_ahead_of_an_overdue_one() {
    let (ceiling, host) = busy_night();
    *host.people.lock().unwrap() = vec!["asked".into(), "asked-later".into()];
    assert!(ceiling.try_admit("first"));
    for session in ["old", "older-than-nobody", "asked", "asked-later"] {
        drop(ceiling.admit(session));
        host.now.fetch_add(1, Ordering::SeqCst);
    }
    pass(&ceiling, &host, 80_000);
    assert_eq!(went(&host), ["asked", "asked-later", "old", "older-than-nobody"]);

    let (ceiling, host) = busy_night();
    host.heat.lock().unwrap().cpu_pct = Some(100.0);
    host.people.lock().unwrap().push("asked".into());
    drop(ceiling.admit("old"));
    host.now.fetch_add(60_000, Ordering::SeqCst);
    drop(ceiling.admit("asked"));
    pass(&ceiling, &host, 19 * 60_000);
    assert_eq!(went(&host), ["old"]);
}

/// @covers TURN-CEILING-07
#[tokio::test]
async fn the_overdue_ones_start_one_at_a_time_on_a_full_machine() {
    let (ceiling, host) = busy_night();
    host.heat.lock().unwrap().cpu_pct = Some(100.0);
    for n in 0..6 {
        drop(ceiling.admit(&format!("s{n}")));
        host.now.fetch_add(1, Ordering::SeqCst);
    }
    host.now.fetch_add(20 * 60_000, Ordering::SeqCst);
    ceiling.pump();
    assert_eq!(went(&host), ["s0"], "not a group of them at once");
    pass(&ceiling, &host, 18_000);
    assert_eq!(went(&host), ["s0"]);
    pass(&ceiling, &host, 2_000);
    assert_eq!(went(&host), ["s0", "s1"]);
}

/// A mark left behind came back after a restart as a wait long overdue, and went
/// ahead of everybody.
///
/// @covers TURN-CEILING-07
#[tokio::test]
async fn a_chat_that_leaves_the_line_because_it_works_leaves_no_mark() {
    let (ceiling, host) = rig(Some(1));
    host.active.lock().unwrap().push("other".into());
    drop(ceiling.admit("written-in"));
    assert!(host.marks.lock().unwrap().contains_key("written-in"));
    host.active.lock().unwrap().push("written-in".into());
    ceiling.pump();
    assert!(host.marks.lock().unwrap().is_empty());
}

/// A host that takes a lock of its own, as the server's do, and is asked by
/// two threads at once: read under the line's lock it would close the circle.
///
/// @covers TURN-CEILING-07
#[test]
fn nothing_is_read_from_the_host_while_the_line_is_locked() {
    struct Nosy(Mutex<std::sync::Weak<TurnCeiling>>);
    impl Nosy {
        fn asks(&self) {
            let ceiling = self.0.lock().unwrap().upgrade();
            assert!(ceiling.is_none_or(|c| c.state.try_lock().is_ok()), "read under the lock");
        }
    }
    impl TurnCeilingHost for Nosy {
        fn now_ms(&self) -> i64 {
            0
        }
        fn active_sessions(&self) -> Vec<String> {
            self.asks();
            vec!["open".into()]
        }
        fn load_per_core(&self) -> Option<f64> {
            self.asks();
            Some(9.0)
        }
        fn heat(&self) -> HeatReading {
            self.asks();
            HeatReading { cpu_pct: Some(100.0), ..HeatReading::default() }
        }
        fn person_waits(&self, _session_key: &str) -> bool {
            self.asks();
            true
        }
    }
    let host = Arc::new(Nosy(Mutex::default()));
    let ceiling = Arc::new(TurnCeiling::new(host.clone(), turn_ceiling_defaults(12, None)));
    *host.0.lock().unwrap() = Arc::downgrade(&ceiling);
    drop(ceiling.admit("a"));
    ceiling.pump();
    assert!(ceiling.full().is_some() && !ceiling.try_admit("b"));
}

/// The marks outlive the ceiling, as the file outlives the server.
fn restarted(host: &Arc<Rig>) -> Arc<TurnCeiling> {
    let mut config = turn_ceiling_defaults(12, None);
    (config.max_active, config.most_active, config.poll_ms) = (1, 1, 3_600_000);
    Arc::new(TurnCeiling::new(host.clone(), config))
}

#[tokio::test]
async fn a_turn_long_in_line_keeps_its_age_across_a_restart() {
    const MIN: i64 = 60_000;
    let host = Arc::new(Rig::default());
    host.active.lock().unwrap().push("busy".into());
    let first = restarted(&host);
    drop(first.admit("old"));
    host.now.fetch_add(15 * MIN, Ordering::SeqCst);
    first.stop();

    let second = restarted(&host);
    // The newer one comes back first: the older one still goes ahead of it.
    let (new, old) = (tokio::spawn(second.admit("new")), tokio::spawn(second.admit("old")));
    host.now.fetch_add(5 * MIN, Ordering::SeqCst);
    second.pump();
    assert!(settled(&old).await && !settled(&new).await);
    second.started("old");
    assert_eq!(host.marks.lock().unwrap().keys().cloned().collect::<Vec<_>>(), ["new"]);
    // A wait nobody took up is dropped, not inherited.
    host.now.fetch_add(61 * MIN, Ordering::SeqCst);
    drop(restarted(&host));
    assert!(host.marks.lock().unwrap().is_empty());
}

/// @covers TURN-CEILING-09
#[test]
fn a_chat_is_read_once_however_many_turns_ask() {
    let (once, reads) = (OncePerLook::default(), AtomicUsize::new(0));
    let ask = |chat: &str, at: i64| once.read(chat, at, || reads.fetch_add(1, Ordering::SeqCst) == 0);
    assert!((0..20).all(|i| ask("a", i)));
    assert!(!ask("b", 20));
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert!(!ask("a", 1_000), "a later look reads again");
}

/// @covers TURN-CEILING-10
#[tokio::test]
async fn on_a_full_machine_a_cut_chat_resumes_within_two_minutes_and_the_others_stay_in_line() {
    let (ceiling, host) = rig(Some(2));
    host.active.lock().unwrap().extend(["a".to_string(), "b".to_string()]);
    host.cut.lock().unwrap().extend(["cut-1".to_string(), "cut-2".to_string()]);
    let other = tokio::spawn(ceiling.admit("other"));
    let first = tokio::spawn(ceiling.admit("cut-1"));
    let second = tokio::spawn(ceiling.admit("cut-2"));
    host.now.fetch_add(59_000, Ordering::SeqCst);
    ceiling.pump();
    assert!(!settled(&first).await);
    host.now.fetch_add(1_000, Ordering::SeqCst);
    ceiling.pump();
    assert!(settled(&first).await);
    // Many cuts at once still come back one at a time.
    assert!(!settled(&second).await && !settled(&other).await);
    host.now.fetch_add(60_000, Ordering::SeqCst);
    ceiling.pump();
    assert!(settled(&second).await);
    assert!(!settled(&other).await);
}

/// @covers TURN-CEILING-10
#[tokio::test]
async fn memory_and_the_resume_ceiling_hold_a_cut_chat_too() {
    let (ceiling, host) = rig(None);
    host.cut.lock().unwrap().push("cut".to_string());
    *host.active.lock().unwrap() = (0..28).map(|i| format!("open-{i}")).collect();
    let task = tokio::spawn(ceiling.admit("cut"));
    host.now.fetch_add(60_000, Ordering::SeqCst);
    ceiling.pump();
    assert!(!settled(&task).await);
    host.active.lock().unwrap().truncate(27);
    host.heat.lock().unwrap().at_limit = Some("the computer is out of memory".to_string());
    ceiling.pump();
    assert!(!settled(&task).await);
    host.heat.lock().unwrap().at_limit = None;
    ceiling.pump();
    assert!(settled(&task).await);
}
