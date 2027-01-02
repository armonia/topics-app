//! The cases of `server/services/machine-heat.test.ts`, on the same machine.
//! @covers TURN-CEILING-05, TURN-CEILING-06

use std::collections::HashMap;
use std::sync::atomic::Ordering;

use super::*;
use crate::machine::governor::{register_freezable_run, BudgetGovernor, FreezableRun, Signal};
use crate::machine::ports::GovernorHost;

const HOT: HeatSample = HeatSample { cpu_pct: Some(97.0), gpu_pct: None, thermal: None, load_per_core: Some(1.2), memory_pressure: false };
const COOL: HeatSample =
    HeatSample { cpu_pct: Some(50.0), gpu_pct: Some(20.0), thermal: Some(0.0), load_per_core: Some(0.6), memory_pressure: false };

fn row(pid: i64, ppid: i64, command: &str, cpu_pct: f64) -> HeatRow {
    HeatRow { pid, ppid, pgid: 0, command: command.into(), cpu_pct }
}

/// A chat's build, a card's test run, a sub-agent's type check, a detached hobby job.
///
/// No path under `/home`: every name asks the disk, and on macOS that folder is an
/// automount point, where one answer costs enough to time a whole test out.
fn rows() -> Vec<HeatRow> {
    vec![
        row(100, 1, "bun server.ts", 5.0),
        row(200, 100, "claude --resume chat", 3.0),
        row(201, 200, "swift build -c release", 160.0),
        row(300, 100, "claude --resume card", 3.0),
        row(301, 300, "bun test ./server", 90.0),
        row(302, 301, "esbuild --service", 40.0),
        row(400, 100, "claude --resume sub", 2.0),
        row(401, 400, "node /w/app/node_modules/.bin/tsc --noEmit", 100.0),
        row(500, 1, "bun /w/pawmart/night-queue.ts", 40.0),
        // The person's own work, born of no chat and no card: never touched.
        row(900, 1, "cargo build", 60.0),
    ]
}

fn job(id: &str, session: Option<&str>, hobby: bool, cpu_pct: f64) -> PausableJob {
    PausableJob { id: id.into(), name: id.into(), project: None, session_key: session.map(Into::into), cpu_pct, hobby, run: Default::default() }
}

struct Machine {
    now: i64,
    sample: HeatSample,
    rows: Vec<HeatRow>,
    owners: HeatOwners,
    jobs: Vec<PausableJob>,
    events: Vec<String>,
    history: HashMap<String, Vec<i64>>,
    enabled: bool,
    said: usize,
    /// Work of a build that heats the computer by itself: done and to do.
    lone: Option<(i64, i64)>,
}

struct Rig(Mutex<Machine>);

impl HeatHost for Rig {
    fn now_ms(&self) -> i64 {
        lock(&self.0).now
    }
    fn cores(&self) -> f64 {
        12.0
    }
    fn machine(&self) -> &'static str {
        "Mac"
    }
    fn sample(&self) -> HeatSample {
        lock(&self.0).sample
    }
    fn processes(&self) -> Vec<HeatProcess> {
        let m = lock(&self.0);
        agent_processes(&m.rows, &m.owners)
    }
    fn efficiency(&self, pid: i64, on: bool) {
        lock(&self.0).events.push(format!("efficiency {pid} {}", if on { "on" } else { "off" }));
    }
    fn forget(&self, pid: i64) {
        lock(&self.0).events.push(format!("forget {pid}"));
    }
    fn enabled(&self) -> bool {
        lock(&self.0).enabled
    }
    fn heaviest(&self) -> Option<Heaviest> {
        let m = lock(&self.0);
        weighs_most(&m.rows, &agent_processes(&m.rows, &m.owners), m.owners.server_pid, GoneCpu::default())
    }
    fn pausable(&self) -> Vec<PausableJob> {
        lock(&self.0).jobs.clone()
    }
    fn pause(&self, job: &PausableJob) -> Result<(), String> {
        lock(&self.0).events.push(format!("pause {}", job.id));
        Ok(())
    }
    fn resume(&self, job: &PausableJob) -> Result<(), String> {
        lock(&self.0).events.push(format!("resume {}", job.id));
        Ok(())
    }
    fn durations(&self, key: &str) -> Vec<i64> {
        lock(&self.0).history.get(key).cloned().unwrap_or_default()
    }
    fn record_duration(&self, key: &str, ms: i64) {
        lock(&self.0).history.entry(key.into()).or_default().push(ms);
    }
    fn changed(&self, _snapshot: &HeatSnapshot) {
        lock(&self.0).said += 1;
    }
}

struct Bench {
    rig: Arc<Rig>,
    heat: MachineHeat,
}

