//! `lib/command-process-groups.ts`: the process groups of running commands,
//! persisted beside the registry, and how each one is closed.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::js;

use crate::api::commands::{CommandProcessGroup, ProcessGroupIdentity, COMMAND_GROUP_CONFIRM_MS, COMMAND_GROUP_TERM_GRACE_MS};
use crate::ports::commands::Host;

const POLL: Duration = Duration::from_millis(100);

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `CommandProcessGroupHooks`.
pub trait GroupHooks {
    fn on_retiring(&self, _group: &CommandProcessGroup) {}
    fn on_settled(&self, _group: &CommandProcessGroup, _stopped: bool) {}
}

impl GroupHooks for () {}

type Pending = Arc<(Mutex<Option<bool>>, Condvar)>;

/// The registry file of the groups, in one state folder.
pub struct ProcessGroups {
    host: Arc<dyn Host>,
    dir: PathBuf,
    /// Bun is single threaded: here every read-then-write holds this.
    file: Mutex<()>,
    retiring: Mutex<HashMap<String, Pending>>,
}

fn settled(slot: &Pending) -> bool {
    let mut outcome = lock(&slot.0);
    loop {
        if let Some(stopped) = *outcome {
            return stopped;
        }
        outcome = slot.1.wait(outcome).unwrap_or_else(|p| p.into_inner());
    }
}

fn still(row: &CommandProcessGroup, retiring: &CommandProcessGroup) -> bool {
    same_group(row, retiring) && row.retiring_at == retiring.retiring_at
}

/// Publishes the outcome even when the closing thread panics.
struct Publish<'a> {
    groups: &'a ProcessGroups,
    id: String,
    slot: Pending,
    outcome: bool,
    armed: bool,
}

impl Publish<'_> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for Publish<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        lock(&self.groups.retiring).remove(&self.id);
        *lock(&self.slot.0) = Some(self.outcome);
        self.slot.1.notify_all();
    }
}

fn valid_group(row: &Value) -> Option<CommandProcessGroup> {
    let text = |k: &str| row.get(k).and_then(Value::as_str);
    let positive = |k: &str| row.get(k).and_then(Value::as_f64).filter(|n| n.fract() == 0.0 && *n > 0.0).map(|n| n as i64);
    let nullable = |k: &str| match row.get(k) {
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => Some(Some(s.clone())),
        _ => None,
    };
    let mut extra = row.as_object()?.clone();
    for key in ["processId", "ownerKey", "cardId", "topicId", "pgid", "leaderPid", "leaderStartTime", "startedAt", "retiringAt", "stopFailed"] {
        extra.shift_remove(key);
    }
    Some(CommandProcessGroup {
        process_id: text("processId")?.to_string(),
        owner_key: text("ownerKey")?.to_string(),
        card_id: nullable("cardId")?,
        topic_id: nullable("topicId")?,
        pgid: positive("pgid")?,
        leader_pid: positive("leaderPid")?,
        leader_start_time: text("leaderStartTime").filter(|s| !s.is_empty())?.to_string(),
        started_at: text("startedAt")?.to_string(),
        retiring_at: text("retiringAt").map(str::to_string),
        stop_failed: row.get("stopFailed").and_then(Value::as_bool),
        extra,
    })
}

