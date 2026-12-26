use std::collections::HashSet;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use super::super::governor::FreezableRun;
use super::super::util::lock;
use super::*;

#[derive(Default)]
struct Machine {
    now: AtomicI64,
    cpu: AtomicI64,
    said: Mutex<Vec<String>>,
}

impl Machine {
    fn rows(&self) -> Vec<jobs::HeatRow> {
        vec![jobs::HeatRow { pid: 10, ppid: 1, command: "/usr/bin/cargo build".into(), cpu_pct: self.cpu.load(Ordering::SeqCst) as f64 }]
    }
}

impl HeatHost for Machine {
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn enabled(&self) -> bool {
        true
    }
    fn sample(&self) -> HeatSample {
        HeatSample { cpu_pct: Some(self.cpu.load(Ordering::SeqCst) as f64), ..HeatSample::default() }
    }
    fn processes(&self) -> Vec<HeatProcess> {
        let owners = jobs::HeatOwners { server_pid: 2, sessions: &[("topic:a".into(), 10)], roots: &[], personal: &HashSet::new() };
        jobs::agent_processes(&self.rows(), &owners)
    }
    fn cores(&self) -> f64 {
        1.0
    }
    fn efficiency(&self, pid: i64, on: bool) {
        lock(&self.said).push(format!("efficiency {pid} {on}"));
    }
    fn pausable(&self) -> Vec<PausableJob> {
        let run = FreezableRun { id: "cmd:10".into(), pid: 10, ..Default::default() };
        jobs::targets(&self.rows(), &self.processes(), vec![run], &[], &[], &|_| true)
    }
    fn pause(&self, job: &PausableJob) -> bool {
        lock(&self.said).push(format!("pause {}", job.id));
        true
    }
    fn resume(&self, job: &PausableJob) {
        lock(&self.said).push(format!("resume {}", job.id));
    }
    fn durations(&self, _key: &str) -> Vec<i64> {
        Vec::new()
    }
    fn record_duration(&self, _key: &str, _ms: i64) {}
}

/// Beats every five seconds for `seconds` at this CPU.
fn run(heat: &MachineHeat, machine: &Machine, cpu: i64, seconds: i64) {
    machine.cpu.store(cpu, Ordering::SeqCst);
    for _ in 0..seconds / 5 {
        machine.now.fetch_add(5_000, Ordering::SeqCst);
        heat.tick();
    }
}

#[test]
fn a_hot_machine_climbs_the_ladder_pauses_once_and_gives_everything_back() {
    let machine = Arc::new(Machine::default());
    let heat = MachineHeat::new(machine.clone(), "computer");

    run(&heat, &machine, 95, 55);
    assert_eq!(heat.level(), 0, "a minute of load before anything is done");
    run(&heat, &machine, 95, 60);
    assert_eq!(heat.level(), 4);
    let view = heat.snapshot();
    assert_eq!(view.paused.len(), 1);
    assert_eq!(view.cause.and_then(|c| c.kind), Some("compile"));

    heat.resume_session("topic:a");
    assert!(heat.snapshot().paused.is_empty());
    run(&heat, &machine, 95, 30);
    assert!(heat.snapshot().paused.is_empty(), "resumed by a person: not paused again this episode");

    run(&heat, &machine, 5, 15 * 60);
    assert_eq!(heat.level(), 0);
    assert_eq!(lock(&machine.said).join(","), "efficiency 10 true,pause cmd:10,resume cmd:10,efficiency 10 false");
}

#[test]
fn a_test_run_is_never_slowed_and_a_persons_shell_is_not_an_agents() {
    let row = |pid, ppid, command: &str| jobs::HeatRow { pid, ppid, command: command.into(), cpu_pct: 90.0 };
    let rows = [row(10, 1, "bun run test"), row(11, 10, "rustc x.rs"), row(20, 1, "cargo build")];
    let personal = HashSet::from(["shell".to_string()]);
    let owners = jobs::HeatOwners { server_pid: 2, sessions: &[("topic:a".into(), 10), ("shell".into(), 20)], roots: &[], personal: &personal };
    let kinds: Vec<(i64, HeatKind)> = jobs::agent_processes(&rows, &owners).iter().map(|p| (p.pid, p.kind)).collect();
    assert_eq!(kinds, [(10, HeatKind::Test), (11, HeatKind::Test)]);
}
