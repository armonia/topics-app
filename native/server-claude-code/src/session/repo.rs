//! `lib/claude-session-repo.ts`: the `claude_code_sessions` rows. This area only
//! updates rows; the provider and the routes insert and delete them.

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_core::rusqlite::{self, params, types::ValueRef, Connection, Params, Row};
use topics_server_core::{js, Db};

use super::jsval::{self, truthy};
use super::state::{phase_name, ALL_PHASES};
use crate::api::{Error, Phase, SessionState};

const ACTIVE: &str = "'starting','running','tool-running','awaiting-user','awaiting-approval','paused','watching'";

fn text(row: &Row, column: &str) -> rusqlite::Result<Option<String>> {
    Ok(match row.get_ref(column)? {
        ValueRef::Null => None,
        ValueRef::Integer(i) => Some(i.to_string()),
        ValueRef::Real(f) => Some(js::number(f)),
        ValueRef::Text(t) | ValueRef::Blob(t) => Some(String::from_utf8_lossy(t).into_owned()),
    })
}

fn integer(row: &Row, column: &str) -> rusqlite::Result<Option<u64>> {
    Ok(match row.get_ref(column)? {
        ValueRef::Integer(i) => Some(u64::try_from(i).unwrap_or(0)),
        ValueRef::Real(f) => Some(f as u64),
        _ => None,
    })
}

fn row_to_state(row: &Row) -> rusqlite::Result<SessionState> {
    let ms = |column: &str| -> rusqlite::Result<i64> { Ok(text(row, column)?.and_then(|s| jsval::date_parse(&s)).unwrap_or(0)) };
    let json = |column: &str| -> rusqlite::Result<Option<Value>> {
        Ok(text(row, column)?.filter(|s| !s.is_empty()).and_then(|s| jsval::parse(&s)))
    };
    let phase = text(row, "phase")?.unwrap_or_default();
    let updated_at = ms("updated_at")?;
    let phase_updated_at = ms("phase_updated_at")?;
    Ok(SessionState {
        session_key: text(row, "session_key")?,
        claude_session_id: text(row, "claude_session_id")?.unwrap_or_default(),
        phase: ALL_PHASES.iter().find(|(_, n)| *n == phase).map_or(Phase::Dormant, |(p, _)| *p),
        phase_updated_at: if phase_updated_at != 0 { phase_updated_at } else { updated_at },
        turn_started_at: None,
        jsonl_path: text(row, "jsonl_path")?,
        jsonl_offset: integer(row, "jsonl_offset")?.unwrap_or(0),
        import_offset: integer(row, "import_offset")?,
        pending_approval: json("pending_approval_json")?,
        last_tool: json("last_tool_json")?,
        last_hook_at: match text(row, "last_hook_at")?.filter(|s| !s.is_empty()) {
            Some(_) => Some(ms("last_hook_at")?),
            None => None,
        },
        rev: integer(row, "rev")?.unwrap_or(0),
        error: json("error_json")?,
        monitor_armed: None,
        created_at: ms("created_at")?,
        updated_at,
    })
}

fn select(db: &Connection, tail: &str, args: impl Params) -> rusqlite::Result<Vec<SessionState>> {
    let mut stmt = db.prepare_cached(&format!("SELECT * FROM claude_code_sessions {tail}"))?;
    let rows = stmt.query_map(args, row_to_state)?;
    rows.collect()
}

pub struct Repo {
    db: Db,
    /// To drive [`Db::write`] from the tracker's synchronous methods.
    runtime: Handle,
}

impl Repo {
    pub fn new(db: Db, runtime: Handle) -> Self {
        Self { db, runtime }
    }

    fn read(&self, tail: &str, args: impl Params) -> Result<Vec<SessionState>, Error> {
        self.db.read_blocking(|c| select(c, tail, args)).map_err(|e| Error(e.to_string()))
    }

    fn write(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<usize> + Send + 'static) -> Result<bool, Error> {
        let run = || self.runtime.block_on(self.db.write(change));
        // Inside the runtime `block_on` needs the thread handed over first.
        let done = if Handle::try_current().is_ok() { tokio::task::block_in_place(run) } else { run() };
        done.map(|n| n > 0).map_err(|e| Error(e.to_string()))
    }

