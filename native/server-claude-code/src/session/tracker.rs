//! `lib/claude-session-tracker.ts`: hooks and transcript in, rows and
//! `session:state` frames out.
//!
//! One lock stands for Bun's single thread, released while a tail is read. Timers and the reattach's catch-up
//! read go through [`Scheduler`], so a test runs them when it chooses.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::{js, Db, Events};

use super::jsval;
use super::repo::Repo;
use super::state::*;
use crate::api::{Error, IngestResult, Phase, SessionState, SessionTracker};
use crate::ports::session::*;

/// Where the frames go.
pub trait Frames: Send + Sync {
    fn publish(&self, frame: Value);
}

impl Frames for Events {
    fn publish(&self, frame: Value) {
        Events::publish(self, frame)
    }
}

pub type Job = Box<dyn FnOnce() + Send>;

/// Neither method may run the job before returning.
pub trait Scheduler: Send + Sync {
    /// `setTimeout`.
    fn defer(&self, delay_ms: u64, job: Job);
    /// A read that goes on after the caller returns.
    fn background(&self, job: Job);
}

pub struct TokioScheduler(pub Handle);

impl Scheduler for TokioScheduler {
    fn defer(&self, delay_ms: u64, job: Job) {
        self.0.spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            job();
        });
    }

    fn background(&self, job: Job) {
        self.0.spawn_blocking(job);
    }
}

#[derive(Debug, Clone)]
pub struct Options {
    pub dedup_window_ms: i64,
    pub rate_limit_per_sec: u64,
    pub coalesce_window_ms: u64,
    pub reaper: ReaperConfig,
    pub home_dir: String,
    pub fork_stale_ms: i64,
    pub fork_scan_cooldown_ms: i64,
}

impl Options {
    pub fn new(home_dir: impl Into<String>) -> Self {
        Self {
            dedup_window_ms: 100,
            rate_limit_per_sec: 50,
            coalesce_window_ms: 50,
            reaper: ReaperConfig::default(),
            home_dir: home_dir.into(),
            fork_stale_ms: 8_000,
            fork_scan_cooldown_ms: 10_000,
        }
    }
}

pub struct Deps {
    pub db: Db,
    pub runtime: Handle,
    pub frames: Arc<dyn Frames>,
    pub scheduler: Arc<dyn Scheduler>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub attention: Arc<dyn Attention>,
    pub hooks: Arc<dyn HookOrdering>,
    pub transcripts: Arc<dyn Transcripts>,
    pub host: Arc<dyn Host>,
    /// Absent: the import sweep does nothing.
    pub import_sink: Option<Arc<dyn ImportSink>>,
}

#[derive(Default)]
struct Held {
    lines: Vec<String>,
    readers: u32,
}

#[derive(Default)]
struct ForkWatch {
    last_scan_at: i64,
    rejected: HashMap<String, f64>,
}

struct Memory {
    /// Chats with an armed watch: `monitorArmed` has no column.
    armed: HashSet<String>,
    dedup: HashMap<String, i64>,
    rate: HashMap<String, (i64, u64)>,
    pending: HashMap<String, SessionState>,
    /// Topic-less terminal sessions, in registration order.
    terminal: Vec<SessionState>,
    held: HashMap<String, Held>,
    ends: Box<dyn TranscriptEnds>,
    fork: HashMap<String, ForkWatch>,
    order: Box<dyn HookOrder>,
}

impl Memory {
    fn terminal_get(&self, sid: &str) -> Option<&SessionState> {
        self.terminal.iter().find(|s| s.claude_session_id == sid)
    }

    fn terminal_set(&mut self, state: SessionState) {
        match self.terminal.iter_mut().find(|s| s.claude_session_id == state.claude_session_id) {
            Some(slot) => *slot = state,
            None => self.terminal.push(state),
        }
    }
}

struct Inner {
    repo: Repo,
    options: Options,
    deps: Deps,
    memory: Mutex<Memory>,
    /// Emptied maps the attention store reported, not yet handed to `ends`.
    emptied: Arc<Mutex<Vec<(String, i64)>>>,
    catch_ups: (Mutex<usize>, Condvar),
    /// Guards the import cursor against a turn ending on another thread, without
    /// waiting for a sweep in progress elsewhere.
    cursor: Mutex<()>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// What a commit did.
struct Committed {
    changed: bool,
    state: SessionState,
}

fn file_size(path: &str) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// `statSync(path).mtimeMs`.
fn mtime_ms(path: &str) -> Option<f64> {
    let t = std::fs::metadata(path).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(t.as_secs() as f64 * 1e3 + f64::from(t.subsec_nanos()) / 1e6)
}

/// `ClaudeSessionState` as Bun puts it on the wire: a row carries `importOffset: null`.
pub fn frame_state(state: &SessionState) -> Value {
    let mut v = serde_json::to_value(state).unwrap_or(Value::Null);
    if let (Some(map), true) = (v.as_object_mut(), state.session_key.is_some() && state.import_offset.is_none()) {
        map.insert("importOffset".into(), Value::Null);
    }
    v
}

fn logged<T: Default>(what: &str, r: Result<T, Error>) -> T {
    r.unwrap_or_else(|e| {
        eprintln!("[claude-session-tracker] {what}: {e}");
        T::default()
    })
}

impl Inner {
    fn subject_of(&self, s: &SessionState) -> Option<String> {
        self.deps.host.attention_subject(s.session_key.as_deref(), &s.claude_session_id)
    }

