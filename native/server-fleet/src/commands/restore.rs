//! `routes/processes-restore.ts`: the registry of the previous life, re-adopted.

use std::collections::HashSet;
use std::fs;

use serde_json::Value;
use topics_server_core::js;

use super::output::remember_end;
use super::groups::identity_matches;
use super::persist::{dated_as, is_lstart, pid_start_time, readopt_verdict};
use super::process::parse_iso_ms;
use super::state::{CommandMeta, Commands, Effect, Effects, Follow, ForgottenEnd, ScriptProcess, State, Status, MAX_OUTPUT_BYTES};

const SEVEN_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// A persisted row; `None` for what has not the shape of one (Bun keeps it as is).
fn row_of(value: &Value) -> Option<ScriptProcess> {
    let mut row: ScriptProcess = serde_json::from_value(value.clone()).ok()?;
    if let Some(cmd) = row.cmd.as_mut() {
        cmd.closing = Some(false);
    }
    Some(row)
}

impl Commands {
    /// The log's last bytes back into the buffer; the size of the file.
    fn load_log_file(&self, row: &mut ScriptProcess) -> Option<u64> {
        let (text, size) = self.host.read_file_end(&self.log_path(&row.process_id), MAX_OUTPUT_BYTES)?;
        let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
        row.pending_line = lines.pop().unwrap_or_default();
        row.output = lines;
        row.output_bytes = text.encode_utf16().count() as u64;
        Some(size)
    }

    /// `recallScript`: a run the list has dropped, rebuilt from its remembered
    /// end and its log on disk (CMDRUN-08). For reading only: it is not put back.
    pub fn recalled_row(&self, process_id: &str) -> Option<ScriptProcess> {
        let end = self.forgotten_end(process_id)?;
        let owner = end.owner?;
        let cmd = CommandMeta {
            origin: owner.origin,
            timed_out: owner.cap_stop_minutes.map(|_| true),
            cap_minutes: owner.cap_stop_minutes,
            follow: owner.follows.map(|path| Follow { path, from: 0 }),
            ..Default::default()
        };
        let mut row = ScriptProcess {
            process_id: end.process_id,
            script_name: owner.script_name,
            project_path: owner.project_path,
            status: end.status,
            exit_code: end.exit_code,
            stopped: end.stopped == Some(true),
            started_at: end.started_at,
            completed_at: end.completed_at,
            cmd: Some(cmd),
            ..Default::default()
        };
        if self.load_log_file(&mut row).is_none() {
            row.output = vec!["[log no longer on disk: only the outcome is known]".into()];
            row.output_bytes = row.output[0].len() as u64;
        }
        self.flush_pending_line(&mut row);
        Some(row)
    }

    /// `loadProcessRegistry`: once per process.
    pub(crate) fn load_locked(&self, state: &mut State, effects: &mut Effects) {
        if state.loaded {
            return;
        }
        state.loaded = true;
        self.restore(state, effects);
        if let Err(error) = fs::create_dir_all(self.dir.join("scripts")) {
            eprintln!("[processes] persist dir init failed (non-fatal): {error}");
        }
    }

    pub fn load_registry(&self) {
        self.with(|state, effects| self.load_locked(state, effects));
    }

    /// A command scheduled by the engine is adopted on its group's identity.
    fn adopt(&self, row: &ScriptProcess) -> bool {
        if row.is_job_run() {
            return !self.host.job_group_is_dead(self.groups.get(&row.process_id).as_ref());
        }
        let Some(stored) = row.pid_lstart.as_deref() else { return false };
        if !is_lstart(stored) {
            return readopt_verdict(row.pid, Some(stored), pid_start_time);
        }
        row.pid.filter(|pid| *pid > 0).is_some_and(|pid| dated_as(pid, stored, &row.started_at)) || self.leads_its_group(row)
    }

    /// The registry of the groups already held what the kernel says of the leader: with the
    /// clock corrected meanwhile, or the zone changed, a row of an earlier server is known by that.
    fn leads_its_group(&self, row: &ScriptProcess) -> bool {
        self.groups.get(&row.process_id).is_some_and(|group| Some(group.leader_pid) == row.pid && identity_matches(&group))
    }

