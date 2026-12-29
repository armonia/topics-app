//! The round itself, from `review-checks.ts`: the declared commands one after the
//! other in the worktree of the delivery, up to the first red.

use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::sync::Notify;
use topics_server_core::js;
use topics_server_core::server_jobs::{reap_tracked, track_server_job, JobOwner, TrackedJob};

use super::brakes::{Brakes, MemoryFloor, Release};
use super::cancel::Cancel;
use super::gate::ChecksInterrupted;
use super::parse::failure_tail;
use super::text::{is_blank, Utf8Stream};
use crate::ports::checks::{lock, BoxFuture, CheckRun, ChecksHost, Exec, ExecOpts, FreezableRun, LocalGate, LogLevel, ReviewCheck, TIME_SLACK_ENV};

const DEFAULT_TIMEOUT_MS: i64 = 20 * 60_000;
const TREE_SAMPLE_MS: u64 = 3_000;
const QUEUE_AGAIN_WATCH: Duration = Duration::from_secs(1);

type Progress = Arc<dyn Fn(&CheckRun, usize, usize) + Send + Sync>;

#[derive(Default)]
pub struct RoundOpts {
    pub cwd: PathBuf,
    pub timeout_ms: Option<i64>,
    pub signal: Option<Cancel>,
    pub task_id: Option<String>,
    pub commit: Option<String>,
    pub memory_floor: Option<MemoryFloor>,
    pub tree_sample_ms: Option<u64>,
    /// Each command as soon as it ends, with its place and how many there are.
    pub on_progress: Option<Progress>,
    /// Instead of a process.
    pub exec: Option<Exec>,
}

/// The folders (`""` is the root) that declare dependencies nobody installed.
fn missing_install_roots(cwd: &Path) -> Vec<&'static str> {
    ["", "client"].into_iter().filter(|rel| cwd.join(rel).join("package.json").exists() && !cwd.join(rel).join("node_modules").exists()).collect()
}

/// The one minute load of the machine, 0 where there is none.
fn load_average() -> f64 {
    #[cfg(unix)]
    {
        let mut load = [0f64; 1];
        // SAFETY: the buffer holds the one value asked for.
        if unsafe { libc::getloadavg(load.as_mut_ptr(), 1) } == 1 {
            return load[0];
        }
    }
    0.0
}

/// Forgets the live weight of the card however the round ends.
struct LiveTree {
    host: Arc<dyn ChecksHost>,
    task_id: Option<String>,
}

impl Drop for LiveTree {
    fn drop(&mut self) {
        if let Some(id) = &self.task_id {
            self.host.record_card_live_tree(id, None);
        }
    }
}

