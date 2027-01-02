//! The heat ladder in the running server: its routes, a real command it stops,
//! and what the neighbours see of a hot computer. @covers TURN-CEILING-05

use std::os::unix::process::CommandExt;
use std::sync::atomic::{AtomicI64, Ordering};

use topics_server_dispatcher::ports::HostPorts as _;
use topics_server_metering::machine::governor::FreezableRun;
use topics_server_metering::machine::heat::{HeatCause, HeatKind};
use topics_server_metering::machine::ports::ProcessTree;
use topics_server_native_agent::ports::{CommandRegistry, NativeCommand};
use topics_server_shared::server::freeze_cause::FreezeCause;
use topics_server_shared::server::turn_ceiling_door::TurnDoor;

use super::*;
use crate::wire::switch_on_tests::{ask, built};
use crate::wire::system_around::Probes;

/// A computer whose only work is one build of a chat, always hot.
struct Hot(AtomicI64, i64);

impl HeatHost for Hot {
    fn now_ms(&self) -> i64 {
        self.0.fetch_add(10_000, Ordering::SeqCst)
    }
    fn cores(&self) -> f64 {
        1.0
    }
    fn machine(&self) -> &'static str {
        "Mac"
    }
    fn sample(&self) -> HeatSample {
        HeatSample { cpu_pct: Some(99.0), ..HeatSample::default() }
    }
    fn processes(&self) -> Vec<HeatProcess> {
        let build = |pid| HeatProcess { pid, command: "cargo build".into(), name: "cargo".into(), kind: HeatKind::Compile, cpu_pct: 90.0, session_key: Some("topic:t".into()), root: None };
        vec![build(7)]
    }
    fn efficiency(&self, _pid: i64, _on: bool) {}
    fn pausable(&self) -> Vec<PausableJob> {
        let job = |id: &str| PausableJob { id: id.into(), name: "cargo".into(), project: None, session_key: Some("topic:t".into()), cpu_pct: 90.0, hobby: false, run: Default::default() };
        vec![job(&format!("cmd:{}", self.1))]
    }
    fn pause(&self, _job: &PausableJob) -> Result<(), String> {
        Ok(())
    }
    fn resume(&self, _job: &PausableJob) -> Result<(), String> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_routes_answer_as_in_bun_and_the_controls_are_a_persons() {
    let (_at, app) = built("heat-routes").await;
    let (status, body) = ask(&app, "GET", "/api/machine/heat", Value::Null, false).await;
    let calm = json!({
        "level": 0, "since": null, "cause": null, "resumeAt": null, "paused": [], "stuckSince": null, "machine": machine_noun(),
        "waiting": [], "signal": null, "ownerName": null,
    });
    assert_eq!((status, body), (200, calm));
    for (path, body, refusal) in [
        ("/api/machine/heat/choice", json!({ "choice": "pause" }), "choice must be pause or leave"),
        ("/api/machine/heat/resume", json!({ "sessionKey": "topic:t" }), "sessionKey required"),
    ] {
        let (status, refused) = ask(&app, "POST", path, body, true).await;
        assert_eq!((status, refused["code"].as_str()), (403, Some("person_only")), "{refused}");
        assert_eq!(ask(&app, "POST", path, json!({}), false).await, (400, json!({ "error": refusal })));
    }
    // Nobody was asked anything: there is nothing to answer.
    assert_eq!(ask(&app, "POST", "/api/machine/heat/choice", json!({ "choice": "leave" }), false).await, (200, json!({ "ok": false })));
    assert_eq!(ask(&app, "POST", "/api/machine/heat/resume", json!({ "sessionKey": "topic:t" }), false).await, (200, json!({ "ok": true })));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hot_computer_is_seen_by_every_neighbour() {
    let (_at, app) = built("heat-seen").await;
    let host = crate::wire::dispatcher::DispatcherHost { app: app.clone() };
    assert_eq!((level(&app), open_frame(&app), host.machine_hot()), (0, None, None));

    let heat = Arc::new(MachineHeat::new(Arc::new(Hot(AtomicI64::new(1), 7))));
    app.services.swap(heat.clone());
    for _ in 0..12 {
        heat.tick();
    }
    assert_eq!(heat.paused_ids(), ["cmd:7"]);
    assert_eq!(level(&app), 4);
    let frame = open_frame(&app).unwrap();
    assert_eq!((&frame["type"], &frame["level"], &frame["cause"]["kind"]), (&json!("heat:state"), &json!(4), &json!("compile")));
    assert!(host.machine_hot().unwrap().contains("è molto carico")); // allow-italian: the queue reason of the card

    // A turn nobody typed waits while another is open, until the person says «Resume now».
    let ceiling = app.services.get::<TurnDoor>().ceiling().cloned().unwrap();
    ceiling.release("topic:open");
    assert_eq!(ceiling.full().as_deref(), Some("the CPU is 99% busy"));
    let waits = tokio::spawn(ceiling.admit("topic:woken"));
    let (_, body) = ask(&app, "GET", "/api/machine/heat", Value::Null, false).await;
    assert_eq!((&body["waiting"], &body["signal"]), (&json!(["topic:woken"]), &json!("Mac carico · compilazione · 1 lavoro in pausa riprende da solo"))); // allow-italian: the menu line
    assert!(load_wait(&app, "topic:woken").unwrap().starts_with("waiting its turn because the computer is too hot"));
    assert!(load_wait(&app, "topic:t").unwrap().starts_with("its command is paused because the computer is too hot"));
    assert_eq!(load_wait(&app, "topic:other"), None);
    assert_eq!(ask(&app, "POST", "/api/machine/heat/resume", json!({ "all": true }), false).await, (200, json!({ "ok": true })));
    tokio::time::timeout(Duration::from_secs(5), waits).await.expect("it starts").unwrap();
    assert!(heat.paused_ids().is_empty());
}

#[test]
fn a_held_child_is_told_when_it_goes_on() {
    let paused = topics_server_metering::machine::heat::PausedJob { name: "cargo".into(), project: None, session_key: Some("s".into()) };
    let cause = HeatCause { name: "cargo".into(), kind: None, project: None, session_key: None };
    let hot = HeatSnapshot { level: 4, resume_at: Some(0), paused: vec![paused], cause: Some(cause), ..HeatSnapshot::calm("Mac") };
    assert_eq!(
        load_wait_words(Some(hot), false, "s").unwrap(),
        "its command is paused because the computer is too hot, expected around 1970-01-01T00:00:00.000Z; it resumes by itself, do not stop or restart it"
    );
    assert!(load_wait_words(None, true, "s").unwrap().contains("the computer is full"));
}

/// Ended even when the test fails: a stopped one would hold the output for ever.
struct Spin(std::process::Child);

impl Drop for Spin {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_is_stopped_on_the_books_and_goes_on_when_let_go() {
    let (_at, app) = built("heat-stop").await;
    // Two readings only macOS gives.
    app.services.swap(Arc::new(Freezer::new(&app, Probes { footprint_kb: |_| None, outside_peers: |_| Some(Vec::new()) })));
    let spin = Spin(std::process::Command::new("/bin/sh").args(["-c", "while :; do :; done"]).process_group(0).spawn().unwrap());
    let pid = i64::from(spin.0.id());
    let causes = Arc::new(Mutex::new(Vec::new()));
    let told = causes.clone();
    let forget = app.services.get::<NativeAgent>().commands.register(NativeCommand {
        session_key: "topic:t".into(),
        pid: spin.0.id(),
        command: "spin".into(),
        started_at: now_ms(),
        on_freeze: Box::new(|| ()),
        on_thaw: Box::new(move |_, cause| lock(&told).push(cause)),
    });
    // What the ladder holds stopped is not offered to another brake.
    let holding = Arc::new(MachineHeat::new(Arc::new(Hot(AtomicI64::new(1), pid))));
    let offered = || app.services.get::<Freezer>().agent_commands().iter().any(|run| i64::from(run.pid) == pid);
    assert!(offered());
    app.services.swap(holding.clone());
    for _ in 0..12 {
        holding.tick();
    }
    assert!(!offered());
    holding.restore();
    let host = Arc::new(Host::new(&app));
    let seen = host.clone();
    let fleet = app.services.get::<Fleet>();
    let job = tokio::task::spawn_blocking(move || {
        fleet.usage();
        assert!(seen.processes().iter().any(|p| p.pid == pid && p.session_key.as_deref() == Some("topic:t")));
        let job = seen.pausable().into_iter().find(|j| j.run.pid == pid as i32).expect("not offered");
        seen.pause(&job).unwrap();
        job
    })
    .await
    .unwrap();
    let state = || std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default().rsplit(") ").next().unwrap_or("").chars().next();
    let on_the_books = || std::fs::read_to_string(dirs::state_dir(&app.root).join(".state/swap-freeze.json")).unwrap_or_default().contains(&format!("heat:cmd:{pid}"));
    let stopped = (cfg!(target_os = "macos") || state() == Some('T'), on_the_books());
    tokio::task::spawn_blocking(move || host.resume(&job)).await.unwrap().unwrap();
    let let_go = (cfg!(target_os = "macos") || state() != Some('T'), !on_the_books());
    forget();
    assert_eq!((stopped, let_go), ((true, true), (true, true)));
    assert_eq!(*lock(&causes), [FreezeCause::Heat]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slowed_process_gets_its_speed_back_and_a_stranger_with_its_pid_does_not() {
    let (_at, app) = built("heat-speed").await;
    let host = Host::new(&app);
    let mut moved = Vec::new();
    let start = |text: &'static str| move |_: i64| Some(Some(text.to_string()));
    let slowed = || host.levers.with_ledger(|ledger| ledger.slowed().len()).unwrap();
    host.move_process(10, true, &start("monday"), &mut |pid, on| moved.push((pid, on)));
    assert_eq!(slowed(), 1);
    // Without an answer from `ps` it stays written down.
    host.move_process(10, false, &|_| None, &mut |pid, on| moved.push((pid, on)));
    assert_eq!(slowed(), 1);
    host.move_process(10, false, &start("monday"), &mut |pid, on| moved.push((pid, on)));
    host.move_process(10, true, &start("monday"), &mut |pid, on| moved.push((pid, on)));
    host.move_process(10, false, &start("tuesday"), &mut |pid, on| moved.push((pid, on)));
    assert_eq!((moved, slowed()), (vec![(10, true), (10, false), (10, true)], 0));
}

/// `ps` that fails has an empty answer, and the line goes with it: nobody would try again.
///
/// @covers PROC-CLOCK-02
#[tokio::test(flavor = "multi_thread")]
async fn a_slowed_process_missing_from_the_answer_gets_its_speed_back() {
    let (_at, app) = built("heat-speed-silence").await;
    let host = Host::new(&app);
    let mut moved = Vec::new();
    host.move_process(10, true, &|_| Some(Some("monday".into())), &mut |pid, on| moved.push((pid, on)));
    host.move_process(10, false, &|_| Some(None), &mut |pid, on| moved.push((pid, on)));
    assert_eq!((moved, host.levers.with_ledger(|ledger| ledger.slowed().len()).unwrap()), (vec![(10, true), (10, false)], 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_switch_and_the_past_durations_are_read_back() {
    let (_at, app) = built("heat-switch").await;
    let host = Host::new(&app);
    for ms in 1..=7 {
        host.record_duration("|cargo", ms);
    }
    assert_eq!((host.durations("|cargo"), host.durations("|other")), (vec![3, 4, 5, 6, 7], Vec::new()));
    assert!(host.enabled(), "unset is on");
    let (status, body) = ask(&app, "PUT", "/api/app-settings", json!({ "heatControlEnabled": false }), false).await;
    assert_eq!(status, 200, "{body}");
    assert!(!host.enabled());
}

/// A child left in its command's group by a subshell, with real processes: it
/// weighs on the command, and the ledger holds it, so it goes on even when the
/// root died while the tree was stopped.
#[tokio::test(flavor = "multi_thread")]
async fn a_child_left_in_the_group_weighs_on_its_command_and_is_on_the_books() {
    use topics_server_metering::machine::fleet::{FleetTable, PsRow};
    use topics_server_metering::machine::heat::weighing_commands;

    let (_at, app) = built("heat-group").await;
    let mut shell = Spin(std::process::Command::new("/bin/sh").args(["-c", "(sh -c 'while :; do :; done' &); sleep 30"]).process_group(0).spawn().unwrap());
    let group = i64::from(shell.0.id());
    let table = || {
        let out = std::process::Command::new("ps").args(["-axo", "pid=,ppid=,pgid=,command="]).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        let rows = text.lines().filter_map(|line| {
            let mut fields = line.split_whitespace();
            let mut number = || fields.next()?.parse::<i64>().ok();
            let (pid, ppid, pgid) = (number()?, number()?, number()?);
            Some((pid, ppid, pgid, fields.collect::<Vec<_>>().join(" ")))
        });
        rows.collect::<Vec<_>>()
    };
    // Reparented: its parent is no longer a process of the group.
    let mut orphan = None;
    for _ in 0..100 {
        std::thread::sleep(Duration::from_millis(20));
        let now = table();
        let of_group = |pid: i64| now.iter().any(|r| r.0 == pid && r.2 == group);
        orphan = now.iter().find(|r| r.0 != group && r.2 == group && r.3.contains("while") && !of_group(r.1)).map(|r| r.0);
        if orphan.is_some() {
            break;
        }
    }
    let orphan = orphan.expect("no child reparented");
    // The real rows, groups included; only the CPU is stated.
    let rows: Vec<PsRow> = table().into_iter().map(|(pid, ppid, _, command)| PsRow { pid, ppid, command, rss_kb: 0.0, cpu: 0.0, cpu_seconds: 0.0, footprint_kb: None }).collect();
    let seen = FleetTable { at: 0.0, rows, instant_cpu: [(orphan, 100.0)].into(), probed: None, gone: Default::default() };
    let command = FreezableRun { id: format!("cmd:{group}"), pid: group as i32, ..Default::default() };
    assert_eq!(weighing_commands(vec![command], &heat_rows(&seen), "", &[]).len(), 1);

    let levers = Arc::new(Governed::new(&app));
    let state = || std::fs::read_to_string(format!("/proc/{orphan}/stat")).unwrap_or_default().rsplit(") ").next().unwrap_or("").chars().next();
    let tree = format!("heat:cmd:{group}");
    let books = levers.clone();
    let (name, pid) = (tree.clone(), group as i32);
    tokio::task::spawn_blocking(move || books.record_tree(name, pid)).await.unwrap().unwrap();
    let books = std::fs::read_to_string(dirs::state_dir(&app.root).join(".state/swap-freeze.json")).unwrap_or_default();
    assert!(books.split(|c: char| !c.is_ascii_digit()).any(|n| n == orphan.to_string()), "not written down: {books}");
    signal_process_tree(pid, Signal::Stop, &NoDescendants);
    // A signal to a running process takes a moment to show.
    let until = |stopped: bool| {
        for _ in 0..100 {
            if (state() == Some('T')) == stopped {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        state()
    };
    let stopped = until(true);
    // The root dies while the tree is stopped.
    let _ = shell.0.kill();
    let _ = shell.0.wait();
    levers.thaw_recorded(&tree).unwrap();
    let let_go = until(false);
    signal_process_tree(pid, Signal::Stop, &NoDescendants);
    // SAFETY: the group this test made.
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    if cfg!(target_os = "linux") {
        assert_eq!(stopped, Some('T'));
        assert_ne!(let_go, Some('T'), "still stopped");
    }
}

struct NoDescendants;

impl ProcessTree for NoDescendants {
    fn descendants(&self, _pid: i32) -> Vec<i32> {
        Vec::new()
    }
}