    fn counting(&self, subject: &str) -> u64 {
        self.deps.attention.counting_tasks(subject)
    }

    fn flush_emptied(&self, m: &mut Memory) {
        for (subject, at) in std::mem::take(&mut *lock(&self.emptied)) {
            m.ends.emptied(&subject, at);
        }
    }

    fn drained(&self, m: &mut Memory, subject: &str, t: i64) -> bool {
        self.flush_emptied(m);
        m.ends.drained(subject, t)
    }

    fn settled(&self, m: &mut Memory, subject: &str, s: &SessionState, t: i64) -> Option<SessionState> {
        let counting = self.counting(subject);
        let drained = self.drained(m, subject, t);
        settle_watching(s, counting, drained, t)
    }

    fn with_wait(&self, m: &Memory, mut s: SessionState) -> SessionState {
        if s.session_key.as_deref().is_some_and(|k| m.armed.contains(k)) {
            s.monitor_armed = Some(true);
        }
        s
    }

    fn schedule_broadcast(self: &Arc<Self>, m: &mut Memory, state: &SessionState) {
        let key = state.session_key.clone().unwrap_or_else(|| format!("csid:{}", state.claude_session_id));
        if m.pending.insert(key.clone(), state.clone()).is_some() {
            return;
        }
        let inner = Arc::clone(self);
        self.deps.scheduler.defer(
            self.options.coalesce_window_ms,
            Box::new(move || {
                let last = lock(&inner.memory).pending.remove(&key);
                if let Some(s) = last {
                    let frame = json!({ "type": "session:state", "sessionKey": s.session_key, "state": frame_state(&s) });
                    inner.deps.frames.publish(frame);
                }
            }),
        );
    }

    /// `commit` (a row) and `commitTerminal`. `next` `None`: nothing moved.
    fn commit(
        self: &Arc<Self>,
        m: &mut Memory,
        row: bool,
        prev: &SessionState,
        next: Option<SessionState>,
    ) -> Result<Committed, Error> {
        let Some(next) = next else { return Ok(Committed { changed: false, state: prev.clone() }) };
        if row {
            self.repo.update(&next)?;
        } else {
            m.terminal_set(next.clone());
        }
        self.schedule_broadcast(m, &next);
        Ok(Committed { changed: true, state: next })
    }

    /// The row of this Claude session, else the terminal in memory; `true` for a row.
    fn find(&self, m: &Memory, sid: &str) -> Result<Option<(bool, SessionState)>, Error> {
        Ok(match self.repo.load_by_claude_session_id(sid)? {
            Some(s) => Some((true, s)),
            None => m.terminal_get(sid).map(|s| (false, s.clone())),
        })
    }

    /// The path `SessionStart` declares may not exist after a `--resume` from another cwd.
    fn with_live_transcript(&self, mut payload: Value) -> Value {
        let Some(declared) = payload.get("transcript_path").and_then(Value::as_str) else { return payload };
        if std::path::Path::new(declared).exists() {
            return payload;
        }
        let root = format!("{}/.claude/projects", self.options.home_dir);
        let Ok(dirs) = std::fs::read_dir(&root) else { return payload };
        let sid = jsval::string(payload.get("session_id"));
        for dir in dirs.filter_map(Result::ok) {
            let candidate = format!("{root}/{}/{sid}.jsonl", dir.file_name().to_string_lossy());
            if std::path::Path::new(&candidate).exists() {
                payload["transcript_path"] = candidate.into();
                break;
            }
        }
        payload
    }

    fn ingest_hook(self: &Arc<Self>, payload: &Value, now: Option<i64>) -> Result<IngestResult, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let raw_event = payload.get("hook_event_name");
        let unknown = || Ok(IngestResult::UnknownEvent(jsval::string(raw_event)));
        let Some(sid) = payload.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return unknown() };
        let Some(event) = raw_event.and_then(Value::as_str).filter(|e| is_known_hook_event(e)) else { return unknown() };
        let mut guard = lock(&self.memory);
        let m = &mut *guard;

        let bucket = m.rate.get(sid).copied();
        match bucket {
            Some((start, count)) if t - start < 1000 => {
                m.rate.insert(sid.to_string(), (start, count + 1));
                if count + 1 > self.options.rate_limit_per_sec {
                    return Ok(IngestResult::RateLimited(sid.to_string()));
                }
            }
            _ => {
                m.rate.insert(sid.to_string(), (t, 1));
            }
        }

        let tool_use_id = payload.get("tool_use_id");
        let dedup = self.deps.hooks.dedup_key(sid, event, tool_use_id);
        let duplicate = m.dedup.get(&dedup).is_some_and(|last| t - last < self.options.dedup_window_ms);
        m.dedup.insert(dedup, t);
        if duplicate {
            return Ok(IngestResult::Duplicate(sid.to_string()));
        }
        let payload = if event == "SessionStart" { self.with_live_transcript(payload.clone()) } else { payload.clone() };

        let Some((row, prev)) = self.find(m, sid)? else { return Ok(IngestResult::UnknownSession(sid.to_string())) };