fn bench() -> Bench {
    let own = |key: &str, pid: i64| (key.to_string(), vec![pid]);
    let machine = Machine {
        now: 0,
        sample: HOT,
        rows: rows(),
        owners: HeatOwners {
            server_pid: 100,
            // 500 was left detached by a chat: the lineage still names it.
            sessions: vec![own("topic:chat", 200), own("topic:card", 300), own("topic:sub", 400), own("topic:night", 500)],
            roots: vec!["/w/pawmart".into()],
            personal: HashSet::new(),
            personal_jobs: HashSet::new(),
        },
        jobs: vec![job("chat-build", Some("topic:chat"), false, 130.0), job("night-queue", None, true, 40.0)],
        events: Vec::new(),
        history: HashMap::new(),
        enabled: true,
        said: 0,
        lone: None,
    };
    let rig = Arc::new(Rig(Mutex::new(machine)));
    Bench { heat: MachineHeat::new(rig.clone()), rig }
}

impl Bench {
    fn set(&self, change: impl FnOnce(&mut Machine)) {
        change(&mut lock(&self.rig.0));
    }
    /// Ten-second beats, as the governor's.
    fn run(&self, ms: i64) {
        for _ in 0..ms / 10_000 {
            self.set(|m| m.now += 10_000);
            self.heat.tick();
        }
    }
    fn events(&self) -> Vec<String> {
        lock(&self.rig.0).events.clone()
    }
    fn count(&self, event: &str) -> usize {
        self.events().iter().filter(|e| e.starts_with(event)).count()
    }
    fn paused(&self) -> Vec<String> {
        self.heat.snapshot().paused.into_iter().map(|p| p.name).collect()
    }
}

const MIN: i64 = 60_000;

#[test]
fn a_busy_gpu_counts() {
    assert_eq!(judge_heat(&HeatSample { cpu_pct: Some(81.0), gpu_pct: Some(50.0), ..COOL }), Verdict::Hot);
    assert_eq!(judge_heat(&HeatSample { cpu_pct: Some(81.0), ..COOL }), Verdict::Between);
    assert_eq!(judge_heat(&HeatSample { cpu_pct: Some(52.0), gpu_pct: Some(43.0), ..COOL }), Verdict::Cool);
}

#[test]
fn a_peak_of_a_few_seconds_does_nothing() {
    let b = bench();
    b.run(50_000);
    b.set(|m| m.sample = COOL);
    b.run(30_000);
    assert_eq!((b.heat.level(), b.events().len()), (0, 0));
}

#[test]
fn remedies_go_in_order_and_everything_comes_back_by_itself() {
    let b = bench();
    b.run(70_000);
    // Compiles only: not the test run or what it spawned, not the person's own cargo.
    assert_eq!(b.heat.level(), 1);
    assert_eq!(b.events(), ["efficiency 201 on", "efficiency 401 on"]);
    b.run(20_000);
    assert_eq!((b.heat.level(), b.count("pause")), (3, 0));
    b.run(10_000);
    assert_eq!(b.heat.level(), 4);
    assert_eq!(b.events().last().unwrap(), "pause night-queue"); // hobby first, although lighter
    b.run(10_000);
    assert_eq!(b.paused(), ["night-queue", "chat-build"]);
    assert_eq!(b.heat.paused_ids(), ["night-queue", "chat-build"]);
    assert_eq!(
        b.heat.snapshot().to_json()["cause"],
        json!({ "name": "swift-build", "kind": "compile", "project": null, "sessionKey": "topic:chat" })
    );
    b.set(|m| m.sample = COOL);
    b.run(10 * MIN);
    assert_eq!(b.heat.level(), 0);
    assert_eq!((b.count("resume night-queue"), b.count("resume chat-build")), (1, 1));
    assert_eq!(b.events()[b.events().len() - 2..], ["efficiency 201 off", "efficiency 401 off"]);
}

#[test]
fn resume_now_frees_the_jobs_of_one_session_and_they_are_not_taken_again() {
    let b = bench();
    b.run(2 * MIN);
    b.heat.resume_session("topic:chat");
    assert_eq!(b.paused(), ["night-queue"]);
    b.run(30_000);
    assert_eq!(b.count("pause chat-build"), 1);
    assert_eq!(b.paused(), ["night-queue"]);
}

#[test]
fn an_end_time_comes_only_from_past_runs_of_the_same_job() {
    let b = bench();
    b.run(2 * MIN);
    assert_eq!(b.heat.snapshot().resume_at, None);
    b.set(|m| m.rows.retain(|r| r.pid != 201 && r.pid != 401));
    b.run(10_000);
    b.set(|m| m.rows.push(row(202, 200, "swift build -c release", 160.0)));
    b.run(10_000);
    let (now, usual) = { let m = lock(&b.rig.0); (m.now, m.history["|swift-build"][0]) };
    assert_eq!(b.heat.snapshot().resume_at, Some(now + usual));
}

