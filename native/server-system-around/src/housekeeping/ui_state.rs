//! `services/ui-state-backup.ts` (reads `ui_state`, writes files) and
//! `services/ui-state-canonical-repair.ts` (plans; the table's owner writes).

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{self, types::ValueRef, Connection};

use super::ports::{KeyRename, PaneStore};
use super::util::mtime_ms;

/// The first snapshot is one interval after boot.
pub const BACKUP_EVERY: Duration = Duration::from_secs(5 * 60);
pub const RETENTION: usize = 24;

fn cell(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => i.into(),
        ValueRef::Real(f) => f.into(),
        ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
        ValueRef::Blob(b) => b.iter().map(|x| Value::from(*x)).collect(),
    }
}

fn rows(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    let columns = ["key", "value", "payload_version", "server_seq", "updated_at"];
    let mut statement = db.prepare("SELECT key, value, payload_version, server_seq, updated_at FROM ui_state")?;
    let rows = statement.query_map([], |row| {
        let mut out = serde_json::Map::new();
        for (i, name) in columns.iter().enumerate() {
            out.insert((*name).into(), cell(row.get_ref(i)?));
        }
        Ok(Value::Object(out))
    })?;
    rows.collect()
}

/// One snapshot of the whole table into `<topics home>/ui-state-backups`, then
/// only the newest [`RETENTION`] files are kept.
pub fn snapshot(db: &Connection, topics_home: &Path, now: i64) -> Result<std::path::PathBuf, String> {
    let dir = topics_home.join("ui-state-backups");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let rows = rows(db).map_err(|e| e.to_string())?;
    let at = iso_time(now);
    let path = dir.join(format!("{}.json", at.replace([':', '.'], "-")));
    let tmp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(&tmp)
        .and_then(|mut f| std::io::Write::write_all(&mut f, stringify(&json!({ "at": at, "rows": rows })).as_bytes()))
        .and_then(|_| std::fs::rename(&tmp, &path))
        .map_err(|e| e.to_string())?;
    // Retention: a failure here is not fatal.
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut all: Vec<(f64, std::path::PathBuf)> = entries
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
            .filter_map(|e| Some((mtime_ms(&e.metadata().ok()?), e.path())))
            .collect();
        all.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (_, old) in all.into_iter().skip(RETENTION) {
            let _ = std::fs::remove_file(old);
        }
    }
    Ok(path)
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RepairReport {
    pub pairs: Vec<(String, String)>,
    pub renamed: Vec<KeyRename>,
    pub dropped: Vec<String>,
}

/// Boot repair of the pane store on disk: raw project paths become canonical.
/// Idempotent: a second run finds no raw path.
pub fn repair_canonical_pane_state(store: &dyn PaneStore, now: i64) -> Result<RepairReport, String> {
    let Some(raw) = store.pane_store() else { return Ok(RepairReport::default()) };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { return Ok(RepairReport::default()) };
    let (value, pairs) = store.canonical_snapshot(&parsed, now);
    if pairs.is_empty() {
        return Ok(RepairReport::default());
    }
    let renames = store.key_renames(&pairs);
    let (renamed, dropped) = store.rewrite(stringify(&value), &renames)?;
    Ok(RepairReport { pairs, renamed, dropped })
}