        // Dated when it fired. `SessionEnd`, still sync and the last one, is never late.
        let at = self.deps.hooks.event_time(payload.get("fired_at"), t);
        let verdict = m.order.admit(sid, event, payload.get("tool_use_id"), at);
        if verdict == Verdict::FinishedCall {
            return Ok(IngestResult::Stale(sid.to_string()));
        }
        let late = verdict == Verdict::Stale && event != "SessionEnd";
        let subject = self.subject_of(&prev).filter(|s| !s.is_empty());
        if let Some(subject) = &subject {
            // Only the `clear` of a late `SessionStart` would wipe a newer wait.
            if !(late && event == "SessionStart") {
                self.deps.attention.hook_tasks(subject, &payload, at);
            }
        }
        let counting = Some(subject.as_deref().map_or(0, |s| self.counting(s)));
        let base = if row { self.with_wait(m, prev.clone()) } else { prev.clone() };
        let applied = if late {
            apply_stale_hook(&base, &payload, t, counting)
        } else {
            Some(apply_hook(&base, &payload, at, counting)?)
        };
        let next = applied.map(|mut next| {
            // Follow a new transcript from its current size: history is not replayed live.
            if let Some(path) = next.jsonl_path.clone().filter(|p| !p.is_empty()) {
                if Some(&path) != prev.jsonl_path.as_ref() {
                    next.jsonl_offset = file_size(&path);
                }
            }
            new_session_from_byte_zero(&prev, next, &payload)
        });
        if let (true, Some(next)) = (row, &next) {
            if let Some(key) = next.session_key.as_ref().filter(|k| !k.is_empty()) {
                if next.monitor_armed == Some(true) {
                    m.armed.insert(key.clone());
                } else {
                    m.armed.remove(key);
                }
            }
        }
        let done = self.commit(m, row, &prev, next)?;
        if let Some(subject) = &subject {
            // A turn that parks starts over: only the ends read from here on let it rest.
            if done.state.phase == Phase::Watching && prev.phase != Phase::Watching {
                self.flush_emptied(m);
                m.ends.parked(subject);
            }
            // A late hook opens or closes no turn.
            let event = (!late).then_some(event);
            self.deps.attention.sync_attention(subject, &prev, &done.state, event, !row, at);
        }
        Ok(if late {
            IngestResult::Stale(sid.to_string())
        } else {
            IngestResult::Ok { state: Box::new(done.state), changed: done.changed }
        })
    }

    fn note_pty_crash(self: &Arc<Self>, sid: &str, exit_code: i32, now: Option<i64>) -> Result<bool, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut m = lock(&self.memory);
        let Some((row, prev)) = self.find(&m, sid)? else { return Ok(false) };
        if let Some(subject) = self.subject_of(&prev).filter(|s| !s.is_empty()) {
            if let Err(e) = self.deps.attention.process_ended_crash(&subject) {
                eprintln!("[claude-session-tracker] attention crash failed: {e}");
            }
        }
        let next = mark_pty_crash(&prev, exit_code, t);
        Ok(self.commit(&mut m, row, &prev, next)?.changed)
    }

    /// `noteDormant` and `notePtyActivity`.
    fn note(self: &Arc<Self>, sid: &str, now: Option<i64>, step: fn(&SessionState, i64) -> Option<SessionState>) -> Result<bool, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut m = lock(&self.memory);
        let Some((row, prev)) = self.find(&m, sid)? else { return Ok(false) };
        let next = step(&prev, t);
        Ok(self.commit(&mut m, row, &prev, next)?.changed)
    }

    fn note_watch_delivered(self: &Arc<Self>, session_key: &str, now: Option<i64>) -> Result<bool, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut m = lock(&self.memory);
        let prev = self.repo.load_by_session_key(session_key)?;
        let subject = prev.as_ref().and_then(|p| self.subject_of(p)).filter(|s| !s.is_empty());
        let removed = subject.is_some_and(|s| self.deps.attention.remove_monitor_tasks(&s));
        if !m.armed.remove(session_key) {
            return Ok(removed);
        }
        let Some(prev) = prev else { return Ok(removed) };
        let mut next = prev.clone();
        next.monitor_armed = Some(false);
        next.updated_at = t;
        next.rev += 1;
        Ok(self.commit(&mut m, true, &prev, Some(next))?.changed || removed)
    }

    /// The task ends of a transcript line, dated when the CLI wrote it.
    fn end_tasks(&self, m: &mut Memory, subject: &str, line: &str, late: bool) {
        if line.contains("<task-notification>") {
            let at = parse_jsonl_line(line).and_then(|e| e.ts).unwrap_or_else(|| (self.deps.now)());
            self.flush_emptied(m);
            m.ends.read(subject, line, at, late);
        }
    }

    /// Held while a catch-up of the subject still reads the history before this line.
    fn live_transcript_tasks(&self, m: &mut Memory, subject: Option<&str>, line: &str) {
        let Some(subject) = subject else { return };
        match m.held.get_mut(subject) {
            Some(held) => {
                if line.contains("<task-notification>") {
                    held.lines.push(line.to_string());
                }
            }
            None => self.end_tasks(m, subject, line, false),
        }
    }

    fn turn_opened(&self, m: &mut Memory, prev: &SessionState, subject: Option<&str>, at: i64) {
        let newest = m.order.opened(&prev.claude_session_id, at);
        if let Some(subject) = subject {
            if newest && m.terminal_get(&prev.claude_session_id).is_some() {
                self.deps.attention.transcript_turn_started(subject, prev);
            }
        }
    }

    fn apply_row(&self, m: &mut Memory, prev: &SessionState, ev: &JsonlEvent, subject: Option<&str>, t: i64) -> Option<SessionState> {
        let next = apply_jsonl_event(prev, ev, t)?;
        if let Some(subject) = subject {
            if prev.phase == Phase::Watching && next.phase != Phase::Watching {
                self.flush_emptied(m);
                m.ends.woke(subject);
            }
        }
        Some(next)
    }

    fn ingest_transcript_line(self: &Arc<Self>, sid: &str, line: &str, now: Option<i64>) -> Result<bool, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut guard = lock(&self.memory);
        let m = &mut *guard;
        let Some((row, prev)) = self.find(m, sid)? else { return Ok(false) };
        let subject = self.subject_of(&prev).filter(|s| !s.is_empty());
        self.live_transcript_tasks(m, subject.as_deref(), line);
        let ev = parse_jsonl_line(line);
        if let Some(at) = ev.as_ref().filter(|e| opens_turn(e)).and_then(|e| e.ts) {
            self.turn_opened(m, &prev, subject.as_deref(), at);
        }
        let mut next = ev.as_ref().and_then(|ev| self.apply_row(m, &prev, ev, subject.as_deref(), t));
        if let Some(subject) = &subject {
            let moved = next.as_ref().unwrap_or(&prev).clone();
            next = self.settled(m, subject, &moved, t).or(next);
        }
        if ev.is_none() && next.is_none() {
            return Ok(false);
        }
        let done = self.commit(m, row, &prev, next)?;
        if let (false, Some(subject)) = (row, &subject) {
            self.deps.attention.sync_attention(subject, &prev, &done.state, None, true, t);
        }
        Ok(done.changed)
    }

    fn register_terminal_session(self: &Arc<Self>, sid: &str, cwd: Option<&str>, now: Option<i64>) -> Result<(), Error> {
        let mut guard = lock(&self.memory);
        let m = &mut *guard;
        // A topic session owns this id.
        if self.repo.load_by_claude_session_id(sid)?.is_some() {
            return Ok(());
        }
        let path = cwd.filter(|c| !c.is_empty()).map(|c| derive_transcript_path(&self.options.home_dir, c, sid));
        if let Some(existing) = m.terminal_get(sid).filter(|s| is_active_phase(s.phase)) {
            if let (Some(path), None) = (&path, existing.jsonl_path.as_ref()) {
                let mut s = existing.clone();
                s.jsonl_offset = file_size(path);
                s.jsonl_path = Some(path.clone());
                m.terminal_set(s);
            }
            return Ok(());
        }
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut state = make_initial_state(sid, None, t, path.as_deref());
        if let Some(path) = &path {
            state.jsonl_offset = file_size(path);
            // Written already: a reattach or a resume, not a birth.
            if state.jsonl_offset > 0 {
                state.phase = Phase::Dormant;
            }
            // The last real write is the last activity. `ceil` keeps the integer
            // comparisons equal to Bun's against its fractional `mtimeMs`.
            if let Some(mtime) = mtime_ms(path) {
                state.phase_updated_at = mtime.ceil() as i64;
                state.updated_at = state.phase_updated_at;
            }
        }
        m.terminal_set(state.clone());
        self.schedule_broadcast(m, &state);
        if let Some(path) = path.filter(|_| state.jsonl_offset > 0) {
            self.catch_up_tasks(m, &state, path);
        }
        Ok(())
    }

    /// The tasks the history of a reattached terminal already reports finished.
    fn catch_up_tasks(self: &Arc<Self>, m: &mut Memory, state: &SessionState, path: String) {
        let Some(subject) = self.subject_of(state).filter(|s| !s.is_empty()) else { return };
        if self.counting(&subject) == 0 {
            return;
        }
        // Held from now: a line the tail reads from here on comes after the history.
        m.held.entry(subject.clone()).or_default().readers += 1;
        *lock(&self.catch_ups.0) += 1;
        let inner = Arc::clone(self);
        let (sid, end) = (state.claude_session_id.clone(), state.jsonl_offset);
        self.deps.scheduler.background(Box::new(move || {
            if let Err(e) = inner.read_history(&subject, &path, end) {
                eprintln!("[claude-session-tracker] task catch-up failed: {e}");
            }
            if let Err(e) = inner.release_held(&subject, &sid) {
                eprintln!("[claude-session-tracker] task catch-up failed: {e}");
            }
            *lock(&inner.catch_ups.0) -= 1;
            inner.catch_ups.1.notify_all();
        }));
    }

    fn read_history(&self, subject: &str, path: &str, end: u64) -> std::io::Result<()> {
        let mut file = std::fs::File::open(path)?;
        let mut buf = vec![0u8; 1 << 20];
        let mut rest: Vec<u8> = Vec::new();
        let mut at = 0u64;
        while at < end && self.counting(subject) > 0 {
            file.seek(SeekFrom::Start(at))?;
            let want = (end - at).min(buf.len() as u64) as usize;
            let read = file.read(&mut buf[..want])?;
            if read == 0 {
                break;
            }
            at += read as u64;
            rest.extend_from_slice(&buf[..read]);
            let Some(last) = rest.iter().rposition(|b| *b == b'\n') else { continue };
            let head: Vec<u8> = rest.drain(..=last).collect();
            let text = String::from_utf8_lossy(&head);
            let mut m = lock(&self.memory);
            for line in text.split('\n').filter(|l| l.contains("<task-notification>")) {
                // A line the tail already holds is live.
                if !m.held.get(subject).is_some_and(|h| h.lines.iter().any(|x| x == line)) {
                    self.end_tasks(&mut m, subject, line, true);
                }
            }
        }
        Ok(())
    }

    /// The last reader lets the held lines in, then settles the terminal.
    fn release_held(self: &Arc<Self>, subject: &str, sid: &str) -> Result<(), Error> {
        let mut m = lock(&self.memory);
        let Some(held) = m.held.get_mut(subject) else { return Ok(()) };
        held.readers = held.readers.saturating_sub(1);
        if held.readers > 0 {
            return Ok(());
        }
        for line in m.held.remove(subject).unwrap_or_default().lines {
            self.end_tasks(&mut m, subject, &line, false);
        }
        if let Some(s) = m.terminal_get(sid).cloned() {
            self.flush_emptied(&mut m);
            m.ends.expire(subject, &s, (self.deps.now)());
        }
        let Some(prev) = m.terminal_get(sid).cloned() else { return Ok(()) };
        let Some(subject) = self.subject_of(&prev).filter(|s| !s.is_empty()) else { return Ok(()) };
        let t = (self.deps.now)();
        let Some(next) = self.settled(&mut m, &subject, &prev, t) else { return Ok(()) };
        let done = self.commit(&mut m, false, &prev, Some(next))?;
        self.deps.attention.sync_attention(&subject, &prev, &done.state, None, true, t);
        Ok(())
    }

    /// The reaper on one session, then `settleWatching` for the notices it expired.
    fn reaped(&self, m: &mut Memory, prev: &SessionState, t: i64) -> Option<SessionState> {
        let idle = self.deps.host.pty_idle_ms(&prev.claude_session_id);
        if let Some(subject) = self.subject_of(prev).filter(|s| !s.is_empty()) {
            self.flush_emptied(m);
            m.ends.expire(&subject, prev, t);
        }
        let next = reap_stale_session(prev, t, &self.options.reaper, idle);
        let parked = next.as_ref().unwrap_or(prev);
        let subject = (parked.phase == Phase::Watching).then(|| self.subject_of(parked)).flatten().filter(|s| !s.is_empty());
        match subject {
            Some(subject) => self.settled(m, &subject, parked, t).or(next),
            None => next,
        }
    }

    fn reap_once(self: &Arc<Self>, now: Option<i64>) -> Result<usize, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut guard = lock(&self.memory);
        let m = &mut *guard;
        let mut changed = 0;
        for prev in self.repo.list_active()? {
            if let Some(next) = self.reaped(m, &prev, t) {
                self.commit(m, true, &prev, Some(next))?;
                changed += 1;
            }
        }
        // A terminal at `starting` idles at an empty prompt: not a failed launch.
        for prev in m.terminal.clone() {
            if prev.phase == Phase::Starting {
                continue;
            }
            if let Some(next) = self.reaped(m, &prev, t) {
                self.commit(m, false, &prev, Some(next.clone()))?;
                if let Some(subject) = self.subject_of(&next).filter(|s| !s.is_empty()) {
                    self.deps.attention.sync_attention(&subject, &prev, &next, None, true, t);
                }
                changed += 1;
            }
        }
        let window = self.options.dedup_window_ms;
        m.dedup.retain(|_, last| t - *last < window);
        m.rate.retain(|_, (start, _)| t - *start < 1000);
        Ok(changed)
    }

    fn list_sessions(&self) -> Result<Vec<SessionState>, Error> {
        let m = lock(&self.memory);
        let mut all = self.repo.list_all()?;
        all.extend(m.terminal.iter().cloned());
        Ok(all)
    }

    fn get_session(&self, sid: &str) -> Result<Option<SessionState>, Error> {
        let m = lock(&self.memory);
        Ok(match self.repo.load_by_claude_session_id(sid)? {
            Some(s) => Some(self.with_wait(&m, s)),
            None => m.terminal_get(sid).cloned(),
        })
    }

    fn get_session_by_key(&self, key: &str) -> Result<Option<SessionState>, Error> {
        let m = lock(&self.memory);
        Ok(self.repo.load_by_session_key(key)?.map(|s| self.with_wait(&m, s)))
    }

    /// The unconsumed tail of the transcript; `None` when there is nothing new or
    /// the file is unreadable. Called without the lock: hooks land meanwhile.
    fn read_window(&self, sess: &SessionState) -> Option<TailWindow> {
        let path = sess.jsonl_path.as_deref().filter(|p| !p.is_empty())?;
        let size = std::fs::metadata(path).ok()?.len();
        if size <= sess.jsonl_offset {
            return None;
        }
        let window = self.deps.transcripts.read_tail_window(path, sess.jsonl_offset, size).ok()?;
        self.deps.transcripts.note_big_tail_read(path, window.held_bytes);
        Some(window)
    }

    /// The window applied to the state it was read for.
    fn apply_window(&self, m: &mut Memory, sess: &SessionState, window: &TailWindow, t: i64) -> Option<SessionState> {
        let mut cur: Option<SessionState> = None;
        let subject = self.subject_of(sess).filter(|s| !s.is_empty());
        for line in &window.lines {
            self.live_transcript_tasks(m, subject.as_deref(), line);
            let Some(ev) = parse_jsonl_line(line) else { continue };
            let state = cur.as_ref().unwrap_or(sess).clone();
            if let Some(at) = ev.ts.filter(|_| opens_turn(&ev)) {
                self.turn_opened(m, &state, subject.as_deref(), at);
            }
            cur = self.apply_row(m, &state, &ev, subject.as_deref(), t).or(cur);
        }
        if let Some(subject) = &subject {
            let state = cur.as_ref().unwrap_or(sess).clone();
            cur = self.settled(m, subject, &state, t).or(cur);
        }
        let next_offset = sess.jsonl_offset + window.consumed_bytes;
        if cur.is_none() && next_offset == sess.jsonl_offset {
            return None;
        }
        let mut next = cur.unwrap_or_else(|| sess.clone());
        next.jsonl_offset = next_offset;
        next.updated_at = t;
        Some(next)
    }

    /// No revision check, as in Bun: a hook landing during a read is overwritten.
    fn recover_from_jsonl(self: &Arc<Self>, now: Option<i64>) -> Result<usize, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut updated = 0;
        for sess in self.repo.list_active()? {
            let Some(window) = self.read_window(&sess) else { continue };
            let mut m = lock(&self.memory);
            let Some(next) = self.apply_window(&mut m, &sess, &window, t) else { continue };
            self.commit(&mut m, true, &sess, Some(next))?;
            updated += 1;
        }
        Ok(updated)
    }

    fn tail_once(self: &Arc<Self>, now: Option<i64>) -> Result<usize, Error> {
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut updated = 0;
        for sess in self.repo.list_live()? {
            let Some(window) = self.read_window(&sess) else { continue };
            let mut m = lock(&self.memory);
            let Some(next) = self.apply_window(&mut m, &sess, &window, t) else { continue };
            // A hook overtook the read: the same lines are read again next time.
            if self.repo.load_by_claude_session_id(&sess.claude_session_id)?.map(|f| f.rev) != Some(sess.rev) {
                continue;
            }
            self.repo.update(&next)?;
            // The offset moves on every line; only a phase-machine change wakes clients.
            if next.rev != sess.rev {
                self.schedule_broadcast(&mut m, &next);
            }
            updated += 1;
        }
        let terminals = lock(&self.memory).terminal.clone();
        for sess in terminals {
            if is_terminal_phase(sess.phase) {
                continue;
            }
            let Some(window) = self.read_window(&sess) else { continue };
            let mut m = lock(&self.memory);
            let Some(next) = self.apply_window(&mut m, &sess, &window, t) else { continue };
            if m.terminal_get(&sess.claude_session_id) != Some(&sess) {
                continue;
            }
            m.terminal_set(next.clone());
            if next.rev != sess.rev {
                self.schedule_broadcast(&mut m, &next);
            }
            if let Some(subject) = self.subject_of(&next).filter(|s| !s.is_empty()) {
                self.deps.attention.sync_attention(&subject, &sess, &next, None, true, t);
            }
            updated += 1;
        }
        Ok(updated)
    }

    /// An idle adopted transcript may have forked into a new file: relink to it.
    fn maybe_follow_fork(&self, m: &mut Memory, sess: &SessionState, t: i64) -> Result<Option<SessionState>, Error> {
        let (Some(key), Some(path), Some(consumed)) = (&sess.session_key, &sess.jsonl_path, sess.import_offset) else {
            return Ok(None);
        };
        if key.is_empty() || path.is_empty() || self.deps.host.is_session_locally_driven(key) {
            return Ok(None);
        }
        let watch = m.fork.entry(key.clone()).or_default();
        if t - watch.last_scan_at < self.options.fork_scan_cooldown_ms {
            return Ok(None);
        }
        // Still warm: a pause inside a turn is not a fork.
        if mtime_ms(path).is_some_and(|mt| (t as f64) - mt < self.options.fork_stale_ms as f64) {
            return Ok(None);
        }
        watch.last_scan_at = t;
        let scan = self.deps.transcripts.find_fork_continuation(
            path,
            consumed,
            &|p| logged("path check", self.repo.is_transcript_path_taken(p, key)),
            &|p, mt| watch.rejected.get(p) == Some(&mt),
        )?;
        watch.rejected.extend(scan.rejected);
        let Some(found) = scan.found else { return Ok(None) };
        // The file name becomes the id of a `--resume`: same charset guard as adoption.
        let id = found.session_id.as_bytes();
        if id.is_empty()
            || id.len() > 128
            || !id[0].is_ascii_alphanumeric()
            || !id.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
        {
            return Ok(None);
        }
        if !self.repo.relink_transcript(key, path, &found.path, &found.session_id, found.offset, t)? {
            return Ok(None);
        }
        watch.rejected.clear();
        let base = |p: &str| p.rsplit('/').next().unwrap_or(p).to_string();
        eprintln!(
            "[claude-session-tracker] fork seguito per {key}: {} → {} ({} righe già note, riprendo da {})",
            base(path),
            base(&found.path),
            found.matched,
            found.offset
        );
        self.repo.load_by_session_key(key)
    }

    fn import_session_tail(
        self: &Arc<Self>,
        m: &mut Memory,
        sink: &dyn ImportSink,
        sess: &SessionState,
        t: i64,
        follow_fork: bool,
    ) -> Result<usize, Error> {
        let (Some(key), Some(path), Some(from)) = (&sess.session_key, &sess.jsonl_path, sess.import_offset) else {
            return Ok(0);
        };
        if key.is_empty() || path.is_empty() {
            return Ok(0);
        }
        // A missing file follows no fork: without the consumed uuids there is no proof of kinship.
        let Ok(meta) = std::fs::metadata(path) else { return Ok(0) };
        if meta.len() <= from {
            if !follow_fork {
                return Ok(0);
            }
            return match self.maybe_follow_fork(m, sess, t) {
                Ok(Some(relinked)) => self.import_session_tail(m, sink, &relinked, t, false),
                _ => Ok(0),
            };
        }
        let Ok(window) = self.deps.transcripts.read_tail_window(path, from, meta.len()) else { return Ok(0) };
        self.deps.transcripts.note_big_tail_read(path, window.held_bytes);
        let next_offset = from + window.consumed_bytes;
        if next_offset == from {
            return Ok(0);
        }
        // Driven by Topics: the stream already stored these turns, only move the cursor.
        if self.deps.host.is_session_locally_driven(key) {
            self.repo.set_import_offset(key, next_offset)?;
            return Ok(0);
        }
        // A local turn that ended meanwhile has moved the cursor past these bytes.
        // The cursor lock keeps that true until the rows are written.
        let _cursor = lock(&self.cursor);
        if self.repo.load_by_session_key(key)?.and_then(|s| s.import_offset) != Some(from) {
            return Ok(0);
        }
        let parent = sink.last_message_id(key)?;
        let delta = self.deps.transcripts.parse_transcript_delta(&window.lines.join("\n"), parent.as_deref());
        // Results first: they patch the current last message.
        for r in &delta.resolutions {
            if let Err(e) = sink.resolve_tool_result(key, r) {
                eprintln!("[claude-session-tracker] resolveToolResult failed: {e}");
            }
        }
        if !delta.messages.is_empty() {
            sink.append_messages(key, &delta.messages)?;
        }
        self.repo.set_import_offset(key, next_offset)?;

        if !delta.messages.is_empty() {
            let topic = sink.topic_id_for_session_key(key)?;
            for message in &delta.messages {
                let content = message.get("content").and_then(Value::as_str).unwrap_or("");
                if content.is_empty() {
                    continue;
                }
                let mut frame = serde_json::Map::new();
                frame.insert("type".into(), "message:new".into());
                if let Some(topic) = &topic {
                    frame.insert("topicId".into(), topic.clone().into());
                }
                frame.insert("sessionKey".into(), key.clone().into());
                for (to, from) in [("role", "role"), ("messageId", "id")] {
                    if let Some(v) = message.get(from) {
                        frame.insert(to.into(), v.clone());
                    }
                }
                frame.insert("content".into(), content.into());
                frame.insert("preview".into(), jsval::head(content, 100).into());
                self.deps.frames.publish(Value::Object(frame));
            }
        }
        if !delta.messages.is_empty() || !delta.resolutions.is_empty() {
            if let Err(e) = sink.announce_thread_changed(key) {
                eprintln!("[claude-session-tracker] announceThreadChanged failed: {e}");
            }
        }
        Ok(delta.messages.len())
    }

    fn import_once(self: &Arc<Self>, now: Option<i64>) -> Result<usize, Error> {
        let Some(sink) = self.deps.import_sink.clone() else { return Ok(0) };
        let t = now.unwrap_or_else(|| (self.deps.now)());
        let mut guard = lock(&self.memory);
        let m = &mut *guard;
        let mut changed = 0;
        let mut live = HashSet::new();
        for sess in self.repo.list_importable()? {
            live.extend(sess.session_key.clone().filter(|k| !k.is_empty()));
            match self.import_session_tail(m, sink.as_ref(), &sess, t, true) {
                Ok(n) => changed += usize::from(n > 0),
                Err(e) => eprintln!("[claude-session-tracker] import sweep error: {e}"),
            }
        }
        // A session gone from the sweep leaves no fork cache behind.
        if m.fork.len() > live.len() {
            m.fork.retain(|k, _| live.contains(k));
        }
        Ok(changed)
    }

    fn sync_import_offset_to_end(&self, key: &str) -> Result<bool, Error> {
        let _cursor = lock(&self.cursor);
        let Some(sess) = self.repo.load_by_session_key(key)? else { return Ok(false) };
        let (Some(path), Some(offset)) = (sess.jsonl_path.filter(|p| !p.is_empty()), sess.import_offset) else {
            return Ok(false);
        };
        let size = file_size(&path);
        if size <= offset {
            return Ok(false);
        }
        self.repo.set_import_offset(key, size)
    }
}

