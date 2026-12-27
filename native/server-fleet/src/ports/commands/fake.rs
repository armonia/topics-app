//! A host for tests and for the parity driver. Files, buffers and tails behave
//! like Bun's on plain text; everything about chats and boards is recorded.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;

use super::{ExitWake, Host, LogBuffer, StdoutTarget, Tail, WakeRequest};
use crate::api::commands::{CommandProcessGroup, ScriptProcess};

#[derive(Default)]
pub struct FakeState {
    pub frames: Vec<Value>,
    pub wakes: Vec<WakeRequest>,
    pub pushed: Vec<(String, Option<String>)>,
    pub closed_runs: Vec<String>,
    pub tree_kills: Vec<u32>,
    pub watched: HashSet<String>,
    pub delivered: HashSet<String>,
    pub parents: HashMap<String, String>,
    pub listening: HashMap<String, Vec<Value>>,
    pub max_minutes: u64,
    pub ports: Vec<(u16, u32)>,
}

#[derive(Default)]
pub struct FakeHost {
    pub state: Mutex<FakeState>,
}

impl FakeHost {
    pub fn state(&self) -> MutexGuard<'_, FakeState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

struct FileTail {
    path: PathBuf,
    offset: u64,
}

impl Tail for FileTail {
    fn path(&self) -> &Path {
        &self.path
    }
    fn offset(&self) -> u64 {
        self.offset
    }
    fn read(&mut self) -> (String, u64) {
        const MAX: u64 = 1024 * 1024;
        let Ok(mut file) = fs::File::open(&self.path) else { return (String::new(), 0) };
        let Ok(size) = file.metadata().map(|m| m.len()) else { return (String::new(), 0) };
        if size < self.offset {
            self.offset = 0;
        }
        let skipped = (size - self.offset).saturating_sub(MAX);
        let from = self.offset + skipped;
        let mut bytes = Vec::new();
        if file.seek(SeekFrom::Start(from)).is_err() || file.take(size - from).read_to_end(&mut bytes).is_err() {
            return (String::new(), 0);
        }
        self.offset = from + bytes.len() as u64;
        (String::from_utf8_lossy(&bytes).into_owned(), skipped)
    }
    fn shrink(&mut self, keep: u64) {
        let Ok(bytes) = fs::read(&self.path) else { return };
        let tail = &bytes[bytes.len().saturating_sub(keep as usize)..];
        if fs::File::create(&self.path).and_then(|mut f| f.write_all(tail)).is_ok() {
            self.offset = tail.len() as u64;
        }
    }
}

fn units(text: &str) -> u64 {
    text.encode_utf16().count() as u64
}

impl Host for FakeHost {
    fn write_file_atomic(&self, path: &Path, data: &str) -> io::Result<()> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut tmp = path.as_os_str().to_owned();
        tmp.push(format!(".tmp.{}.{n}", std::process::id()));
        fs::write(&tmp, data)?;
        fs::rename(&tmp, path)
    }
    fn read_json_state_file(&self, path: &Path, _label: &str) -> Option<Value> {
        serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
    }
    fn append_to_log_buffer(&self, buffer: &mut LogBuffer, text: &str, max_bytes: u64, whole: bool) {
        let chunk = format!("{}{text}", buffer.pending_line);
        let mut lines: Vec<String> = chunk.split('\n').map(str::to_string).collect();
        buffer.pending_line = lines.pop().unwrap_or_default();
        if whole && !buffer.pending_line.is_empty() {
            lines.push(std::mem::take(&mut buffer.pending_line));
        }
        for line in lines {
            buffer.output_bytes += units(&line);
            buffer.output.push(line);
        }
        while buffer.output_bytes > max_bytes && buffer.output.len() > 1 {
            let gone = buffer.output.remove(0);
            buffer.output_bytes = buffer.output_bytes.saturating_sub(units(&gone));
            buffer.dropped_lines += 1;
        }
    }
    fn flush_log_buffer(&self, buffer: &mut LogBuffer) {
        if !buffer.pending_line.is_empty() {
            let line = std::mem::take(&mut buffer.pending_line);
            buffer.output_bytes += units(&line);
            buffer.output.push(line);
        }
    }
    fn open_tail(&self, path: &Path, offset: u64) -> Box<dyn Tail> {
        Box::new(FileTail { path: path.to_path_buf(), offset })
    }
    fn read_file_end(&self, path: &Path, max: u64) -> Option<(String, u64)> {
        let bytes = fs::read(path).ok()?;
        let tail = &bytes[bytes.len().saturating_sub(max as usize)..];
        Some((String::from_utf8_lossy(tail).into_owned(), bytes.len() as u64))
    }
    fn strip_ansi(&self, line: &str) -> String {
        let mut out = String::new();
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\u{1b}' && chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            } else {
                out.push(c);
            }
        }
        out
    }

    fn is_pid_alive(&self, pid: u32) -> bool {
        #[cfg(unix)]
        {
            // A zombie answers signal 0 but is not alive.
            if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
                return !stat.rsplit(')').next().is_some_and(|rest| rest.trim_start().starts_with('Z'));
            }
            pid > 0 && unsafe { libc::kill(pid as libc::pid_t, 0) } == 0
        }
        #[cfg(windows)]
        {
            crate::api::processes::is_pid_alive(pid)
        }
    }
    fn watch_exit(&self, pid: u32, gone: Box<dyn FnOnce() + Send>) {
        let probe = FakeHost::default();
        std::thread::spawn(move || {
            while probe.is_pid_alive(pid) {
                std::thread::sleep(Duration::from_millis(100));
            }
            gone();
        });
    }
    fn kill_process_tree(&self, pid: u32, _grace_ms: u64, group: bool) {
        self.state().tree_kills.push(pid);
        #[cfg(unix)]
        if pid > 1 {
            let target = if group { -(pid as libc::pid_t) } else { pid as libc::pid_t };
            unsafe { libc::kill(target, libc::SIGKILL) };
        }
        #[cfg(not(unix))]
        let _ = group;
    }
    fn descendant_pids(&self, pid: u32) -> HashSet<u32> {
        HashSet::from([pid])
    }
    fn listening_ports(&self) -> Vec<(u16, u32)> {
        self.state().ports.clone()
    }
    fn is_watched_by_session(&self, process_id: &str, _session_key: &str) -> bool {
        self.state().watched.contains(process_id)
    }
    fn wake_owed_at_exit(&self, exit: ExitWake<'_>) -> bool {
        exit.wake && exit.topic_id.is_some() && !exit.stopped && !exit.watched_by_session
    }
    fn wake_tail_lines(&self) -> usize {
        20
    }
    fn request_exit_wake(&self, request: WakeRequest) {
        self.state().wakes.push(request);
    }
    fn wake_delivered(&self, _session_key: &str, process_id: &str) -> bool {
        self.state().delivered.contains(process_id)
    }

    fn command_env(&self, extra: Vec<(String, String)>) -> HashMap<String, String> {
        let mut env: HashMap<String, String> = ["PATH", "HOME", "TMPDIR", "LANG"].iter().filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?))).collect();
        env.extend(extra);
        env
    }
    fn apply_job_quota(&self, _session_key: &str, _env: &mut HashMap<String, String>) {}
    fn replaceable_parent_session(&self, session_key: &str) -> Option<String> {
        self.state().parents.get(session_key).cloned()
    }
    fn command_label(&self, command: &str, description: Option<&str>) -> String {
        match description.map(str::trim).filter(|d| !d.is_empty()) {
            Some(d) => d.to_string(),
            None => command.lines().next().unwrap_or("").trim().chars().take(60).collect(),
        }
    }
    fn stdout_target_of(&self, _command: &str, _cwd: &str) -> Option<StdoutTarget> {
        None
    }
    fn command_max_minutes(&self) -> u64 {
        self.state().max_minutes
    }
    fn topic_id_of_subject(&self, subject: &str) -> Option<String> {
        subject.strip_prefix("topic:").map(str::to_string)
    }
    fn is_topics_spawned(&self, source: Option<&str>) -> bool {
        matches!(source, None | Some("script") | Some("command"))
    }
    fn job_group_is_dead(&self, group: Option<&CommandProcessGroup>) -> bool {
        group.is_none()
    }
    fn close_registry_run(&self, row: &ScriptProcess) {
        self.state().closed_runs.push(row.process_id.clone());
    }
    fn note_run_alive(&self, _process_id: &str) {}
    fn listen_of(&self, process_id: &str) -> Option<Vec<Value>> {
        self.state().listening.get(process_id).cloned()
    }
    fn forget_service(&self, _process_id: &str) {}
    fn kick_services(&self) {}
    fn push_background_changed(&self, session_key: &str, topic_id: Option<&str>) {
        self.state().pushed.push((session_key.to_string(), topic_id.map(str::to_string)));
    }
    fn publish(&self, frame: Value) {
        self.state().frames.push(frame);
    }
}