fn same_group(a: &CommandProcessGroup, b: &CommandProcessGroup) -> bool {
    a.process_id == b.process_id
        && a.owner_key == b.owner_key
        && a.card_id == b.card_id
        && a.topic_id == b.topic_id
        && a.pgid == b.pgid
        && a.leader_pid == b.leader_pid
        && a.leader_start_time == b.leader_start_time
        && a.started_at == b.started_at
}

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `readProcessGroupIdentity`: `None` on Windows and for what cannot be read.
pub fn read_process_group_identity(pid: i64) -> Option<ProcessGroupIdentity> {
    if pid <= 0 || pid > i64::from(i32::MAX) {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let stat = String::from_utf8_lossy(&fs::read(format!("/proc/{pid}/stat")).ok()?).into_owned();
        let command_end = stat.rfind(')')?;
        let fields: Vec<&str> = stat.get(command_end + 1..)?.split_whitespace().collect();
        let process_id: i64 = stat.get(..stat.find(' ')?)?.parse().ok()?;
        let pgid: i64 = fields.get(2)?.parse().ok()?;
        let start_time = fields.get(19)?.to_string();
        (process_id == pid).then_some(ProcessGroupIdentity { pid, pgid, start_time })
    }
    #[cfg(target_os = "macos")]
    {
        // PROC_PIDTBSDINFO: a 136 byte record, read by offset as Bun does.
        const SIZE: usize = 136;
        extern "C" {
            fn proc_pidinfo(pid: i32, flavor: i32, arg: u64, buffer: *mut u8, size: i32) -> i32;
        }
        let mut info = [0u8; SIZE];
        // SAFETY: the buffer is `SIZE` bytes long and that is what the call is told.
        let size = unsafe { proc_pidinfo(pid as i32, 3, 0, info.as_mut_ptr(), SIZE as i32) };
        let u32_at = |at: usize| info.get(at..at + 4).and_then(|b| b.try_into().ok()).map(u32::from_le_bytes);
        let u64_at = |at: usize| info.get(at..at + 8).and_then(|b| b.try_into().ok()).map(u64::from_le_bytes);
        if size < SIZE as i32 || i64::from(u32_at(12)?) != pid {
            return None;
        }
        let pgid = i64::from(u32_at(100)?);
        let start_time = format!("{}:{}", u64_at(120)?, u64_at(128)?);
        (pgid > 0 && start_time != "0:0").then_some(ProcessGroupIdentity { pid, pgid, start_time })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        None
    }
}