/// `createClaudeSessionTracker`.
#[derive(Clone)]
pub struct Tracker {
    inner: Arc<Inner>,
}

impl Tracker {
    pub fn new(deps: Deps, options: Options) -> Self {
        let emptied: Arc<Mutex<Vec<(String, i64)>>> = Arc::default();
        let (queue, now) = (Arc::clone(&emptied), Arc::clone(&deps.now));
        deps.attention.observe_tasks_emptied(Box::new(move |subject| lock(&queue).push((subject.to_string(), now()))));
        let memory = Memory {
            armed: HashSet::new(),
            dedup: HashMap::new(),
            rate: HashMap::new(),
            pending: HashMap::new(),
            terminal: Vec::new(),
            held: HashMap::new(),
            ends: deps.attention.transcript_ends(),
            fork: HashMap::new(),
            order: deps.hooks.order(),
        };
        let repo = Repo::new(deps.db.clone(), deps.runtime.clone());
        let catch_ups = (Mutex::new(0), Condvar::new());
        Self { inner: Arc::new(Inner { repo, options, deps, memory: Mutex::new(memory), emptied, catch_ups, cursor: Mutex::default() }) }
    }

    /// `ingestHook`, with the error Bun throws.
    pub fn try_ingest_hook(&self, payload: &Value, now: Option<i64>) -> Result<IngestResult, Error> {
        self.inner.ingest_hook(payload, now)
    }

