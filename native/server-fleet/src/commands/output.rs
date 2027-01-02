//! `routes/processes-output.ts`: the line buffer, the list of ended rows and the
//! file-backed logs.

use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Duration;

use super::state::{Commands, Effect, Effects, ForgottenEnd, ForgottenOwner, ScriptProcess, State, MAX_FORGOTTEN, MAX_LOG_FILE_BYTES, MAX_OUTPUT_BYTES, MAX_RECENT};
use crate::ports::commands::{follow_fields, LogBuffer};
use crate::api::commands::StdoutFile;

/// `readTail`, the whole of it, for the `[n bytes skipped]` line.
fn skipped_line(skipped: u64) -> String {
    format!("[{skipped} bytes of output skipped]\n")
}

fn buffer_of(row: &mut ScriptProcess) -> LogBuffer {
    LogBuffer {
        output: std::mem::take(&mut row.output),
        output_bytes: row.output_bytes,
        dropped_lines: row.dropped_lines,
        pending_line: std::mem::take(&mut row.pending_line),
    }
}

fn give_back(row: &mut ScriptProcess, buffer: LogBuffer) {
    row.output = buffer.output;
    row.output_bytes = buffer.output_bytes;
    row.dropped_lines = buffer.dropped_lines;
    row.pending_line = buffer.pending_line;
}

/// `endOfRow`.
pub(crate) fn end_of_row(row: &ScriptProcess) -> ForgottenEnd {
    let stopped = row.cmd.as_ref().is_some_and(|c| c.is_stopped()) || row.stopped || row.shell.as_ref().and_then(|s| s.stopped) == Some(true);
    ForgottenEnd {
        process_id: row.process_id.clone(),
        status: row.status,
        exit_code: row.exit_code,
        stopped: stopped.then_some(true),
        started_at: row.started_at.clone(),
        completed_at: row.completed_at.clone(),
        owner: None,
    }
}

/// `ownerOf`.
fn owner_of(row: &ScriptProcess) -> ForgottenOwner {
    let cmd = row.cmd.as_ref();
    ForgottenOwner {
        project_path: row.project_path.clone(),
        script_name: row.script_name.clone(),
        origin: cmd.and_then(|c| c.origin.clone()),
        cap_stop_minutes: cmd.filter(|c| c.timed_out == Some(true)).and_then(|c| c.cap_minutes).filter(|m| *m > 0),
        follows: cmd.and_then(|c| c.follow.as_ref()).map(|f| f.path.clone()),
    }
}

/// `statSync(path).isFile()`; `None` while it is not there.
fn followable(path: &Path) -> Option<bool> {
    fs::metadata(path).ok().map(|m| m.is_file())
}

impl Commands {
    pub(crate) fn flush_pending_line(&self, row: &mut ScriptProcess) {
        let mut buffer = buffer_of(row);
        self.host.flush_log_buffer(&mut buffer);
        give_back(row, buffer);
    }

    /// `addToRecent`, for a row already taken out of the running ones.
    pub(crate) fn push_recent(&self, state: &mut State, mut row: ScriptProcess) {
        self.flush_pending_line(&mut row);
        state.recent.insert(0, row);
        self.trim_recent(state);
    }

    /// `trimRecent`: rows that still owe something stay.
    pub(crate) fn trim_recent(&self, state: &mut State) {
        let attached = self.attached.load(Ordering::Relaxed);
        let mut index = state.recent.len();
        while state.recent.len() > MAX_RECENT && index > 0 {
            index -= 1;
            let row = &state.recent[index];
            let owes_wake = row.cmd.as_ref().is_some_and(|c| c.wake);
            // Whoever waits on it still has to read how it ended.
            let awaited = row.cmd.as_ref().is_some_and(|c| self.host.is_watched_by_session(&row.process_id, &c.session_key));
            if !owes_wake && !awaited && !(row.is_person_run() && !attached) && !(row.is_job_run() && !row.job_settled) {
                let row = state.recent.remove(index);
                remember_end(state, ForgottenEnd { owner: Some(owner_of(&row)), ..end_of_row(&row) });
                self.host.forgot_end(&end_of_row(&row));
            }
        }
    }

