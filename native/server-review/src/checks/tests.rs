//! What the parity test cannot ask Bun for the same way: checks sent to another
//! machine, a dead gate slot, a round cut by the swap brake, a round that panics.
//! The rules, the texts and the ordinary rounds are in `parity/checks.test.ts`.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::api::*;
use crate::ports::checks::*;

#[derive(Default)]
struct Host {
    runs: Mutex<Vec<Arc<FreezableRun>>>,
    /// `Some(up)`: heavy checks go to a node, which answers or not.
    node: Option<bool>,
    tree_kb: Option<f64>,
    peaks: Mutex<Vec<f64>>,
}

impl CheckWords for Host {
    fn max_checks(&self) -> usize {
        6
    }
    fn not_measured_exit(&self) -> i64 {
        97
    }
    fn is_ci_evidence(&self, _: &str) -> bool {
        false
    }
    fn gates_ci_cmd(&self) -> String {
        String::new()
    }
    fn unit_ci_cmd(&self) -> String {
        String::new()
    }
    fn gates_steps(&self) -> Vec<String> {
        Vec::new()
    }
    fn delivery_stopped_note(&self) -> String {
        String::new()
    }
    fn checks_summary_green(&self, _: &[(String, String)]) -> String {
        String::new()
    }
    fn stale_checks_note(&self, _: bool) -> String {
        String::new()
    }
}

impl RunRegistry for Host {
    fn register_run(&self, run: Arc<FreezableRun>) {
        lock(&self.runs).push(run);
    }
    fn unregister_run(&self, id: &str) {
        lock(&self.runs).retain(|r| r.id != id);
    }
    fn freezable_runs(&self) -> Vec<Arc<FreezableRun>> {
        lock(&self.runs).clone()
    }
}

impl Processes for Host {
    fn kill_tree_and_group(&self, pid: u32) -> BoxFuture<()> {
        #[cfg(unix)]
        // SAFETY: the group of a check of this test.
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = pid;
        Box::pin(async {})
    }
    fn low_priority_argv(&self, argv: Vec<String>) -> Vec<String> {
        argv
    }
    fn pinned_bun_path(&self, _: &Path, _: Option<&str>) -> (Option<String>, Option<String>) {
        (None, None)
    }
    fn gate_slots(&self) -> i64 {
        2
    }
    fn process_state(&self, _: i64) -> Option<String> {
        None
    }
    fn tree_footprint_kb(&self, _: u32) -> BoxFuture<Option<f64>> {
        let kb = self.tree_kb;
        Box::pin(async move { kb })
    }
    fn record_card_live_tree(&self, _: &str, _: Option<f64>) {}
    fn record_card_mem_peak(&self, _: &str, gb: f64) {
        lock(&self.peaks).push(gb);
    }
}

impl SlotLines for Host {
    fn parse_slot_acquired(&self, text: &str) -> Option<i64> {
        text.contains("ACQUIRED").then_some(0)
    }
    fn parse_slot_run(&self, text: &str) -> Option<(String, usize)> {
        text.find("ACQUIRED").map(|at| ("run".into(), at + 8))
    }
    fn has_slot_waiting(&self, _: &str) -> bool {
        false
    }
    fn find_slot_queued_again(&self, text: &str, _: &str) -> Option<(usize, i64, i64)> {
        let at = text.find("AGAIN ")?;
        let line = text[at..].split_once('\n')?.0;
        let mut words = line.split(' ').skip(1);
        Some((at + line.len(), words.next()?.parse().ok()?, words.next()?.parse().ok()?))
    }
    fn find_slot_reacquired(&self, text: &str, _: &str) -> Option<usize> {
        text.find("ACQUIRED").map(|at| at + 8)
    }
    fn parse_gate_slowdown(&self, _: &str) -> Option<f64> {
        None
    }
    fn time_slack(&self, _: f64, _: usize, _: Option<&str>) -> f64 {
        1.0
    }
    fn time_slack_note(&self, _: f64, _: f64, _: usize) -> String {
        String::new()
    }
}

impl RemoteChecks for Host {
    fn runs_remotely(&self, cmd: &str) -> bool {
        self.node.is_some() && cmd == "heavy"
    }
    fn with_remote_fallback(&self, inner: Exec) -> Exec {
        let Some(up) = self.node else { return inner };
        Arc::new(move |check, opts| {
            let inner = inner.clone();
            Box::pin(async move {
                if check.cmd != "heavy" {
                    return inner(check, opts).await;
                }
                let _held = match opts.local_gate.clone().filter(|_| !up) {
                    Some(gate) => Some(gate(check.name.clone()).await),
                    None => None,
                };
                CheckRun { ran_on: Some(if up { "remote" } else { "local" }.into()), ..inner(check, opts).await }
            })
        })
    }
}