    /// Blocks until every reattach catch-up has settled its terminal.
    pub fn wait_catch_ups(&self) {
        let (count, done) = &self.inner.catch_ups;
        let mut running = lock(count);
        while *running > 0 {
            running = done.wait(running).unwrap_or_else(|p| p.into_inner());
        }
    }

    /// A sweep every `every_ms`, never stacked. Abort the handle to stop it.
    fn every(&self, every_ms: u64, sweep: fn(&Tracker)) -> tokio::task::JoinHandle<()> {
        let tracker = self.clone();
        self.inner.deps.runtime.spawn(async move {
            let period = Duration::from_millis(every_ms.max(1));
            let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let tracker = tracker.clone();
                let _ = tokio::task::spawn_blocking(move || sweep(&tracker)).await;
            }
        })
    }

    pub fn start_jsonl_tail(&self, interval_ms: Option<u64>) -> tokio::task::JoinHandle<()> {
        self.every(interval_ms.unwrap_or(1_500), |t| {
            t.tail_once(None);
        })
    }

    /// `None` without an import sink.
    pub fn start_import_sweep(&self, interval_ms: Option<u64>) -> Option<tokio::task::JoinHandle<()>> {
        self.inner.deps.import_sink.as_ref()?;
        Some(self.every(interval_ms.unwrap_or(1_500), |t| {
            t.import_once(None);
        }))
    }

    pub fn start_reaper(&self, interval_ms: Option<u64>) -> tokio::task::JoinHandle<()> {
        self.every(interval_ms.unwrap_or(30_000), |t| {
            t.reap_once(None);
        })
    }
}

