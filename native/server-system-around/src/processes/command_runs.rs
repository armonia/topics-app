//! `lib/command-runs.ts`: the rows of `command_runs`, a command of a reply run
//! by a person. The functions take the connection of whoever owns the table: it
//! moves to Rust only together with the process registry.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::json;
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result};

use super::jsish;
use super::ports::{CommandFilesPort, FramePort};

pub const RUN_OUTPUT_MAX_BYTES: usize = 256 * 1024;

/// The end of an output that fits in `max_bytes`, and how many lines were left out.
pub fn tail_for_storage(lines: &[String], already_dropped: i64, max_bytes: usize) -> (String, i64) {
    let mut bytes = 0;
    let mut from = lines.len();
    while from > 0 {
        let size = lines[from - 1].len() + usize::from(from < lines.len());
        if bytes + size > max_bytes {
            break;
        }
        bytes += size;
        from -= 1;
    }
    if from == lines.len() && from > 0 {
        let last = lines[from - 1].as_bytes();
        let mut cut = last.len().saturating_sub(max_bytes);
        while cut < last.len() && last[cut] & 0xc0 == 0x80 {
            cut += 1;
        }
        return (String::from_utf8_lossy(&last[cut..]).into_owned(), already_dropped + from as i64 - 1);
    }
    (lines[from..].join("\n"), already_dropped + from as i64)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRun {
    pub id: String,
    pub session_key: String,
    pub message_id: String,
    pub block_key: i64,
    pub command: String,
    pub cwd: String,
    pub started_at: String,
    pub author_device_id: Option<String>,
}

pub fn insert_run(db: &Connection, run: &NewRun) -> Result<()> {
    db.execute(
        "INSERT INTO command_runs (id, session_key, message_id, block_key, command, cwd, status, started_at, author_device_id)
     VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)",
        params![run.id, run.session_key, run.message_id, run.block_key, run.command, run.cwd, run.started_at, run.author_device_id],
    )?;
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEnd {
    pub status: String,
    pub exit_code: Option<i64>,
    pub ended_at: String,
    pub output: String,
    pub dropped_lines: i64,
}

/// Closes a run that is still `running`; true when a row changed.
pub fn close_run(db: &Connection, id: &str, end: &RunEnd) -> Result<bool> {
    let changed = db.execute(
        "UPDATE command_runs SET status = ?, exit_code = ?, ended_at = ?, output = ?, dropped_lines = ?
     WHERE id = ? AND status = 'running'",
        params![end.status, end.exit_code, end.ended_at, end.output, end.dropped_lines, id],
    )?;
    Ok(changed > 0)
}

const ALIVE_NOTE_MS: i64 = 5_000;

pub fn run_last_output_at(db: &Connection, id: &str) -> Result<Option<String>> {
    Ok(db.query_row("SELECT last_output_at FROM command_runs WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten())
}

fn run_owner(db: &Connection, id: &str) -> Result<Option<(String, String)>> {
    db.query_row("SELECT session_key, message_id FROM command_runs WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRun {
    pub run_id: String,
    pub block_key: i64,
    pub command: String,
    pub cwd: String,
    pub status: String,
    pub exit_code: Option<i64>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub output: Option<String>,
    pub dropped_lines: i64,
}

/// For each block of a message of the session, its last run.
pub fn latest_runs(db: &Connection, session_key: &str, message_id: &str) -> Result<Vec<CommandRun>> {
    let mut statement = db.prepare(
        "SELECT id, block_key, command, cwd, status, exit_code, started_at, ended_at, output, dropped_lines
     FROM command_runs WHERE message_id = ? AND session_key = ? ORDER BY block_key, started_at DESC, rowid DESC",
    )?;
    let rows = statement.query_map([message_id, session_key], |r| {
        Ok(CommandRun {
            run_id: r.get(0)?,
            block_key: r.get(1)?,
            command: r.get(2)?,
            cwd: r.get(3)?,
            status: r.get(4)?,
            exit_code: r.get(5)?,
            started_at: r.get(6)?,
            ended_at: r.get(7)?,
            output: r.get(8)?,
            dropped_lines: r.get(9)?,
        })
    })?;
    let mut out: Vec<CommandRun> = Vec::new();
    for row in rows {
        let row = row?;
        if out.last().is_none_or(|last| last.block_key != row.block_key) {
            out.push(row);
        }
    }
    Ok(out)
}

/// The registry row a run closes with.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RegistryRow {
    pub process_id: String,
    pub stopped: bool,
    /// Stopped because the person refused the administrator password.
    pub cancelled: bool,
    pub exit_code: Option<i64>,
    pub completed_at: Option<String>,
    pub output: Vec<String>,
    pub dropped_lines: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LostRun {
    pub process_id: String,
    pub started_at: String,
    pub exit_path: String,
    pub log_path: String,
}

/// The runs of one server: it remembers when each last wrote that it was alive.
#[derive(Default)]
pub struct CommandRuns {
    alive_noted_at: HashMap<String, i64>,
}

impl CommandRuns {
    pub fn note_run_alive(&mut self, db: &Connection, id: &str, now: i64) {
        if self.alive_noted_at.get(id).is_some_and(|last| now - last < ALIVE_NOTE_MS) {
            return;
        }
        self.alive_noted_at.insert(id.to_string(), now);
        if let Err(error) = db.execute("UPDATE command_runs SET last_output_at = ? WHERE id = ? AND status = 'running'", params![iso_time(now), id]) {
            eprintln!("[command-runs] noting that {id} is alive failed: {error}");
        }
    }

    pub fn close_registry_run(&mut self, db: &Connection, frames: &dyn FramePort, row: &RegistryRow, now: i64) {
        let status = if row.cancelled {
            "cancelled"
        } else if row.stopped {
            "stopped"
        } else {
            match row.exit_code {
                None => "unknown",
                Some(0) => "done",
                Some(_) => "error",
            }
        };
        self.alive_noted_at.remove(&row.process_id);
        let (output, dropped_lines) = tail_for_storage(&row.output, row.dropped_lines.unwrap_or(0), RUN_OUTPUT_MAX_BYTES);
        let close = || -> Result<()> {
            let mut ended_at = row.completed_at.clone().unwrap_or_else(|| iso_time(now));
            let last_output = if status == "unknown" { run_last_output_at(db, &row.process_id)? } else { None };
            if let Some(last) = last_output {
                if matches!((jsish::parse_date(&last), jsish::parse_date(&ended_at)), (Some(a), Some(b)) if a > b) {
                    ended_at = last;
                }
            }
            // A refusal on the Mac keeps its code: the chat words it differently.
            let exit_code = if matches!(status, "done" | "error" | "cancelled") { row.exit_code } else { None };
            let end = RunEnd { status: status.into(), exit_code, ended_at, output, dropped_lines };
            if !close_run(db, &row.process_id, &end)? {
                return Ok(());
            }
            if let Some((session_key, message_id)) = run_owner(db, &row.process_id)? {
                frames.broadcast(json!({
                    "type": "command-run:updated", "sessionKey": session_key, "messageId": message_id,
                    "runId": row.process_id, "status": status,
                }));
            }
            Ok(())
        };
        if let Err(error) = close() {
            eprintln!("[command-runs] closing the run {} failed: {error}", row.process_id);
        }
    }

    /// Closes a run the registry no longer has, from what its files still say.
    pub fn close_lost_run(&mut self, db: &Connection, frames: &dyn FramePort, files: &dyn CommandFilesPort, run: &LostRun, now: i64) {
        let mut lines: Vec<String> = files
            .read_file_end(&run.log_path, RUN_OUTPUT_MAX_BYTES)
            .map(|text| text.split('\n').map(str::to_string).collect())
            .unwrap_or_default();
        if lines.last().is_some_and(String::is_empty) {
            lines.pop();
        }
        let row = RegistryRow {
            process_id: run.process_id.clone(),
            stopped: false,
            cancelled: false,
            exit_code: files.read_exit_code(&run.exit_path),
            completed_at: Some(files.ended_while_away(&run.exit_path, &run.log_path, &run.started_at)),
            output: lines,
            dropped_lines: None,
        };
        self.close_registry_run(db, frames, &row, now);
    }
}