    /// `appendOutput`. `whole`: `text` is a complete block, not a stream chunk.
    pub(crate) fn append_to_row(&self, state: &mut State, id: &str, text: &str, whole: bool) {
        if text.is_empty() {
            return;
        }
        let tailed = state.tails.contains_key(id);
        let Some(row) = state.row_mut(id) else { return };
        self.append_row(row, tailed, text, whole);
    }

    pub(crate) fn append_row(&self, row: &mut ScriptProcess, tailed: bool, text: &str, whole: bool) {
        if text.is_empty() {
            return;
        }
        let mut buffer = buffer_of(row);
        self.host.append_to_log_buffer(&mut buffer, text, MAX_OUTPUT_BYTES, whole);
        give_back(row, buffer);
        // A file-backed log is somebody else's file.
        if tailed || row.cmd.is_some() {
            return;
        }
        let path = self.log_path(&row.process_id);
        // Bun chains these writes per row; here the registry lock orders them.
        let written = fs::OpenOptions::new().append(true).create(true).open(&path).and_then(|mut f| f.write_all(text.as_bytes()));
        if written.is_err() {
            return;
        }
        row.log_bytes += text.len() as u64;
        if row.log_bytes > MAX_LOG_FILE_BYTES {
            let Ok(content) = fs::read(&path) else { return };
            let keep = &content[content.len().saturating_sub(MAX_OUTPUT_BYTES as usize)..];
            if fs::write(&path, keep).is_ok() {
                row.log_bytes = keep.len() as u64;
            }
        }
    }