impl SessionTracker for Tracker {
    fn ingest_hook(&self, payload: &Value, now: Option<i64>) -> IngestResult {
        self.try_ingest_hook(payload, now).unwrap_or_else(|e| {
            eprintln!("[claude-session-tracker] hook failed: {e}");
            IngestResult::UnknownEvent(jsval::string(payload.get("hook_event_name")))
        })
    }

    fn note_pty_crash(&self, claude_session_id: &str, exit_code: i32, now: Option<i64>) -> bool {
        logged("crash", self.inner.note_pty_crash(claude_session_id, exit_code, now))
    }

    fn note_dormant(&self, claude_session_id: &str, now: Option<i64>) -> bool {
        logged("dormant", self.inner.note(claude_session_id, now, mark_dormant))
    }

    fn note_pty_activity(&self, claude_session_id: &str, now: Option<i64>) -> bool {
        logged("pty activity", self.inner.note(claude_session_id, now, revive_on_pty_activity))
    }

    fn note_watch_delivered(&self, session_key: &str, now: Option<i64>) -> bool {
        logged("watch delivered", self.inner.note_watch_delivered(session_key, now))
    }

    fn ingest_transcript_line(&self, claude_session_id: &str, line: &str, now: Option<i64>) -> bool {
        logged("transcript line", self.inner.ingest_transcript_line(claude_session_id, line, now))
    }