impl SwapWords for Host {
    fn swap_signs(&self, _: &SwapVerdict) -> String {
        String::new()
    }
    fn swap_reason(&self, _: &SwapVerdict) -> String {
        String::new()
    }
}

impl ServerLog for Host {
    fn log(&self, _: LogLevel, _: &str) {}
}

fn check(name: &str, cmd: &str) -> ReviewCheck {
    ReviewCheck { name: name.into(), cmd: cmd.into() }
}

/// A machine short of memory for ever: a wait lasts `max_wait_ms`.
fn full_machine(max_wait_ms: i64) -> MemoryFloor {
    let held = HeldMemory { measurable: true, latest_gb: Some(1.0), held_gb: Some(1.0), covered_ms: 120_000.0 };
    let mut floor = MemoryFloor::new(Arc::new(move || Some(held)), Arc::new(|| Some(SwapVerdict::default())), Arc::new(|| Some(6.0)));
    floor.max_wait_ms = Some(max_wait_ms);
    floor.poll_ms = Some(20);
    floor
}

/// A command that weighs `tree_kb` and is green at once.
fn green() -> Exec {
    Arc::new(|check, opts| {
        Box::pin(async move {
            if let Some(report) = &opts.on_tree_kb {
                report(2_097_152.0);
            }
            CheckRun { name: check.name, cmd: check.cmd, ok: true, code: Some(0), ..CheckRun::default() }
        })
    })
}

async fn heavy_round(node: Option<bool>) -> (Duration, Vec<CheckRun>, Vec<f64>) {
    let host = Arc::new(Host { node, ..Host::default() });
    let brakes = Brakes::new(host.clone());
    let started = Instant::now();
    let opts = RoundOpts { task_id: Some("card".into()), memory_floor: Some(full_machine(400)), exec: Some(green()), ..RoundOpts::default() };
    let runs = run_review_checks(&brakes, &[check("unit", "heavy")], opts).await.unwrap();
    let peaks = lock(&host.peaks).clone();
    (started.elapsed(), runs, peaks)
}

#[tokio::test]
async fn a_check_on_a_node_waits_for_no_memory_here_and_leaves_the_peak_alone() {
    let (took, runs, peaks) = heavy_round(Some(true)).await;
    assert!(took < Duration::from_millis(350), "{took:?}");
    assert_eq!((runs[0].ran_on.as_deref(), peaks.len()), (Some("remote"), 0));
}

#[tokio::test]
async fn a_check_that_falls_back_here_waits_and_weighs() {
    let (took, runs, peaks) = heavy_round(Some(false)).await;
    // The wait is counted in whole milliseconds, so it can end a fraction short of 400.
    assert!(took >= Duration::from_millis(390), "{took:?}");
    assert_eq!((runs[0].ran_on.as_deref(), peaks), (Some("local"), vec![2.0]));
}

#[tokio::test]
async fn a_cancelled_round_starts_nothing_and_measures_nothing() {
    let host = Arc::new(Host::default());
    let brakes = Brakes::new(host.clone());
    let signal = Cancel::default();
    let opts = RoundOpts { task_id: Some("card".into()), signal: Some(signal.clone()), memory_floor: Some(full_machine(60_000)), exec: Some(green()), ..RoundOpts::default() };
    let round = tokio::spawn({
        let brakes = brakes.clone();
        async move { run_review_checks(&brakes, &[check("a", "true")], opts).await }
    });
    while brakes.memory_waiting().is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    signal.cancel();
    assert_eq!(round.await.unwrap(), Ok(Vec::new()));
    assert!(brakes.memory_waiting().is_empty() && lock(&host.peaks).is_empty());
}

#[tokio::test]
async fn a_round_that_panics_is_a_round_without_an_answer() {
    let gate = ChecksGate::new(Arc::new(Host::default()), 1);
    let leg = gate.leg("a", None, 5_000, |_| async { panic!("expected by this test") }).await;
    assert_eq!((leg, gate.running_count(), gate.is_running("a")), (ChecksLeg::Nothing, 0, false));
}

#[cfg(unix)]
mod processes {
    use super::*;