    /// `followLog`: the file's gains go into the buffer once a second.
    pub(crate) fn follow_log(&self, state: &mut State, id: &str, path: &Path, offset: u64) {
        state.tails.insert(id.to_string(), self.host.open_tail(path, offset));
        if state.ticking {
            return;
        }
        state.ticking = true;
        let me = self.me.clone();
        std::thread::Builder::new().name("command-tails".into()).spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let Some(commands) = me.upgrade() else { return };
            if !commands.tick_tails() {
                return;
            }
        }).expect("a thread starts");
    }

    /// `pumpTail`. True when there was something.
    pub(crate) fn pump_tail(&self, state: &mut State, id: &str) -> bool {
        let followed = self.pump_follow(state, id);
        let Some(mut tail) = state.tails.remove(id) else { return followed };
        let (text, skipped) = tail.read();
        let Some(row) = state.row_mut(id) else {
            state.tails.insert(id.to_string(), tail);
            return followed;
        };
        if skipped > 0 {
            self.append_row(row, true, &skipped_line(skipped), false);
        }
        self.append_row(row, true, &text, false);
        if row.cmd.is_some() && tail.offset() > MAX_LOG_FILE_BYTES {
            tail.shrink(MAX_OUTPUT_BYTES);
        }
        state.tails.insert(id.to_string(), tail);
        !text.is_empty() || skipped > 0 || followed
    }

    /// `followOf`: what a command names as its stdout, read before it starts.
    pub(crate) fn follow_of(&self, command: &str, cwd: &str) -> StdoutFile {
        follow_fields(self.host.stdout_target_of(command, cwd), |path| fs::metadata(path).map(|m| m.len()).unwrap_or(0))
    }

    /// Lines of the followed file into the buffer, whole.
    fn insert_followed(&self, state: &mut State, id: &str, text: &str) {
        let tailed = state.tails.contains_key(id);
        let Some(row) = state.row_mut(id) else { return };
        let chunk = format!("{}{text}", row.follow_pending);
        let Some(cut) = chunk.rfind('\n') else {
            row.follow_pending = chunk;
            return;
        };
        row.follow_pending = chunk[cut + 1..].to_string();
        let own = std::mem::take(&mut row.pending_line);
        self.append_row(row, tailed, &chunk[..=cut], false);
        row.pending_line = own;
    }

    fn pump_follow(&self, state: &mut State, id: &str) -> bool {
        let Some(mut tail) = state.follow_tails.remove(id) else { return false };
        match followable(tail.path()) {
            None => {
                state.follow_tails.insert(id.to_string(), tail);
                return false;
            }
            // A FIFO would block the open: never read, forgotten.
            Some(false) => return false,
            Some(true) => {}
        }
        let (text, skipped) = tail.read();
        state.follow_tails.insert(id.to_string(), tail);
        if skipped > 0 {
            self.insert_followed(state, id, &skipped_line(skipped));
        }
        if !text.is_empty() {
            self.insert_followed(state, id, &text);
        }
        !text.is_empty() || skipped > 0
    }

    /// `startFollow`.
    pub(crate) fn start_follow(&self, state: &mut State, id: &str) {
        let Some(follow) = state.row(id).and_then(|r| r.cmd.as_ref()).and_then(|c| c.follow.clone()) else { return };
        state.follow_tails.insert(id.to_string(), self.host.open_tail(Path::new(&follow.path), follow.from));
    }

    /// `resumeFollow`: a re-adopted command's stdout file back into the buffer.
    pub(crate) fn resume_follow(&self, state: &mut State, id: &str) {
        let Some(row) = state.row_mut(id) else { return };
        let (command, project) = (row.command.clone(), row.project_path.clone());
        let Some(cmd) = row.cmd.as_mut() else { return };
        if cmd.follow.is_none() && cmd.unfollowed.is_none() {
            let file = self.follow_of(&command, &project);
            cmd.follow = file.follow;
            cmd.unfollowed = file.unfollowed;
        }
        let Some(follow) = cmd.follow.clone() else { return };
        let path = Path::new(&follow.path);
        if followable(path) == Some(false) {
            return;
        }
        let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        // Smaller than where the run started: truncated since, all of it is this run's.
        let start = if size < follow.from { 0 } else { follow.from.max(size.saturating_sub(MAX_OUTPUT_BYTES)) };
        let mut tail = self.host.open_tail(path, start);
        let (text, _) = tail.read();
        state.follow_tails.insert(id.to_string(), tail);
        // Cut inside the file: its first line is a fragment.
        let shown = if start > follow.from && start > 0 { text.find('\n').map_or(text.as_str(), |at| &text[at + 1..]) } else { &text };
        self.insert_followed(state, id, shown);
    }

    /// `endFollow`: the log becomes what the panel showed.
    pub(crate) fn end_follow(&self, state: &mut State, id: &str) {
        if state.row(id).and_then(|r| r.cmd.as_ref()).and_then(|c| c.follow.as_ref()).is_none() {
            return;
        }
        self.pump_follow(state, id);
        if state.row(id).is_some_and(|r| !r.follow_pending.is_empty()) {
            self.insert_followed(state, id, "\n");
        }
        state.follow_tails.remove(id);
        let Some(row) = state.row_mut(id) else { return };
        row.follow_pending.clear();
        let mut lines = row.output.join("\n");
        if !row.output.is_empty() {
            lines.push('\n');
        }
        lines.push_str(&row.pending_line);
        if let Err(error) = self.host.write_file_atomic(&self.log_path(id), &lines) {
            eprintln!("[processes] saving the log of {id} failed: {error}");
        }
    }

    /// `tickTails`. False when no file is followed any more.
    pub(crate) fn tick_tails(&self) -> bool {
        self.with(|state, effects: &mut Effects| {
            let attached = self.attached.load(Ordering::Relaxed);
            let live: Vec<(String, bool)> = state.running.iter().filter(|r| state.tails.contains_key(&r.process_id)).map(|r| (r.process_id.clone(), r.is_person_run())).collect();
            for (id, person) in &live {
                if attached && *person {
                    effects.push(Effect::RunAlive(id.clone()));
                }
                if self.pump_tail(state, id) && attached {
                    self.notify_script_output(state, id);
                }
            }
            if live.is_empty() {
                state.ticking = false;
            }
            !live.is_empty()
        })
    }
}

/// `rememberEnd`: the list keeps only `MAX_RECENT` ended rows.
pub(crate) fn remember_end(state: &mut State, end: ForgottenEnd) {
    match state.forgotten.iter_mut().find(|e| e.process_id == end.process_id) {
        Some(existing) => *existing = end,
        None => state.forgotten.push(end),
    }
    let over = state.forgotten.len().saturating_sub(MAX_FORGOTTEN);
    state.forgotten.drain(..over);
}