#[test]
fn ten_minutes_of_remedies_that_are_not_enough_are_said_once() {
    let b = bench();
    b.run(10 * MIN);
    assert_eq!(b.heat.snapshot().stuck_since, None);
    b.run(3 * MIN);
    let since = b.heat.snapshot().stuck_since;
    assert!(since.is_some());
    let said = lock(&b.rig.0).said;
    b.run(MIN);
    assert_eq!((b.heat.snapshot().stuck_since, lock(&b.rig.0).said), (since, said));
}

#[test]
fn the_owners_pause_lasts_until_it_is_calm_and_is_not_asked_again() {
    let b = bench();
    b.run(13 * MIN);
    assert!(b.heat.choose(Choice::Pause));
    assert_eq!(b.heat.snapshot().stuck_since, None);
    b.run(MIN);
    assert_eq!(b.heat.snapshot().stuck_since, None);
    assert!(b.heat.paused_ids().contains(&"chat-build".into()));
    b.set(|m| m.sample = COOL);
    b.run(10 * MIN);
    assert!(b.heat.paused_ids().is_empty());
}

#[test]
fn the_owners_leave_does_not_take_that_work_again_this_episode() {
    let b = bench();
    b.run(2 * MIN);
    assert!(!b.heat.choose(Choice::Leave), "nobody was asked yet");
    b.run(11 * MIN);
    assert!(b.heat.choose(Choice::Leave));
    let before = b.count("pause chat-build");
    b.run(20 * MIN);
    assert_eq!(b.count("pause chat-build"), before);
}

#[test]
fn one_reading_out_of_line_changes_nothing() {
    let b = bench();
    let cpu = |pct: f64, of: HeatSample| b.set(move |m| m.sample = HeatSample { cpu_pct: Some(pct), ..of });
    for _ in 0..10 {
        cpu(99.0, HOT);
        b.run(50_000);
        cpu(84.0, HOT);
        b.run(10_000);
    }
    assert_eq!(b.heat.level(), 4);
    for _ in 0..10 {
        cpu(30.0, COOL);
        b.run(100_000);
        cpu(72.0, COOL);
        b.run(10_000);
    }
    assert_eq!((b.heat.level(), b.heat.paused_ids().len()), (0, 0));
}

#[test]
fn a_load_that_is_not_topics_own_makes_nothing_wait() {
    let b = bench();
    let only = |pid: i64| rows().into_iter().map(|r| HeatRow { cpu_pct: if r.pid == pid { 100.0 } else { 0.0 }, ..r }).collect();
    // The agents hold one core of twelve; the rest of the 97% is the person's.
    b.set(|m| m.rows = only(201));
    b.run(5 * MIN);
    assert_eq!((b.heat.level(), b.count("pause")), (1, 0));
    b.set(|m| m.rows = rows());
    b.run(2 * MIN);
    assert_eq!(b.heat.level(), 4);
    // What is held stopped reads zero and still counts as ours.
    b.set(|m| m.rows = only(401));
    b.run(2 * MIN);
    assert_eq!(b.heat.level(), 4);
    // The two held jobs still weigh 14%, above the lower share, until their pause runs out.
    b.set(|m| m.rows.clear());
    b.run(20 * MIN);
    assert_eq!((b.heat.level(), b.heat.paused_ids().len()), (1, 0));
}

#[test]
fn the_switch_off_and_a_shutdown_undo_every_remedy() {
    for by_switch in [true, false] {
        let b = bench();
        b.run(2 * MIN);
        assert_eq!(b.heat.level(), 4);
        b.set(|m| {
            m.enabled = !by_switch;
            m.events.clear();
        });
        if by_switch {
            b.run(10_000);
        } else {
            b.heat.restore();
        }
        assert_eq!((b.heat.level(), b.heat.snapshot()), (0, HeatSnapshot::calm("Mac")));
        assert!(b.heat.paused_ids().is_empty());
        assert_eq!(b.events(), ["resume night-queue", "resume chat-build", "efficiency 201 off", "efficiency 401 off"]);
    }
}

#[test]
fn a_slowed_compile_that_ends_leaves_the_books() {
    let b = bench();
    b.run(2 * MIN);
    b.set(|m| m.rows.retain(|r| r.pid != 201));
    b.run(10_000);
    assert_eq!(b.count("forget 201"), 1);
}

#[test]
fn a_build_that_heats_the_computer_by_itself_is_paused_at_most_once() {
    let work = 10 * MIN;
    let b = bench();
    b.set(|m| {
        m.lone = Some((0, work));
        m.jobs = vec![job("cmd:201", Some("topic:chat"), false, 88.0 * 12.0)];
    });
    let mut ended = None;
    while ended.is_none() && b.rig.now_ms() < 60 * MIN {
        let stopped = b.count("pause") > b.count("resume");
        b.set(|m| {
            m.now += 10_000;
            let (done, work) = m.lone.as_mut().unwrap();
            if !stopped {
                *done += 10_000;
            }
            let runs = *done < *work;
            m.sample = HeatSample { cpu_pct: Some(if runs && !stopped { 98.0 } else { 10.0 }), ..COOL };
            m.rows = if runs { vec![row(200, 100, "claude", 0.0), row(201, 200, "cargo build", if stopped { 0.0 } else { 88.0 * 12.0 })] } else { Vec::new() };
        });
        b.heat.tick();
        let over = lock(&b.rig.0).lone.is_some_and(|(done, work)| done >= work);
        ended = over.then(|| b.rig.now_ms());
    }
    assert!(b.count("pause") <= 1);
    assert!(ended.expect("it ends") <= 26 * MIN);
}