/// Runs the checks in order and stops at the first that is not green. `Err`: the
/// round was cut short and there is no verdict to record.
pub async fn run_review_checks(brakes: &Arc<Brakes>, checks: &[ReviewCheck], opts: RoundOpts) -> Result<Vec<CheckRun>, ChecksInterrupted> {
    let host = brakes.host.clone();
    let task_id = opts.task_id.clone().filter(|t| !t.is_empty());
    let cancelled = || opts.signal.as_ref().is_some_and(Cancel::is_cancelled);
    let exec = host.with_remote_fallback(opts.exec.clone().unwrap_or_else(|| process_exec(host.clone())));
    let timeout_ms = opts.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let base = ExecOpts {
        cwd: opts.cwd.clone(),
        timeout_ms,
        signal: opts.signal.clone(),
        env: Vec::new(),
        task_id: None,
        round_started_at: None,
        commit: None,
        tree_sample_ms: None,
        on_tree_kb: None,
        local_gate: None,
    };

    let missing = if checks.is_empty() { Vec::new() } else { missing_install_roots(&opts.cwd) };
    brakes.check_stopping(None)?;
    if !missing.is_empty() && !cancelled() {
        // A failed install is a red, not a missing measure: the worktree cannot run anything.
        let mut runs = Vec::new();
        for rel in missing {
            if cancelled() {
                break;
            }
            let (place, cmd) = if rel.is_empty() { ("./".to_string(), "bun install".to_string()) } else { (format!("{rel}/"), format!("cd {rel} && bun install")) };
            runs.push(exec(ReviewCheck { name: format!("bun install ({place})"), cmd }, base.clone()).await);
            if runs.last().is_some_and(|r| !r.ok) {
                break;
            }
        }
        brakes.check_stopping(None)?;
        if runs.iter().any(|r| !r.ok) {
            return Ok(runs);
        }
    }

    // One factor for the whole round, so its commands agree on what slow means.
    let load = load_average();
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    let slack = host.time_slack(load, cores, std::env::var(TIME_SLACK_ENV).ok().as_deref());
    if slack > 1.0 {
        host.log(LogLevel::Log, &format!("[review-checks] {}", host.time_slack_note(slack, load, cores)));
    }
    let waiter = Arc::new(brakes.memory_waiter(opts.memory_floor.clone(), opts.signal.clone(), task_id.clone()));
    let peak_kb = Arc::new(Mutex::new(0f64));
    let on_tree_kb = {
        let (host, peak_kb, task_id) = (host.clone(), peak_kb.clone(), task_id.clone());
        Arc::new(move |kb: f64| {
            {
                let mut peak = lock(&peak_kb);
                *peak = peak.max(kb);
            }
            if let Some(id) = &task_id {
                host.record_card_live_tree(id, Some(kb / 1024.0));
            }
        })
    };
    let round_started_at = js::now_ms();
    let mut runs: Vec<CheckRun> = Vec::new();
    let mut ran_remote = false;
    {
        let _live = LiveTree { host: host.clone(), task_id: task_id.clone() };
        for (i, check) in checks.iter().enumerate() {
            // A command that runs elsewhere does not need this machine's memory,
            // unless it falls back here.
            let offloaded = host.runs_remotely(&check.cmd);
            let released = if offloaded { Release::default() } else { waiter.wait(&check.name).await };
            brakes.check_stopping(None)?;
            brakes.check_interrupted(task_id.as_deref())?;
            if cancelled() {
                break;
            }
            let run = exec(
                check.clone(),
                ExecOpts {
                    env: vec![(TIME_SLACK_ENV.into(), js::number(slack))],
                    task_id: task_id.clone(),
                    round_started_at: Some(round_started_at),
                    commit: opts.commit.clone(),
                    tree_sample_ms: opts.tree_sample_ms,
                    on_tree_kb: Some(on_tree_kb.clone()),
                    local_gate: offloaded.then(|| {
                        let waiter = waiter.clone();
                        Arc::new(move |name: String| -> BoxFuture<Release> {
                            let waiter = waiter.clone();
                            Box::pin(async move { waiter.wait(&name).await })
                        }) as LocalGate
                    }),
                    ..base.clone()
                },
            )
            .await;
            drop(released);
            ran_remote |= run.ran_on.as_deref() == Some("remote");
            // A killed command is no run: the round has no verdict.
            brakes.check_stopping(None)?;
            brakes.check_interrupted(task_id.as_deref())?;
            if let Some(progress) = &opts.on_progress {
                progress(&run, i, checks.len());
            }
            let ok = run.ok;
            runs.push(run);
            if !ok {
                break;
            }
        }
    }
    let peak = *lock(&peak_kb);
    if let Some(id) = task_id.filter(|_| peak > 0.0 && !ran_remote && !cancelled()) {
        host.record_card_mem_peak(&id, peak / (1024.0 * 1024.0));
    }
    Ok(runs)
}

/// Runs a check as a process of this machine.
fn process_exec(host: Arc<dyn ChecksHost>) -> Exec {
    Arc::new(move |check, opts| {
        let host = host.clone();
        Box::pin(async move {
            let started = js::now_ms();
            match run_process(host, &check, &opts, started).await {
                Ok(run) => run,
                Err(error) => CheckRun { name: check.name, cmd: check.cmd, ms: js::now_ms() - started, spawn_error: Some(error), ..CheckRun::default() },
            }
        })
    })
}