    pub fn load_by_claude_session_id(&self, id: &str) -> Result<Option<SessionState>, Error> {
        Ok(self.read("WHERE claude_session_id = ?", [id])?.into_iter().next())
    }

    pub fn load_by_session_key(&self, key: &str) -> Result<Option<SessionState>, Error> {
        Ok(self.read("WHERE session_key = ?", [key])?.into_iter().next())
    }

    pub fn list_all(&self) -> Result<Vec<SessionState>, Error> {
        self.read("ORDER BY updated_at DESC", [])
    }

    pub fn list_active(&self) -> Result<Vec<SessionState>, Error> {
        self.read(&format!("WHERE phase IN ({ACTIVE}) ORDER BY phase_updated_at DESC NULLS LAST"), [])
    }

    pub fn list_live(&self) -> Result<Vec<SessionState>, Error> {
        self.read(&format!("WHERE phase IN ({ACTIVE},'dormant') ORDER BY phase_updated_at DESC NULLS LAST"), [])
    }

    pub fn list_importable(&self) -> Result<Vec<SessionState>, Error> {
        self.read("WHERE import_offset IS NOT NULL AND jsonl_path IS NOT NULL ORDER BY updated_at DESC", [])
    }

    pub fn is_transcript_path_taken(&self, path: &str, except_session_key: &str) -> Result<bool, Error> {
        Ok(!self.read("WHERE jsonl_path = ? AND session_key IS NOT ? LIMIT 1", [path, except_session_key])?.is_empty())
    }

    /// Does not touch `import_offset`, which has its own writer.
    pub fn update(&self, s: &SessionState) -> Result<bool, Error> {
        let Some(key) = s.session_key.clone().filter(|k| !k.is_empty()) else { return Ok(false) };
        let json = |v: &Option<Value>| v.as_ref().filter(|v| truthy(v)).map(js::stringify);
        let (approval, tool, error) = (json(&s.pending_approval), json(&s.last_tool), json(&s.error));
        let hook_at = s.last_hook_at.filter(|at| *at != 0).map(js::iso_time);
        let s = s.clone();
        self.write(move |c| {
            c.execute(
                "UPDATE claude_code_sessions SET claude_session_id = ?, updated_at = ?, phase = ?, phase_updated_at = ?, \
                 jsonl_path = ?, jsonl_offset = ?, pending_approval_json = ?, last_tool_json = ?, last_hook_at = ?, rev = ?, \
                 error_json = ? WHERE session_key = ?",
                params![
                    s.claude_session_id,
                    js::iso_time(s.updated_at),
                    phase_name(s.phase),
                    js::iso_time(s.phase_updated_at),
                    s.jsonl_path,
                    s.jsonl_offset as i64,
                    approval,
                    tool,
                    hook_at,
                    s.rev as i64,
                    error,
                    key
                ],
            )
        })
    }

    pub fn set_import_offset(&self, session_key: &str, offset: u64) -> Result<bool, Error> {
        let key = session_key.to_string();
        self.write(move |c| {
            c.execute("UPDATE claude_code_sessions SET import_offset = ? WHERE session_key = ?", params![offset as i64, key])
        })
    }

    /// Path and both cursors at once, only if the path is still `from_path`.
    pub fn relink_transcript(
        &self,
        session_key: &str,
        from_path: &str,
        to_path: &str,
        claude_session_id: &str,
        offset: u64,
        updated_at: i64,
    ) -> Result<bool, Error> {
        let [key, from, to, id] = [session_key, from_path, to_path, claude_session_id].map(str::to_string);
        self.write(move |c| {
            c.execute(
                "UPDATE claude_code_sessions SET jsonl_path = ?, jsonl_offset = ?, import_offset = ?, claude_session_id = ?, \
                 updated_at = ? WHERE session_key = ? AND jsonl_path = ?",
                params![to, offset as i64, offset as i64, id, js::iso_time(updated_at), key, from],
            )
        })
    }
}