#[test]
fn a_share_of_topics_that_swings_does_not_make_the_level_swing() {
    let b = bench();
    let (mut changes, mut last) = (0, b.heat.level());
    for beat in 0..360 {
        let pct = if beat / 4 % 2 == 1 { 35.0 } else { 3.0 };
        b.set(|m| m.rows = rows().into_iter().map(|r| HeatRow { cpu_pct: if r.pid == 201 { pct * 12.0 } else { 0.0 }, ..r }).collect());
        b.run(10_000);
        changes += usize::from(b.heat.level() != last);
        last = b.heat.level();
    }
    assert!(changes <= 4, "{changes}");
}

#[test]
fn the_own_share_goes_up_at_20_and_down_after_two_minutes_under_10() {
    let mut own = OwnShare::default();
    let steps = [(19.0, 0, false), (20.0, 10_000, true), (12.0, 10 * MIN, true), (9.0, 11 * MIN, true), (9.0, 13 * MIN - 1, true), (9.0, 13 * MIN, false), (15.0, 14 * MIN, false)];
    for (pct, at, want) in steps {
        assert_eq!(own.judge(pct, at), want, "{pct} at {at}");
    }
}

#[test]
fn what_a_person_starts_in_their_own_terminal_is_theirs() {
    let owners = HeatOwners {
        server_pid: 100,
        sessions: vec![("topic:chat".into(), vec![200]), ("term:mine".into(), vec![600])],
        personal: HashSet::from(["term:mine".into()]),
        roots: vec!["/w/app".into()],
        ..Default::default()
    };
    let table = [
        row(100, 1, "bun server.ts", 1.0),
        row(200, 100, "claude --resume chat", 1.0),
        row(201, 200, "cargo build", 90.0),
        // A shell pane of Topics, under the server like everything Topics opens.
        row(600, 100, "-zsh", 0.0),
        row(601, 600, "cargo build", 90.0),
        // Their own terminal app, in a project Topics knows.
        row(700, 1, "rustc /w/app/src/main.rs", 90.0),
    ];
    assert_eq!(agent_processes(&table, &owners).iter().map(|p| p.pid).collect::<Vec<_>>(), [200, 201]);
}

#[test]
fn a_shell_stays_a_persons_after_it_closes_unless_an_agent_ran_in_it() {
    let mut shells = PersonalShells::default();
    let open = [("term:mine".to_string(), false), ("term:a".to_string(), false), ("term:sub".to_string(), true)];
    assert_eq!(shells.see(&open, &[]).len(), 2);
    assert_eq!(*shells.see(&[], &["term:a".into()]), HashSet::from(["term:mine".into()]));
}

#[test]
fn a_detached_job_of_a_hobby_project_passes_the_same_screen_as_the_commands() {
    let table = [row(800, 1, "bun /w/app/dev-server.ts", 30.0), row(810, 1, "bun /w/app/night-queue.ts", 20.0), row(820, 1, "bun /w/other.ts", 20.0), row(830, 1, "cargo test", 20.0), row(840, 1, "make", 0.0), row(841, 840, "cargo build", 50.0)];
    let owners = HeatOwners { sessions: vec![("topic:chat".into(), vec![800, 810, 820, 830, 840])], roots: vec!["/w/app".into()], ..Default::default() };
    let command = |pid: i32| crate::machine::governor::FreezableRun { id: format!("cmd:{pid}"), pid, ..Default::default() };
    let input = TargetsInput {
        rows: &table,
        processes: &agent_processes(&table, &owners),
        commands: vec![command(830), command(840)],
        detached: vec![vec![800, 810, 820]],
        hobbies: &["/w/app".into()],
        launcher: "",
    };
    // 800 has somebody connected to it, 820 is no hobby, 830 holds a test run.
    let jobs = heat_targets(input, &mut |pid| pid != 800);
    let seen: Vec<_> = jobs.iter().map(|j| (j.id.as_str(), j.name.as_str(), j.project.as_deref(), j.hobby, j.cpu_pct)).collect();
    assert_eq!(seen, [("cmd:840", "cargo", None, false, 50.0), ("detached:810", "night-queue.ts", Some("app"), true, 20.0)]);
}