/// The deadline of a command: only the time it really ran counts.
struct Clock {
    /// When the cap started, moved forward by every pause.
    from: i64,
    cap_ms: i64,
    timed_out: bool,
    queued: bool,
    frozen_at: Option<i64>,
    queued_again_at: Option<i64>,
}

impl Clock {
    fn deadline(&self) -> Option<i64> {
        (!self.timed_out && !self.queued && self.frozen_at.is_none()).then_some(self.from + self.cap_ms)
    }
}

struct Deadline {
    clock: Mutex<Clock>,
    changed: Notify,
}

impl Deadline {
    fn change<T>(&self, edit: impl FnOnce(&mut Clock) -> T) -> T {
        let out = edit(&mut lock(&self.clock));
        self.changed.notify_one();
        out
    }

    /// Resolves when the cap is over, and marks it.
    async fn over(&self) {
        loop {
            let left = lock(&self.clock).deadline().map(|at| (at - js::now_ms()).max(0) as u64);
            match left {
                None => self.changed.notified().await,
                Some(ms) => {
                    tokio::select! {
                        _ = self.changed.notified() => continue,
                        _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
                    }
                    let mut clock = lock(&self.clock);
                    if clock.deadline().is_some_and(|at| at <= js::now_ms()) {
                        clock.timed_out = true;
                        return;
                    }
                }
            }
        }
    }
}

/// Unregisters the run and ends its helpers however the command ends.
struct Running {
    host: Arc<dyn ChecksHost>,
    entry: Option<Arc<FreezableRun>>,
    sampler: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(sampler) = &self.sampler {
            sampler.abort();
        }
        if let Some(entry) = &self.entry {
            self.host.unregister_run(&entry.id);
        }
    }
}

/// As Bun words a spawn that failed.
fn spawn_error(error: &std::io::Error, program: &str) -> String {
    let known = match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT: no such file or directory",
        std::io::ErrorKind::PermissionDenied => "EACCES: permission denied",
        std::io::ErrorKind::NotADirectory => "ENOTDIR: not a directory",
        _ => return error.to_string(),
    };
    format!("{known}, posix_spawn '{program}'")
}

/// In a session of its own, so that a kill reaches whatever the shell left behind.
fn detach(command: &mut Command) {
    #[cfg(unix)]
    // SAFETY: `setsid` is async-signal-safe and touches no memory of the parent.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    #[cfg(windows)]
    {
        const DETACHED_PROCESS: u32 = 0x8;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
}

/// Windows has no `/bin/sh`: the one of Git, which a checkout comes with. With
/// no Git found the spawn fails and the check is not measured.
fn check_shell(path: Option<&str>) -> String {
    if !cfg!(windows) {
        return "/bin/sh".into();
    }
    let folders: Vec<PathBuf> = path.map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
    git_shell(&folders).map_or_else(|| "sh.exe".into(), |sh| sh.to_string_lossy().into_owned())
}

/// `bin\sh.exe` of the Git whose `cmd` or `bin` folder is on the path.
fn git_shell(folders: &[PathBuf]) -> Option<PathBuf> {
    folders.iter().filter(|dir| dir.join("git.exe").is_file()).find_map(|dir| {
        dir.ancestors().skip(1).take(2).map(|root| root.join("bin").join("sh.exe")).find(|sh| sh.is_file())
    })
}

fn spawn(host: &dyn ChecksHost, check: &ReviewCheck, opts: &ExecOpts) -> Result<Child, String> {
    let given = |name: &str| opts.env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    let path = given("PATH").or_else(|| std::env::var("PATH").ok());
    let (pinned, note) = host.pinned_bun_path(&opts.cwd, path.as_deref());
    if let Some(note) = note {
        host.log(LogLevel::Warn, &note);
    }
    let argv = host.low_priority_argv(vec![check_shell(path.as_deref()), "-lc".into(), check.cmd.clone()]);
    let program = argv.first().ok_or("no command to run")?;
    let slots = std::env::var("TOPICS_GATE_SLOTS").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| host.gate_slots().to_string());
    let mut command = Command::new(program);
    command
        .args(&argv[1..])
        .current_dir(&opts.cwd)
        .env("CI", "1")
        // Says Topics started it, to whoever finds it stopped and orphaned.
        .env("TOPICS_CHECK_RUN", "1")
        // `CI` alone would switch the gate semaphore off.
        .env("TOPICS_GATE_SLOTS", slots)
        .env("NO_COLOR", "1")
        .envs(opts.env.iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = pinned.filter(|p| !p.is_empty()) {
        command.env("PATH", path);
    }
    // A login shell of Git for Windows stays in the checkout only when told to.
    if cfg!(windows) {
        command.env("CHERE_INVOKING", "1");
    }
    detach(&mut command);
    command.spawn().map_err(|e| spawn_error(&e, program))
}

/// 128 plus the signal for a process that was killed.
fn exit_code(status: ExitStatus) -> i64 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + i64::from(signal);
        }
    }
    status.code().map_or(1, i64::from)
}