    async fn until(what: impl Fn() -> bool) {
        let from = Instant::now();
        while !what() {
            assert!(from.elapsed() < Duration::from_secs(20), "it never happened");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn the_swap_brake_cuts_a_round_once_and_records_no_verdict() {
        let host = Arc::new(Host { tree_kb: Some(2_000_000.0), ..Host::default() });
        let brakes = Brakes::new(host.clone());
        let round = |cmd: &str| {
            let (brakes, checks) = (brakes.clone(), [check("heavy", cmd), check("never", "true")]);
            let opts = RoundOpts { cwd: std::env::temp_dir(), task_id: Some("card".into()), commit: Some("c1".into()), tree_sample_ms: Some(10), ..RoundOpts::default() };
            tokio::spawn(async move { run_review_checks(&brakes, &checks, opts).await })
        };
        let cut = round("sleep 30");
        until(|| host.freezable_runs().iter().any(|r| r.tree_kb().is_some())).await;
        let killer = host.clone();
        let deps = SwapBrakeDeps { kill: Box::new(move |pid| drop(killer.kill_tree_and_group(pid))), note: Box::new(|_, _| Ok(())), now: Box::new(|| 1) };
        let swap = SwapVerdict { sustained: true, ..SwapVerdict::default() };
        assert!(SwapBrake::new(brakes.clone(), deps).tick(&swap, &host.freezable_runs(), None).interrupted);
        assert_eq!(cut.await.unwrap(), Err(ChecksInterrupted(InterruptReason::Swap)));
        assert_eq!(brakes.delivery_interruptions("card", Some("c1")), 1);
        assert!(lock(&host.peaks).is_empty());
        // The restart is the same delivery and is not cut again by itself.
        assert_eq!(round("true").await.unwrap().map(|runs| runs.len()), Ok(2));
    }

    /// The consumption tree puts a finished check on its card: the wait is what
    /// carries its CPU (`server_core::server_jobs`). @covers USAGE-37
    #[tokio::test]
    async fn a_card_check_leaves_its_cpu_on_the_register_of_ended_jobs() {
        use topics_server_core::server_jobs::{list_ended_jobs, list_server_jobs, JobOwner};
        let brakes = Brakes::new(Arc::new(Host::default()));
        let opts = RoundOpts { cwd: std::env::temp_dir(), task_id: Some("burned".into()), ..RoundOpts::default() };
        // Long enough for the kernel to count it.
        let burn = "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done";
        let runs = run_review_checks(&brakes, &[check("unit", burn)], opts).await.unwrap();
        assert!(runs[0].ok, "{runs:?}");
        let owner = JobOwner::Card { task_id: "burned".into() };
        let jobs: Vec<_> = list_ended_jobs().into_iter().filter(|j| j.owner == owner).collect();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].reaper, i64::from(std::process::id()));
        assert!(jobs[0].cpu_seconds.unwrap() > 0.0, "{jobs:?}");
        assert!(list_server_jobs().iter().all(|j| j.owner != owner));
    }

    #[tokio::test]
    async fn a_slot_that_died_in_its_second_queue_does_not_hold_the_check() {
        // The stopped command: a group of its own that keeps stderr open. The pid
        // of the slot is a process that ends at once. Then the shell goes away.
        let cmd = "set -m; sleep 30 >/dev/null & G=$!; sleep 0.2 >/dev/null 2>&1 & P=$!; echo ACQUIRED 1>&2; sleep 0.1; echo \"AGAIN $P $G\" 1>&2; echo $G; kill -KILL $$";
        let brakes = Brakes::new(Arc::new(Host::default()));
        let started = Instant::now();
        let opts = RoundOpts { cwd: std::env::temp_dir(), timeout_ms: Some(1_500), ..RoundOpts::default() };
        let runs = run_review_checks(&brakes, &[check("orphan", cmd)], opts).await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(20), "{runs:?}");
        assert!(!runs[0].ok);
        let group: i32 = runs[0].tail.lines().filter_map(|l| l.trim().parse().ok()).next().unwrap();
        // SAFETY: signal 0 only asks.
        until(|| unsafe { libc::kill(-group, 0) } != 0).await;
    }

    /// The orphan round knows a check by the mark this runner leaves on it.
    /// @covers KANBAN-FROZEN-ORPHAN-01
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_check_carries_the_mark_the_orphan_round_reads() {
        use topics_server_core::process_origin::{read_env_origin, CHECK_RUN_ENV};
        // Run under a check of the server, the inherited mark would answer for the runner.
        std::env::remove_var(CHECK_RUN_ENV);
        let dir = std::env::temp_dir().join(format!("check-mark-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cmd = "echo $$ > pid.tmp; mv pid.tmp pid; while [ ! -f go ]; do sleep 0.05; done";
        let brakes = Brakes::new(Arc::new(Host::default()));
        let opts = RoundOpts { cwd: dir.clone(), timeout_ms: Some(30_000), ..RoundOpts::default() };
        let round = tokio::spawn(async move { run_review_checks(&brakes, &[check("mark", cmd)], opts).await });
        until(|| dir.join("pid").exists()).await;
        let pid: i64 = std::fs::read_to_string(dir.join("pid")).unwrap().trim().parse().unwrap();
        let origin = read_env_origin(pid);
        std::fs::write(dir.join("go"), "").unwrap();
        let runs = round.await.unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(runs[0].ok, "{runs:?}");
        assert_eq!(origin, Some("check"));
    }
}