#[test]
fn a_test_run_is_never_taken_for_a_compile() {
    for cmd in ["cargo test --release", "swift test", "bun run test", "xcodebuild -scheme App test", "node /x/playwright test"] {
        assert_eq!(classify_command(cmd), HeatKind::Test, "{cmd}");
    }
    for cmd in ["cargo build --release", "swift build", "/usr/bin/swiftc -O a.swift", "vite build", "bun /w/node_modules/.bin/eslint ."] {
        assert_eq!(classify_command(cmd), HeatKind::Compile, "{cmd}");
    }
    assert_eq!(classify_command("vite preview --port 4000"), HeatKind::Other);
    assert_eq!(tool_name("node /w/node_modules/typescript/bin/tsc -p ."), "tsc");
}

/// A card's test run keeps the load ours and is never a candidate. Beside it,
/// waits and two launches to another machine, one still packing the files here.
fn weightless() -> Vec<HeatRow> {
    vec![
        row(100, 1, "bun server.ts", 1.0),
        row(300, 100, "claude --resume card", 1.0),
        row(301, 300, "bun test ./server", 600.0),
        row(200, 100, "claude --resume chat", 1.0),
        row(210, 200, "sleep 600", 0.0),
        row(220, 200, "tail -f build.log", 0.0),
        row(230, 200, "scp out.tar node:/tmp", 3.0),
        row(240, 200, "/bin/zsh -c offload -- bun run build:client", 0.0),
        row(241, 240, "bash /Users/me/bin/offload -- bun run build:client", 0.0),
        row(242, 241, "rsync -a ./ node:work", 60.0),
        row(250, 200, "python3 /opt/tools/send-away.py --pc", 45.0),
    ]
}

fn targets(table: &[HeatRow], commands: &[i32]) -> Vec<PausableJob> {
    let owners = HeatOwners { server_pid: 100, sessions: vec![("topic:chat".into(), vec![200]), ("topic:card".into(), vec![300])], ..Default::default() };
    let command = |pid: &i32| crate::machine::governor::FreezableRun { id: format!("cmd:{pid}"), pid: *pid, ..Default::default() };
    let input = TargetsInput {
        rows: table,
        processes: &agent_processes(table, &owners),
        commands: commands.iter().map(command).collect(),
        detached: Vec::new(),
        hobbies: &[],
        launcher: "send-away",
    };
    heat_targets(input, &mut |_| true)
}

fn loaded(table: Vec<HeatRow>, commands: &[i32]) -> Bench {
    let b = bench();
    let jobs = targets(&table, commands);
    b.set(|m| {
        m.jobs = jobs;
        m.rows = table;
    });
    b
}

#[test]
fn waits_and_launches_to_another_machine_run_through_even_as_the_only_candidates() {
    let b = loaded(weightless(), &[210, 220, 230, 240, 250]);
    b.run(13 * MIN);
    assert_eq!((b.heat.level(), b.count("pause")), (4, 0));
    assert!(b.paused().is_empty());
    // Nor by the owner's choice: no wait stands in for what weighs most.
    assert!(!b.heat.choose(Choice::Pause));
    assert_eq!(b.count("pause"), 0);
}

#[test]
fn what_really_weighs_is_stopped_and_nothing_else() {
    let mut table = weightless();
    table.push(row(260, 200, "swift build -c release", 160.0));
    let b = loaded(table, &[210, 220, 230, 240, 250, 260]);
    b.run(3 * MIN);
    assert_eq!(b.count("pause"), 1);
    assert_eq!(b.heat.paused_ids(), ["cmd:260"]);
}

#[test]
fn the_weight_of_a_launch_is_elsewhere_what_runs_beside_it_is_still_local() {
    let table = [
        row(200, 100, "claude --resume chat", 1.0),
        // One shell running a launch and a local build side by side.
        row(210, 200, "/bin/bash -c offload -- make & cargo build", 0.0),
        row(211, 210, "bash /Users/me/bin/offload.sh -- make", 0.0),
        row(212, 211, "ssh pc make", 25.0),
        row(213, 210, "cargo build", 90.0),
    ];
    assert_eq!(targets(&table, &[210])[0].cpu_pct, 90.0);
}