    fn register_terminal_session(&self, claude_session_id: &str, cwd: Option<&str>, now: Option<i64>) {
        logged("register", self.inner.register_terminal_session(claude_session_id, cwd, now))
    }

    fn drop_terminal_session(&self, claude_session_id: &str) {
        lock(&self.inner.memory).terminal.retain(|s| s.claude_session_id != claude_session_id);
    }

    fn reap_once(&self, now: Option<i64>) -> usize {
        logged("reaper error", self.inner.reap_once(now))
    }

    fn list_sessions(&self) -> Vec<SessionState> {
        logged("list", self.inner.list_sessions())
    }

    fn get_session(&self, claude_session_id: &str) -> Option<SessionState> {
        logged("get", self.inner.get_session(claude_session_id))
    }

    fn get_session_by_key(&self, session_key: &str) -> Option<SessionState> {
        logged("get", self.inner.get_session_by_key(session_key))
    }

    fn recover_from_jsonl(&self, now: Option<i64>) -> usize {
        logged("recover", self.inner.recover_from_jsonl(now))
    }

    fn tail_once(&self, now: Option<i64>) -> usize {
        logged("jsonl tail error", self.inner.tail_once(now))
    }

    fn import_once(&self, now: Option<i64>) -> usize {
        logged("import sweep error", self.inner.import_once(now))
    }

    fn sync_import_offset_to_end(&self, session_key: &str) -> bool {
        logged("import offset", self.inner.sync_import_offset_to_end(session_key))
    }
}

/// `js::now_ms` as the tracker's clock.
pub fn system_clock() -> Arc<dyn Fn() -> i64 + Send + Sync> {
    Arc::new(js::now_ms)
}