/// Signal to a whole group. `Ok` or the OS error.
pub(crate) fn signal_group(pgid: i64, signal: i32) -> io::Result<()> {
    #[cfg(unix)]
    {
        // Never 0 or 1: `kill(-0)` and `kill(-1)` reach far more than a group.
        if pgid <= 1 || pgid > i64::from(i32::MAX) {
            return Err(io::Error::from_raw_os_error(libc::ESRCH));
        }
        // SAFETY: a plain system call with no pointers.
        if unsafe { libc::kill(-(pgid as libc::pid_t), signal) } == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (pgid, signal);
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}

#[cfg(unix)]
pub(crate) const SIGTERM: i32 = libc::SIGTERM;
#[cfg(unix)]
pub(crate) const SIGKILL: i32 = libc::SIGKILL;
#[cfg(unix)]
pub(crate) const SIGHUP: i32 = libc::SIGHUP;
#[cfg(not(unix))]
pub(crate) const SIGTERM: i32 = 15;
#[cfg(not(unix))]
pub(crate) const SIGKILL: i32 = 9;
#[cfg(not(unix))]
pub(crate) const SIGHUP: i32 = 1;

fn gone(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

/// `processGroupAlive`.
pub fn process_group_alive(pgid: i64) -> bool {
    if cfg!(windows) || pgid <= 0 {
        return false;
    }
    match signal_group(pgid, 0) {
        Ok(()) => true,
        Err(error) => !gone(&error),
    }
}

/// `processGroupIdentityMatches`.
pub fn process_group_identity_matches(identity: &ProcessGroupIdentity) -> bool {
    read_process_group_identity(identity.pid).is_some_and(|live| &live == identity)
}

fn leader_is_zombie(pid: i64) -> bool {
    let mut ps = std::process::Command::new("ps");
    ps.args(["-o", "stat=", "-p", &pid.to_string()]);
    super::persist::output_within(ps, Duration::from_secs(2)).is_some_and(|out| out.trim().starts_with('Z'))
}

/// `captureProcessGroup`: the identity of the leader just spawned.
pub fn capture_process_group(pid: i64) -> Result<Option<ProcessGroupIdentity>, String> {
    if cfg!(windows) {
        return Ok(None);
    }
    let Some(identity) = read_process_group_identity(pid) else {
        if process_group_alive(pid) && !leader_is_zombie(pid) {
            return Err(format!("could not verify process group for pid {pid}"));
        }
        return Ok(None);
    };
    if identity.pgid != pid {
        return Err(format!("pid {pid} did not start its own process group"));
    }
    Ok(Some(identity))
}

fn wait_for_group_exit(pgid: i64, timeout_ms: u64) -> bool {
    let until = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if !process_group_alive(pgid) {
            return true;
        }
        std::thread::sleep(POLL);
        if Instant::now() >= until {
            return !process_group_alive(pgid);
        }
    }
}

pub(super) fn identity_matches(group: &CommandProcessGroup) -> bool {
    process_group_identity_matches(&ProcessGroupIdentity { pid: group.leader_pid, pgid: group.pgid, start_time: group.leader_start_time.clone() })
}

fn stop_failed(group: &CommandProcessGroup) -> CommandProcessGroup {
    CommandProcessGroup { stop_failed: Some(true), retiring_at: None, ..group.clone() }
}

impl ProcessGroups {
    /// `state_dir`: the `.state` folder Bun keeps the registry in.
    pub fn new(host: Arc<dyn Host>, state_dir: PathBuf) -> Self {
        Self { host, dir: state_dir, file: Mutex::new(()), retiring: Mutex::new(HashMap::new()) }
    }

    pub fn state_dir(&self) -> &Path {
        &self.dir
    }

    fn path(&self) -> PathBuf {
        self.dir.join("command-process-groups.json")
    }

    /// `commandProcessGroupStopPath`: the file the wrapper checks before starting.
    pub fn stop_path(&self, process_id: &str) -> PathBuf {
        self.dir.join(format!("command-process-group-{}.stop", encode_component(process_id)))
    }

    /// `markGroupStopping`.
    pub fn mark_stopping(&self, process_id: &str) {
        if let Err(error) = fs::write(self.stop_path(process_id), "") {
            eprintln!("[CommandProcessGroups] writing the stop marker of {process_id} failed, the stop may leave orphans: {error}");
        }
    }

    fn clear_stopping(&self, process_id: &str) {
        match fs::remove_file(self.stop_path(process_id)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => eprintln!("[command-process-groups] could not clear stop marker for {process_id}: {error}"),
        }
    }

    fn read(&self) -> Vec<CommandProcessGroup> {
        let file = self.host.read_json_state_file(&self.path(), "command-process-groups");
        file.as_ref().and_then(|f| f.get("groups")).and_then(Value::as_array).map(|rows| rows.iter().filter_map(valid_group).collect()).unwrap_or_default()
    }

    fn write(&self, groups: &[CommandProcessGroup]) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        self.host.write_file_atomic(&self.path(), &js::stringify(&json!({ "groups": groups })))
    }

    /// `registerCommandProcessGroup`.
    pub fn register(&self, group: CommandProcessGroup) -> Result<(), String> {
        if cfg!(windows) {
            return Ok(());
        }
        let valid = group.pgid > 0 && group.leader_pid > 0 && !group.leader_start_time.is_empty();
        if !valid || group.pgid != group.leader_pid {
            return Err("invalid command process group".into());
        }
        let _file = lock(&self.file);
        let mut groups = self.read();
        groups.retain(|row| row.process_id != group.process_id);
        groups.push(group);
        self.write(&groups).map_err(|e| e.to_string())
    }

    /// `listCommandProcessGroups`.
    pub fn list(&self) -> Vec<CommandProcessGroup> {
        if cfg!(windows) {
            return Vec::new();
        }
        self.read()
    }

    /// `commandProcessGroup`.
    pub fn get(&self, process_id: &str) -> Option<CommandProcessGroup> {
        self.list().into_iter().find(|row| row.process_id == process_id)
    }

    /// `forgetCommandProcessGroup`.
    pub fn forget(&self, process_id: &str) {
        if cfg!(windows) {
            return;
        }
        let _file = lock(&self.file);
        let mut groups = self.read();
        groups.retain(|row| row.process_id != process_id);
        if let Err(error) = self.write(&groups) {
            eprintln!("[command-process-groups] could not forget {process_id}: {error}");
        }
        self.clear_stopping(process_id);
    }

    /// `forgetCommandProcessGroupIfGone`.
    pub fn forget_if_gone(&self, process_id: &str) -> bool {
        match self.get(process_id) {
            Some(group) if !process_group_alive(group.pgid) => {
                self.forget(process_id);
                true
            }
            _ => false,
        }
    }

    /// Replaces (or with `None` removes) the entry that still is `expected`.
    fn replace(&self, expected: &CommandProcessGroup, next: Option<CommandProcessGroup>) -> bool {
        let _file = lock(&self.file);
        let mut groups = self.read();
        let Some(index) = groups.iter().position(|row| row.process_id == expected.process_id && same_group(row, expected)) else { return false };
        let removed = next.is_none();
        match next {
            Some(next) => groups[index] = next,
            None => {
                groups.remove(index);
            }
        }
        if let Err(error) = self.write(&groups) {
            eprintln!("[command-process-groups] could not write {}: {error}", expected.process_id);
            return false;
        }
        if removed {
            self.clear_stopping(&expected.process_id);
        }
        true
    }

    fn fail(&self, at: &CommandProcessGroup, hooks: &dyn GroupHooks) -> bool {
        let failed = stop_failed(at);
        self.replace(at, Some(failed.clone()));
        hooks.on_settled(&failed, false);
        false
    }

    fn done(&self, at: &CommandProcessGroup, hooks: &dyn GroupHooks) -> bool {
        self.replace(at, None);
        hooks.on_settled(at, true);
        true
    }

    /// Everything `closeCommandProcessGroup` does before its first wait: the
    /// entry is marked, the hooks told and TERM sent. `Ok` is already settled.
    #[allow(clippy::result_large_err)] // `Err` hands the row back, not a failure.
    fn begin(&self, expected: &CommandProcessGroup, hooks: &dyn GroupHooks) -> Result<bool, CommandProcessGroup> {
        if cfg!(windows) {
            return Ok(false);
        }
        let Some(registered) = self.read().into_iter().find(|row| row.process_id == expected.process_id && same_group(row, expected)) else { return Ok(false) };
        if !process_group_alive(registered.pgid) {
            return Ok(self.done(&registered, hooks));
        }
        if !identity_matches(&registered) {
            return Ok(self.fail(&registered, hooks));
        }

        let mut nonce = [0u8; 16];
        if getrandom::fill(&mut nonce).is_err() {
            return Ok(false);
        }
        let retiring_at = format!("{}-{}", js::now_ms(), nonce.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let retiring = CommandProcessGroup { retiring_at: Some(retiring_at), stop_failed: Some(false), ..registered.clone() };
        if !self.replace(&registered, Some(retiring.clone())) {
            return Ok(false);
        }
        hooks.on_retiring(&retiring);
        let Some(before_term) = self.find(&retiring.process_id).filter(|row| still(row, &retiring)) else {
            let stopped = !process_group_alive(retiring.pgid);
            hooks.on_settled(&retiring, stopped);
            return Ok(stopped);
        };
        if !process_group_alive(before_term.pgid) {
            return Ok(self.done(&before_term, hooks));
        }
        if !identity_matches(&before_term) {
            return Ok(self.fail(&before_term, hooks));
        }
        self.mark_stopping(&retiring.process_id);
        if let Err(error) = signal_group(retiring.pgid, SIGTERM) {
            if !gone(&error) {
                return Ok(self.fail(&retiring, hooks));
            }
        }
        Err(retiring)
    }

    /// The waits of a close: TERM's grace, then SIGKILL and its confirmation.
    fn finish(&self, retiring: &CommandProcessGroup, hooks: &dyn GroupHooks) -> bool {
        if wait_for_group_exit(retiring.pgid, COMMAND_GROUP_TERM_GRACE_MS) {
            return self.done(retiring, hooks);
        }
        // Read the same file again and match the original entry before SIGKILL.
        let Some(current) = self.find(&retiring.process_id).filter(|row| still(row, retiring)) else { return false };
        if !process_group_alive(current.pgid) {
            return self.done(&current, hooks);
        }
        if !identity_matches(&current) {
            return self.fail(&current, hooks);
        }
        if let Err(error) = signal_group(current.pgid, SIGKILL) {
            if !gone(&error) {
                return self.fail(&current, hooks);
            }
        }
        if wait_for_group_exit(current.pgid, COMMAND_GROUP_CONFIRM_MS) {
            self.done(&current, hooks)
        } else {
            self.fail(&current, hooks)
        }
    }

    fn find(&self, process_id: &str) -> Option<CommandProcessGroup> {
        self.read().into_iter().find(|row| row.process_id == process_id)
    }

    /// The one in flight for this process, or a new slot that is mine to settle.
    fn claim(&self, process_id: &str) -> (Pending, bool) {
        let mut retiring = lock(&self.retiring);
        if let Some(existing) = retiring.get(process_id) {
            return (existing.clone(), false);
        }
        let slot: Pending = Arc::default();
        retiring.insert(process_id.to_string(), slot.clone());
        (slot, true)
    }

    /// `closeCommandProcessGroup`. Blocks until the group is settled (up to the
    /// grace); a second caller for the same process waits for the first.
    pub fn close(&self, expected: &CommandProcessGroup, hooks: &dyn GroupHooks) -> bool {
        let (slot, mine) = self.claim(&expected.process_id);
        if !mine {
            return settled(&slot);
        }
        let mut publish = Publish { groups: self, id: expected.process_id.clone(), slot, outcome: false, armed: true };
        publish.outcome = match self.begin(expected, hooks) {
            Ok(stopped) => stopped,
            Err(retiring) => self.finish(&retiring, hooks),
        };
        publish.outcome
    }

    /// The same close with the waits on their own thread: TERM is already sent
    /// (and `on_retiring` told) when this returns, as with Bun's promise.
    pub fn close_in_background<H: GroupHooks + Send + 'static>(self: &Arc<Self>, expected: &CommandProcessGroup, hooks: H) -> std::thread::JoinHandle<bool> {
        let (slot, mine) = self.claim(&expected.process_id);
        if !mine {
            return std::thread::spawn(move || settled(&slot));
        }
        let groups = self.clone();
        let id = expected.process_id.clone();
        let begun = {
            let mut publish = Publish { groups: self, id: id.clone(), slot: slot.clone(), outcome: false, armed: true };
            match self.begin(expected, &hooks) {
                Ok(stopped) => {
                    publish.outcome = stopped;
                    Ok(stopped)
                }
                Err(retiring) => {
                    // Still in flight: the thread publishes the outcome.
                    publish.disarm();
                    Err(retiring)
                }
            }
        };
        std::thread::spawn(move || match begun {
            Ok(stopped) => stopped,
            Err(retiring) => {
                let mut publish = Publish { groups: &groups, id, slot, outcome: false, armed: true };
                publish.outcome = groups.finish(&retiring, &hooks);
                publish.outcome
            }
        })
    }

    /// `closeCommandProcessGroups`: every matching group, all at once.
    pub fn close_matching(&self, matches: impl Fn(&CommandProcessGroup) -> bool, hooks: &(dyn GroupHooks + Sync)) -> Vec<bool> {
        let groups: Vec<_> = self.list().into_iter().filter(|g| matches(g)).collect();
        std::thread::scope(|scope| {
            let threads: Vec<_> = groups.iter().map(|group| scope.spawn(move || self.close(group, hooks))).collect();
            threads.into_iter().map(|t| t.join().unwrap_or(false)).collect()
        })
    }

    /// `reconcileClosedCardProcessGroups`.
    pub fn reconcile_closed_cards(&self, card_is_closed: impl Fn(&str) -> bool, hooks: &(dyn GroupHooks + Sync)) -> Vec<bool> {
        self.close_matching(|group| group.card_id.as_deref().is_some_and(|c| !c.is_empty() && card_is_closed(c)), hooks)
    }
}
