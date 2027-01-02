//! `scripts/lib/bridge/server-jobs.ts`: what the server itself starts, and for whom.
//!
//! A command the server spawns (a chat's `bash`, a card's pre-review check, a
//! hook) is a child of the server: without this register its CPU reads as the
//! engine's, and once it has ended nothing names it at all. A spawner says whose
//! the process is while it runs, and how much CPU it used when it ends. The
//! register is process-wide, as the module state of Bun.

use std::sync::{Mutex, MutexGuard, PoisonError};

use indexmap::IndexMap;

use crate::js::now_ms;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobOwner {
    Chat { session_key: String },
    Card { task_id: String },
    /// Work of nobody's chat: a hook, a scheduled delivery, a sweep.
    Automation { name: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ServerJob {
    pub pid: i64,
    pub owner: JobOwner,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EndedJob {
    pub pid: i64,
    pub owner: JobOwner,
    /// The process that reaped it: its children counter holds this CPU.
    pub reaper: i64,
    /// User plus system time of the whole tree it waited for; `None` when only the reaper's counter has it.
    pub cpu_seconds: Option<f64>,
    pub started_at: i64,
    pub at: i64,
}

/// Longer than the widest window the tree measures over.
const KEEP_MS: i64 = 120_000;

#[derive(Default)]
struct Register {
    live: IndexMap<i64, JobOwner>,
    ended: Vec<EndedJob>,
}

static REGISTER: std::sync::LazyLock<Mutex<Register>> = std::sync::LazyLock::new(Mutex::default);

fn register() -> MutexGuard<'static, Register> {
    REGISTER.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The session-consumption key a job is billed to.
pub fn unit_key_of(owner: &JobOwner) -> String {
    match owner {
        JobOwner::Chat { session_key } => session_key.clone(),
        JobOwner::Card { task_id } => format!("card:{task_id}"),
        JobOwner::Automation { name } => format!("automation:{name}"),
    }
}

pub fn record_ended_job(job: EndedJob) {
    let mut register = register();
    register.ended.retain(|e| job.at - e.at < KEEP_MS);
    register.ended.push(job);
}

pub fn list_ended_jobs() -> Vec<EndedJob> {
    register().ended.clone()
}

pub fn list_server_jobs() -> Vec<ServerJob> {
    register().live.iter().map(|(pid, owner)| ServerJob { pid: *pid, owner: owner.clone() }).collect()
}

/// A process that is running for somebody; [`TrackedJob::end`] or a drop takes it off.
pub struct TrackedJob {
    pid: i64,
    owner: JobOwner,
    started_at: i64,
}

/// Call when the process starts.
pub fn track_server_job(pid: i64, owner: JobOwner) -> TrackedJob {
    register().live.insert(pid, owner.clone());
    TrackedJob { pid, owner, started_at: now_ms() }
}

impl TrackedJob {
    /// The process is gone; with its CPU seconds where the wait gave them.
    pub fn end(self, cpu_seconds: Option<f64>) {
        if let Some(cpu_seconds) = cpu_seconds.filter(|s| *s > 0.0) {
            record_ended_job(EndedJob {
                pid: self.pid,
                owner: self.owner.clone(),
                reaper: i64::from(std::process::id()),
                cpu_seconds: Some(cpu_seconds),
                started_at: self.started_at,
                at: now_ms(),
            });
        }
    }
}

impl Drop for TrackedJob {
    fn drop(&mut self) {
        register().live.shift_remove(&self.pid);
    }
}

/// Waits for a child and reaps it, with the CPU seconds of the whole tree it
/// waited for (`resourceUsage()` of an exited `Bun.spawn`). Blocking. Whoever
/// calls this must not wait on the child again.
#[cfg(unix)]
pub fn wait_with_cpu(pid: u32) -> std::io::Result<(std::process::ExitStatus, f64)> {
    use std::os::unix::process::ExitStatusExt;
    let pid = libc::pid_t::try_from(pid).map_err(std::io::Error::other)?;
    loop {
        let mut status = 0;
        // SAFETY: wait4 fills the status and the struct it is given.
        let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
        // SAFETY: as above, on a child of this process.
        if unsafe { libc::wait4(pid, &mut status, 0, &mut usage) } == pid {
            let seconds = |t: libc::timeval| t.tv_sec as f64 + t.tv_usec as f64 / 1e6;
            return Ok((std::process::ExitStatus::from_raw(status), seconds(usage.ru_utime) + seconds(usage.ru_stime)));
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// Waits for a spawned child and takes it off the register with the CPU it
/// used. Blocking; the caller must not wait on the child again.
pub fn reap_tracked(pid: u32, job: TrackedJob) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(unix)]
    {
        let (status, cpu) = wait_with_cpu(pid)?;
        job.end(Some(cpu));
        Ok(status)
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, job);
        Err(std::io::ErrorKind::Unsupported.into())
    }
}

/// No process holds this pid: one that only refuses its counters is still there.
pub fn is_gone(pid: i64) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only asks.
        libc::pid_t::try_from(pid).is_ok_and(|pid| unsafe { libc::kill(pid, 0) } == -1)
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// Test seam: the register is process-wide, a test is not.
pub fn reset_server_jobs() {
    *register() = Register::default();
}