/// Waits for the check. On Unix the wait is ours, not Tokio's, to get the CPU
/// the whole tree used.
async fn reap(mut child: Child, job: Option<(u32, TrackedJob)>) -> std::io::Result<ExitStatus> {
    #[cfg(unix)]
    if let Some((pid, job)) = job {
        let (done, reaped) = tokio::sync::oneshot::channel();
        // A thread of its own: a check runs for minutes, and no runtime waits for it at its end.
        std::thread::spawn(move || {
            let _ = done.send(reap_tracked(pid, job));
        });
        return reaped.await.map_err(std::io::Error::other)?;
    }
    #[cfg(not(unix))]
    let _ = job;
    child.wait().await
}

/// Is the pid gone, or a zombie nobody reaped? A pid that cannot be asked counts as gone.
fn is_gone(host: &dyn ChecksHost, pid: i64) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only asks.
        let there = i32::try_from(pid).is_ok_and(|pid| unsafe { libc::kill(pid, 0) } == 0);
        !there || host.process_state(pid).is_some_and(|s| s.starts_with('Z'))
    }
    #[cfg(not(unix))]
    {
        let _ = (host, pid);
        false
    }
}

fn kill_group(group: i64) {
    #[cfg(unix)]
    if let Some(group) = i32::try_from(group).ok().filter(|g| *g > 1) {
        // SAFETY: a group of the check itself, never 0 or 1.
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    let _ = group;
}

/// What stderr said so far about the slot of the gate.
#[derive(Default)]
struct SlotWatch {
    queued_ms: Option<i64>,
    /// The token of the run and up to where its lines were read.
    run: Option<(String, usize)>,
    slowdown: Option<f64>,
    /// While the command is queued again: the pid of `slot.ts` and the stopped group.
    again: Option<(i64, i64)>,
}

impl SlotWatch {
    fn read(&mut self, host: &dyn ChecksHost, err: &str, deadline: &Deadline, entry: Option<&FreezableRun>, timeout_ms: i64) {
        let queued = |on: bool| {
            if let Some(entry) = entry {
                entry.set_queued(on);
            }
        };
        if self.queued_ms.is_none() {
            if let Some(ms) = host.parse_slot_acquired(err) {
                self.queued_ms = Some(ms);
                self.run = host.parse_slot_run(err);
                queued(false);
                // The cap starts here: the queue was not the command's time.
                deadline.change(|c| (c.queued, c.from) = (false, js::now_ms()));
            } else if !lock(&deadline.clock).queued && host.has_slot_waiting(err) {
                queued(true);
                deadline.change(|c| c.queued = true);
            }
        }
        while let Some((run, scan)) = &mut self.run {
            let rest = err.get(*scan..).unwrap_or("");
            if self.again.is_none() {
                let Some((end, pid, group)) = host.find_slot_queued_again(rest, run) else { break };
                *scan += end;
                self.again = Some((pid, group));
                queued(true);
                deadline.change(|c| (c.queued, c.queued_again_at) = (true, Some(js::now_ms())));
            } else {
                let Some(end) = host.find_slot_reacquired(rest, run) else { break };
                *scan += end;
                self.resume(deadline, entry);
            }
        }
        if self.slowdown.is_none() {
            if let Some(factor) = host.parse_gate_slowdown(err).filter(|f| *f > 1.0) {
                self.slowdown = Some(factor);
                deadline.change(|c| c.cap_ms = super::text::round(timeout_ms as f64 * factor));
            }
        }
    }

    fn resume(&mut self, deadline: &Deadline, entry: Option<&FreezableRun>) {
        self.again = None;
        if let Some(entry) = entry {
            entry.set_queued(false);
        }
        deadline.change(|c| {
            if let Some(at) = c.queued_again_at.take() {
                c.from += js::now_ms() - at;
            }
            c.queued = false;
        });
    }
}

async fn read_all(mut from: impl AsyncRead + Unpin) -> String {
    let mut bytes = Vec::new();
    let _ = from.read_to_end(&mut bytes).await;
    let (mut decoder, mut text) = (Utf8Stream::default(), String::new());
    decoder.push(&bytes, &mut text);
    decoder.finish(&mut text);
    text
}

async fn run_process(host: Arc<dyn ChecksHost>, check: &ReviewCheck, opts: &ExecOpts, started: i64) -> Result<CheckRun, String> {
    if opts.signal.as_ref().is_some_and(Cancel::is_cancelled) {
        return Err("cancelled before it started".into());
    }
    let mut child = spawn(&*host, check, opts)?;
    let pid = child.id();
    let (Some(stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else { return Err("no output to read".into()) };
    let deadline = Arc::new(Deadline {
        clock: Mutex::new(Clock { from: js::now_ms(), cap_ms: opts.timeout_ms, timed_out: false, queued: false, frozen_at: None, queued_again_at: None }),
        changed: Notify::new(),
    });

    let entry = pid.map(|pid| {
        let (frozen, thawed) = (deadline.clone(), deadline.clone());
        Arc::new(
            FreezableRun {
                id: format!("{}:{}:{pid}", opts.task_id.as_deref().unwrap_or("check"), check.name),
                pid,
                name: check.name.clone(),
                task_id: opts.task_id.clone(),
                started_at: started,
                round_started_at: opts.round_started_at,
                commit: opts.commit.clone(),
                ..FreezableRun::default()
            }
            .with_callbacks(
                move || frozen.change(|c| c.frozen_at = Some(js::now_ms())),
                move || {
                    thawed.change(|c| {
                        if let Some(at) = c.frozen_at.take() {
                            c.from += js::now_ms() - at;
                        }
                    })
                },
            ),
        )
    });
    if let Some(entry) = &entry {
        host.register_run(entry.clone());
    }
    let sampler = entry.clone().zip(opts.on_tree_kb.clone()).map(|(entry, report)| {
        let host = host.clone();
        let every = Duration::from_millis(opts.tree_sample_ms.unwrap_or(TREE_SAMPLE_MS).max(1));
        tokio::spawn(async move {
            let mut beat = tokio::time::interval(every);
            beat.tick().await;
            loop {
                beat.tick().await;
                let (read, entry, report) = (host.tree_footprint_kb(entry.pid), entry.clone(), report.clone());
                // A slow reading does not hold the next one, and may land after the command, as in Bun.
                tokio::spawn(async move {
                    if let Some(kb) = read.await.filter(|kb| *kb > 0.0) {
                        entry.set_tree_kb(kb);
                        report(kb);
                    }
                });
            }
        })
    });
    let _running = Running { host: host.clone(), entry: entry.clone(), sampler };

    let kill = || {
        if let Some(pid) = pid {
            tokio::spawn(host.kill_tree_and_group(pid));
        }
    };
    // Whose CPU this run is (`server_jobs`): the card's, or nobody's chat.
    let owner = opts.task_id.clone().map_or_else(|| JobOwner::Automation { name: check.name.clone() }, |task_id| JobOwner::Card { task_id });
    let job = pid.map(|pid| (pid, track_server_job(i64::from(pid), owner)));
    // Reaped as soon as it ends: a kill must not take a zombie for a live process.
    let exited = tokio::spawn(async move { reap(child, job).await });
    let out = tokio::spawn(read_all(stdout));

    let mut slot = SlotWatch::default();
    let (mut decoder, mut err) = (Utf8Stream::default(), String::new());
    let mut chunk = vec![0u8; 16 * 1024];
    let mut watch = tokio::time::interval(QUEUE_AGAIN_WATCH);
    let (mut over, mut aborted) = (false, false);
    let abort = opts.signal.clone().unwrap_or_default();
    // The deadline and the abort keep counting while the output is drained: only
    // the end of both pipes and of the process ends the command.
    let mut ending = Box::pin(async {
        let out = out.await.unwrap_or_default();
        (out, exited.await)
    });
    let mut open = true;
    let (out, status) = loop {
        tokio::select! {
            read = stderr.read(&mut chunk), if open => match read {
                Ok(n) if n > 0 => {
                    decoder.push(&chunk[..n], &mut err);
                    let queued_before = slot.again;
                    slot.read(&*host, &err, &deadline, entry.as_deref(), opts.timeout_ms);
                    if slot.again.is_some() && slot.again != queued_before {
                        watch.reset();
                    }
                }
                _ => {
                    open = false;
                    decoder.finish(&mut err);
                }
            },
            _ = deadline.over(), if !over => {
                over = true;
                kill();
            }
            _ = abort.cancelled(), if !aborted => {
                aborted = true;
                kill();
            }
            _ = watch.tick(), if slot.again.is_some() => {
                let Some((pid, group)) = slot.again else { continue };
                let asked = host.clone();
                // `slot.ts` died in its second queue: nobody will continue the command it stopped.
                if tokio::task::spawn_blocking(move || is_gone(&*asked, pid)).await.unwrap_or(false) {
                    kill_group(group);
                    slot.resume(&deadline, entry.as_deref());
                }
            }
            ended = &mut ending, if !open => break ended,
        }
    };
    let code = match status {
        Ok(Ok(status)) => exit_code(status),
        Ok(Err(error)) => return Err(error.to_string()),
        Err(error) => return Err(error.to_string()),
    };
    let timed_out = lock(&deadline.clock).timed_out;
    let said: Vec<&str> = [out.as_str(), err.as_str()].into_iter().filter(|s| !is_blank(s)).collect();
    let tail = Some(failure_tail(&said.join("\n"))).filter(|t| !t.is_empty());
    Ok(CheckRun {
        name: check.name.clone(),
        cmd: check.cmd.clone(),
        ok: !timed_out && code == 0,
        code: (!timed_out).then_some(code),
        ms: js::now_ms() - started,
        timed_out,
        not_measured: Some(code == host.not_measured_exit()),
        queued_ms: slot.queued_ms,
        slowdown: slot.slowdown,
        tail: tail.unwrap_or_else(|| if timed_out { "(nessun output prima del timeout)" } else { "(nessun output)" }.into()),
        ..CheckRun::default()
    })
}

#[cfg(test)]
mod shell_tests {
    use super::git_shell;

    #[test]
    fn the_shell_of_git_is_found_from_the_folder_git_runs_from() {
        let root = std::env::temp_dir().join(format!("git-shell-{}", std::process::id()));
        for dir in ["Git/cmd", "Git/bin", "Git/mingw64/bin", "other"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        for file in ["Git/cmd/git.exe", "Git/mingw64/bin/git.exe", "Git/bin/sh.exe"] {
            std::fs::write(root.join(file), "").unwrap();
        }
        let sh = Some(root.join("Git/bin/sh.exe"));
        assert_eq!(git_shell(&[root.join("other"), root.join("Git/cmd")]), sh);
        assert_eq!(git_shell(&[root.join("Git/mingw64/bin")]), sh);
        assert_eq!(git_shell(&[root.join("other")]), None);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