#[test]
fn the_signal_names_the_cause_and_the_time_it_knows() {
    let now = 1_000_000_000;
    let cause = HeatCause { name: "swift-build".into(), kind: Some(CauseKind::Compile), project: None, session_key: None };
    let hot = HeatSnapshot { level: 3, cause: Some(cause), resume_at: Some(now + 4 * MIN), ..HeatSnapshot::calm("Mac") };
    assert_eq!(heat_signal_it(&hot, now), "Mac carico · compilazione · ~4 min"); // allow-italian: the menu line
    assert_eq!(heat_signal_it(&HeatSnapshot { resume_at: Some(now - 1), ..hot.clone() }, now), "Mac carico · compilazione"); // allow-italian: same
    assert_eq!(heat_signal_it(&HeatSnapshot { resume_at: Some(now + 90 * MIN), ..hot.clone() }, now), "Mac carico · compilazione · ~1 h 30 min"); // allow-italian: same
    let not_ours = HeatSnapshot { cause: None, resume_at: None, heaviest: Some(most(Weight::Program, "Chrome")), waiting: 8, ..hot.clone() };
    assert_eq!(heat_signal_it(&not_ours, now), "Mac carico · Chrome · 8 chat riprendono da sole, i tuoi messaggi partono subito"); // allow-italian: same
    assert_eq!(heat_signal_it(&HeatSnapshot { waiting: 1, ..not_ours.clone() }, now), "Mac carico · Chrome · 1 chat riprende da sola, i tuoi messaggi partono subito"); // allow-italian: same
    let paused = vec![PausedJob { name: "cargo".into(), project: None, session_key: None }];
    assert_eq!(heat_signal_it(&HeatSnapshot { waiting: 1, paused, ..not_ours.clone() }, now), "Mac carico · Chrome · 1 lavoro in pausa riprende da solo"); // allow-italian: same
    for (kind, word) in [(Weight::Topics, "Topics"), (Weight::Agents, "agenti di Topics"), (Weight::System, "macOS")] { // allow-italian: same
        let calm_line = HeatSnapshot { waiting: 0, heaviest: Some(most(kind, "")), ..not_ours.clone() };
        assert_eq!(heat_signal_it(&calm_line, now), format!("Mac carico · {word}")); // allow-italian: same
    }
    let unnamed = HeatCause { name: "ffmpeg".into(), kind: None, project: None, session_key: None };
    assert_eq!(heat_signal_it(&HeatSnapshot { cause: Some(unnamed), resume_at: None, ..hot.clone() }, now), "Mac carico · ffmpeg"); // allow-italian: same
    let nothing = HeatSnapshot { cause: None, resume_at: None, machine: "computer", ..hot };
    assert_eq!(heat_signal_it(&nothing, now), "Computer carico · va tutto più piano"); // allow-italian: same
}

fn most(kind: Weight, name: &str) -> Heaviest {
    Heaviest { kind, name: name.into(), cpu_pct: 0.0 }
}

const CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/// @covers TURN-CEILING-08
#[test]
fn a_small_build_is_not_named_beside_a_bigger_program() {
    let b = bench();
    b.set(|m| m.rows.push(row(700, 1, CHROME, 400.0)));
    b.run(2 * MIN);
    let seen = b.heat.snapshot();
    assert!(seen.level > 0);
    assert_eq!((seen.cause, seen.heaviest), (None, Some(most(Weight::Program, "Chrome"))));
}

/// @covers TURN-CEILING-07
#[test]
fn the_last_reading_is_kept_a_minute_and_goes_with_the_switch() {
    let b = bench();
    assert_eq!(b.heat.reading(), None);
    b.run(10_000);
    assert!(b.heat.reading().unwrap().cpu_pct.is_some());
    b.set(|m| m.now += MIN);
    assert_eq!(b.heat.reading(), None, "the beats stopped");
    b.run(10_000);
    assert!(b.heat.reading().is_some());
    b.set(|m| m.enabled = false);
    b.run(10_000);
    assert_eq!(b.heat.reading(), None);
}

#[test]
fn a_hot_computer_says_since_when_what_is_outside_and_how_many_wait() {
    let b = bench();
    b.run(2 * MIN);
    let ours = b.heat.snapshot();
    assert!(ours.cause_since.is_some());
    assert_eq!((ours.heaviest.map(|h| h.kind), ours.waiting), (Some(Weight::Work(CauseKind::Compile)), 2));
    // Nothing of ours stands out: the app of somebody else is named.
    b.set(|m| m.rows = vec![row(700, 1, CHROME, 400.0)]);
    b.run(10_000);
    let theirs = b.heat.snapshot();
    assert_eq!((theirs.cause.clone(), theirs.heaviest.clone()), (None, Some(most(Weight::Program, "Chrome"))));
    assert_eq!(theirs.to_json()["heaviest"], json!({ "kind": "program", "name": "Chrome" }));
}

#[test]
fn resume_all_frees_everything_and_nothing_is_taken_again() {
    let b = bench();
    b.run(2 * MIN);
    let said = lock(&b.rig.0).said;
    b.heat.resume_all();
    let freed = b.heat.snapshot();
    assert_eq!((freed.paused.len(), freed.waiting, b.heat.paused_ids().len()), (0, 0, 0));
    assert_eq!((b.count("resume"), lock(&b.rig.0).said), (2, said + 1));
    b.run(2 * MIN);
    // The chat's job is exempt by session, the sessionless one by its id.
    assert_eq!((b.count("pause"), b.heat.paused_ids().len()), (2, 0));
}