    fn restore(&self, state: &mut State, effects: &mut Effects) {
        self.flush_locked(state);
        let Some(data) = self.host.read_json_state_file(&self.persist_path(), "processes") else { return };
        let list = |key: &str| data.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();

        for end in list("ended") {
            if let Ok(end) = serde_json::from_value::<ForgottenEnd>(end.clone()) {
                remember_end(state, end);
            }
        }
        for mut row in list("recent").iter().filter_map(row_of) {
            self.load_log_file(&mut row);
            self.flush_pending_line(&mut row);
            if row.cmd.as_ref().is_some_and(|c| c.wake) {
                effects.push(Effect::Wake(row.process_id.clone()));
            }
            state.recent.push(row);
        }
        // Commands found dead are closed after the loop: closing saves, and a
        // save from inside it would drop the rows not reached yet.
        let mut ended = Vec::new();
        for mut row in list("running").iter().filter_map(row_of) {
            let id = row.process_id.clone();
            if self.adopt(&row) {
                row.status = Status::Running;
                if row.pid_lstart.as_deref().is_some_and(is_lstart) {
                    row.pid_lstart = row.pid.and_then(pid_start_time).or(row.pid_lstart);
                }
                let log_bytes = self.load_log_file(&mut row);
                if log_bytes.is_none() {
                    row.output = vec!["[server restarted: previous output lost]".into()];
                    row.output_bytes = 40;
                }
                let (cmd_wake, pid) = (row.cmd.as_ref().map(|c| c.wake), row.pid_u32());
                state.insert_running(row);
                if let Some(wake) = cmd_wake {
                    let path = self.log_path(&id);
                    self.follow_log(state, &id, &path, log_bytes.unwrap_or(0));
                    self.resume_follow(state, &id);
                    if !wake {
                        effects.push(Effect::KickServices);
                    }
                }
                if let Some(pid) = pid {
                    self.watch_adopted(pid, id);
                }
            } else if row.cmd.is_some() {
                row.status = Status::Running;
                self.load_log_file(&mut row);
                state.insert_running(row);
                self.resume_follow(state, &id);
                ended.push(id);
            } else {
                row.status = Status::Error;
                row.completed_at = row.completed_at.filter(|c| !c.is_empty()).or_else(|| Some(js::iso_time(js::now_ms())));
                row.exit_code = row.exit_code.or(Some(-1));
                self.load_log_file(&mut row);
                self.push_recent(state, row);
            }
        }
        for id in &ended {
            self.finish_locked(state, effects, id, true);
        }
        self.sweep_old_files(state, &ended.into_iter().collect());
    }

    fn watch_adopted(&self, pid: u32, id: String) {
        let me = self.me.clone();
        self.host.watch_exit(
            pid,
            Box::new(move || {
                if let Some(commands) = me.upgrade() {
                    commands.adopted_gone(&id);
                }
            }),
        );
    }

    fn adopted_gone(&self, id: &str) {
        self.with(|state, effects| {
            let Some(row) = state.running(id) else { return };
            if row.cmd.is_some() {
                self.finish_locked(state, effects, id, false);
                return;
            }
            let Some(mut row) = state.take_running(id) else { return };
            row.status = Status::Done;
            row.completed_at = Some(js::iso_time(js::now_ms()));
            self.push_recent(state, row);
            self.save(state);
            self.broadcast(state, effects);
        });
    }

    /// Log and side files of runs ended more than seven days ago.
    fn sweep_old_files(&self, state: &State, closed_now: &HashSet<String>) {
        let Ok(entries) = fs::read_dir(self.dir.join("scripts")) else { return };
        let now = js::now_ms();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some((id, extension)) = name.rsplit_once('.') else { continue };
            if !matches!(extension, "log" | "exit" | "err" | "in" | "timeout") {
                continue;
            }
            if state.running(id).is_some() || closed_now.contains(id) || self.groups.get(id).is_some() {
                continue;
            }
            let completed = state
                .recent
                .iter()
                .find(|r| r.process_id == id)
                .map(|r| r.completed_at.as_deref())
                .unwrap_or_else(|| state.forgotten.iter().find(|e| e.process_id == id).and_then(|e| e.completed_at.as_deref()))
                .filter(|c| !c.is_empty());
            if completed.and_then(parse_iso_ms).is_some_and(|at| now - at < SEVEN_DAYS_MS) {
                continue;
            }
            let _ = fs::remove_file(entry.path());
        }
    }
}