#[test]
fn a_mute_macos_tool_is_not_zero() {
    assert_eq!(parse_gpu_percent(r#""PerformanceStatistics" = {"Device Utilization %"=43,"Renderer Utilization %"=12}"#), Some(43.0));
    assert_eq!((parse_gpu_percent(""), parse_thermal_state("2\n"), parse_thermal_state(""), parse_thermal_state("4")), (None, Some(2.0), None, None));
}

/// Over budget or not, with the commands as the screen lists them, unweighed.
#[derive(Default)]
struct Spender {
    over: std::sync::atomic::AtomicBool,
    at: std::sync::atomic::AtomicU64,
    rows: Mutex<Vec<HeatRow>>,
    /// What is stopped now, and every signal sent.
    stopped: Mutex<Vec<String>>,
    sent: Mutex<Vec<(i32, Signal)>>,
    released: Mutex<Vec<String>>,
}

impl GovernorHost for Spender {
    fn read(&self) -> Option<(f64, f64, Option<f64>)> {
        let at = self.at.fetch_add(1, Ordering::SeqCst) as f64 * 60_000.0;
        Some((if self.over.load(Ordering::SeqCst) { 0.9 } else { 0.1 }, 0.5, Some(at)))
    }
    fn signal_tree(&self, pid: i32, signal: Signal) -> Result<(), String> {
        let mut stopped = lock(&self.stopped);
        stopped.retain(|id| *id != format!("cmd:{pid}"));
        if signal == Signal::Stop {
            stopped.push(format!("cmd:{pid}"));
        }
        lock(&self.sent).push((pid, signal));
        Ok(())
    }
    fn log(&self, _message: &str) {}
    fn release(&self, id: &str) {
        lock(&self.released).push(id.to_string());
    }
    fn load_table(&self) -> Option<(Vec<HeatRow>, String)> {
        Some((lock(&self.rows).clone(), String::new()))
    }
    fn agent_commands(&self) -> Option<Result<Vec<FreezableRun>, String>> {
        // The heavy one is the older: the newest is what the plan stops first.
        let rows = lock(&self.rows).clone();
        Some(Ok(rows.iter().map(|r| FreezableRun { id: format!("cmd:{}", r.pid), pid: r.pid as i32, started_at: r.pid as f64, ..Default::default() }).collect()))
    }
}

fn spending(rows: Vec<HeatRow>) -> (Arc<Spender>, BudgetGovernor) {
    let host = Arc::new(Spender { over: true.into(), rows: Mutex::new(rows), ..Default::default() });
    (host.clone(), BudgetGovernor::new(host))
}

#[test]
fn over_budget_the_command_that_weighs_is_stopped_and_not_the_wait_started_after_it() {
    let (host, governor) = spending(vec![row(10, 1, "swift build", 160.0), row(20, 1, "sleep 600", 0.0), row(30, 1, "offload -- make", 80.0)]);
    for _ in 0..8 {
        governor.sample_once();
    }
    assert_eq!(*lock(&host.sent), [(10, Signal::Stop)]);
}

#[test]
fn over_budget_with_only_light_commands_nothing_is_stopped() {
    let (host, governor) = spending(vec![row(10, 1, "tail -2 log", 0.0), row(20, 1, "sleep 600", 0.0), row(30, 1, "ssh pc make", 3.0)]);
    for _ in 0..8 {
        governor.sample_once();
    }
    assert!(lock(&host.sent).is_empty());
}

#[test]
fn a_stopped_command_weighs_nothing_and_is_still_continued() {
    let (host, governor) = spending(vec![row(10, 1, "swift build", 160.0)]);
    for _ in 0..4 {
        governor.sample_once();
    }
    lock(&host.rows)[0].cpu_pct = 0.0;
    governor.sample_once();
    assert_eq!(governor.frozen_ids(), ["cmd:10"]);
    host.over.store(false, Ordering::SeqCst);
    for _ in 0..3 {
        governor.sample_once();
    }
    assert_eq!(*lock(&host.sent), [(10, Signal::Stop), (10, Signal::Continue)]);
}

// The registry of the checks is the process's own: ids and pids nobody else uses.
#[test]
fn over_budget_a_light_check_is_not_stopped_beside_a_heavy_build() {
    let (host, governor) = spending(Vec::new());
    lock(&host.rows).extend([row(9010, 1, "swift build", 400.0), row(9020, 1, "sleep 600", 0.0)]);
    let check = |pid: i32| FreezableRun { id: format!("check:{pid}"), pid, started_at: f64::from(pid), ..Default::default() };
    let off = (register_freezable_run(check(9010)), register_freezable_run(check(9020)));
    for _ in 0..8 {
        governor.sample_once();
    }
    let frozen = governor.frozen_ids();
    (off.0)();
    (off.1)();
    // The same pids are offered as commands too: only the heavy one is ever taken.
    assert!(!frozen.is_empty() && frozen.iter().all(|id| id.ends_with("9010")), "{frozen:?}");
}

#[test]
fn a_check_whose_root_dies_while_stopped_is_released_at_once() {
    let (host, governor) = spending(Vec::new());
    lock(&host.rows).push(row(9030, 1, "bun test", 400.0));
    let off = register_freezable_run(FreezableRun { id: "check:9030".into(), pid: 9030, started_at: 9030.0, ..Default::default() });
    for _ in 0..3 {
        governor.sample_once();
    }
    assert!(governor.frozen_ids().contains(&"check:9030".to_string()));
    off();
    governor.sample_once();
    assert!(lock(&host.released).contains(&"check:9030".to_string()), "{:?}", lock(&host.released));
}

/// A command whose subshell left a child behind: reparented, still in its group.
fn with_a_child_left_in_the_group(command: &str) -> Vec<HeatRow> {
    let grouped = |pid, ppid, pgid, command: &str, cpu| HeatRow { pgid, ..row(pid, ppid, command, cpu) };
    vec![
        row(100, 1, "bun server.ts", 1.0),
        row(200, 100, "claude --resume chat", 1.0),
        grouped(210, 200, 210, "/bin/zsh -c (make &); sleep 600", 0.0),
        grouped(211, 210, 210, "sleep 600", 0.0),
        grouped(212, 1, 210, command, 300.0),
    ]
}

#[test]
fn a_build_left_in_the_group_by_a_subshell_weighs_on_its_command() {
    let job = &targets(&with_a_child_left_in_the_group("cargo build"), &[210])[0];
    assert_eq!((job.name.as_str(), job.cpu_pct, job.session_key.as_deref()), ("cargo", 300.0, Some("topic:chat")));
    // A test run among them still keeps the job from being paused.
    assert!(targets(&with_a_child_left_in_the_group("bun test ./server"), &[210]).is_empty());
}

#[test]
fn what_a_person_left_running_stays_theirs_when_a_cli_takes_the_terminal() {
    let mut shells = PersonalShells::default();
    // `make` was left by a subshell: init's child, on the shell's account.
    let mut table = vec![row(100, 1, "bun server.ts", 1.0), row(600, 100, "-zsh", 0.0), row(601, 600, "cargo build", 90.0), row(602, 1, "make -j8", 90.0)];
    let open = [("term:mine".to_string(), false)];
    let heads = [("term:mine".to_string(), 600)];
    let detached = [("term:mine".to_string(), vec![602])];
    shells.see(&open, &[]);
    shells.jobs(&ShellProcesses { rows: &table, terminals: &heads, detached: &detached, ..Default::default() });
    // The CLI is seen for a beat before it is known to be one.
    table.push(row(700, 600, "claude", 90.0));
    shells.jobs(&ShellProcesses { rows: &table, terminals: &heads, detached: &detached, ..Default::default() });
    table.extend([row(701, 700, "tsc -p .", 90.0), row(603, 601, "rustc main.rs", 90.0)]);
    let personal = shells.see(&open, &["term:mine".into()]).clone();
    assert!(!personal.contains("term:mine"));
    let jobs = shells.jobs(&ShellProcesses { rows: &table, terminals: &heads, agent_pids: &[700], detached: &detached });
    let owners = HeatOwners { server_pid: 100, sessions: vec![("term:mine".into(), vec![600, 602])], personal, personal_jobs: jobs.clone(), ..Default::default() };
    let mut agents: Vec<i64> = agent_processes(&table, &owners).iter().map(|p| p.pid).filter(|pid| *pid != 600).collect();
    agents.sort_unstable();
    assert_eq!(agents, [700, 701]);
    assert!(jobs.contains(&601) && jobs.contains(&602) && !jobs.contains(&700), "{jobs:?}");
}

/// The ladder pauses for ten minutes, but never for longer than the job has worked: one that
/// has just begun goes on within a minute, and is paused again only once it has worked more.
///
/// @covers PERF-HOLD-01
#[test]
fn a_job_that_has_worked_little_is_paused_for_a_minute_at_most() {
    let b = bench();
    b.set(|m| {
        m.now = 1_800_000_000_000;
        m.jobs = Vec::new();
    });
    b.run(3 * MIN);
    assert_eq!(b.heat.level(), 4);
    b.set(|m| {
        let mut short = job("cmd:65001", Some("topic:chat"), false, 130.0);
        short.run = FreezableRun { id: "cmd:65001".into(), pid: 65_001, started_at: m.now as f64, ..Default::default() };
        m.jobs = vec![short];
    });
    b.run(10_000);
    assert_eq!(b.heat.paused_ids(), ["cmd:65001"]);
    let paused_at = b.rig.now_ms();
    let due = b.heat.release_in().expect("somebody is paused");
    assert!(due > 0.0 && due <= MIN as f64, "{due}");
    b.set(|m| m.now = paused_at + due as i64);
    b.heat.release_due();
    assert!(b.heat.paused_ids().is_empty() && b.heat.release_in().is_none());
    // Still hot: not before it has worked for as long again.
    b.run(40_000);
    assert!(b.heat.paused_ids().is_empty(), "paused again after forty seconds of work");
    b.run(MIN);
    assert_eq!(b.heat.paused_ids(), ["cmd:65001"], "what heats the computer is still paused");
}
