//! `server/services/card-evidence.ts`: the end of a card's evidence folder. A
//! comment or a preview holds a path, not a copy: before the folder goes, every
//! file the card still points at is copied to its attachments and the stored paths
//! follow it. Texts and prompts are copied too: they are never thrown away. What is
//! left goes to the Trash.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::Db;

use super::gate::TrashDoor;

const KEPT_TEXT: [&str; 4] = ["md", "markdown", "txt", "prompt"];

/// Table, column, and the column that names the card.
const COLUMNS: [(&str, &str, &str); 6] = [
    ("tasks", "preview_image", "id"),
    ("tasks", "preview_rejected", "id"),
    ("tasks", "description", "id"),
    ("tasks", "delivery_summary", "id"),
    ("task_comments", "media", "task_id"),
    ("task_comments", "content", "task_id"),
];

/// Screenshots, comparisons, frames and temporary files of a card. Under `media/`,
/// so they can be attached as they are.
pub fn card_evidence_dir(data_dir: &Path, task_id: &str) -> PathBuf {
    data_dir.join("media").join("card-evidence").join(task_id)
}

/// Where the files a card still points at are copied before its evidence goes.
pub fn card_attachments_dir(data_dir: &Path, task_id: &str) -> PathBuf {
    data_dir.join("media").join("card-attachments").join(task_id)
}

struct Stored {
    table: &'static str,
    column: &'static str,
    rowid: i64,
    was: String,
    value: String,
}

fn stored(db: &Connection, task_id: &str) -> rusqlite::Result<Vec<Stored>> {
    let mut out = Vec::new();
    for (table, column, key) in COLUMNS {
        // `id` of a table is a constant of this file: nothing outside is in the query.
        let present: i64 = db.query_row("SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?", [table, column], |r| r.get(0))?;
        if present == 0 {
            continue;
        }
        let mut query = db.prepare(&format!("SELECT rowid, {column} FROM {table} WHERE {key} = ?"))?;
        let rows = query.query_map([task_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, rusqlite::types::Value>(1)?)))?;
        for row in rows {
            if let (rowid, rusqlite::types::Value::Text(value)) = row? {
                if !value.is_empty() {
                    out.push(Stored { table, column, rowid, was: value.clone(), value });
                }
            }
        }
    }
    Ok(out)
}

/// A path as JSON escapes it, as a plain column holds it, and with forward slashes.
fn spellings(path: &Path) -> [String; 3] {
    let plain = path.to_string_lossy().into_owned();
    let quoted = topics_server_core::js::stringify(&plain.as_str().into());
    [quoted[1..quoted.len() - 1].to_owned(), plain.clone(), plain.replace('\\', "/")]
}

fn files_under(dir: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            files_under(&entry.path(), out)?;
        } else if kind.is_file() {
            out.push(entry.path());
        }
    }
    Ok(())
}

fn keep_what_is_named(db: &Db, task_id: &str, dir: &Path, attachments: &Path) -> Result<(), String> {
    let mut rows = db.read_blocking(|c| stored(c, task_id)).map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    files_under(dir, &mut files).map_err(|e| e.to_string())?;
    // The longest first: `a.png` is also the start of `a.png.bak`, whose name it would rewrite.
    files.sort_by_key(|file| std::cmp::Reverse(file.as_os_str().len()));
    for file in files {
        let from = spellings(&file);
        let named = rows.iter().any(|r| from.iter().any(|name| r.value.contains(name)));
        let text = file.extension().is_some_and(|e| KEPT_TEXT.contains(&e.to_string_lossy().to_lowercase().as_str()));
        if !named && !text {
            continue;
        }
        let to = attachments.join(file.strip_prefix(dir).unwrap_or(&file));
        let copied = to.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::copy(&file, &to));
        copied.map_err(|e| e.to_string())?;
        for row in &mut rows {
            for (name, into) in from.iter().zip(spellings(&to)) {
                row.value = row.value.replace(name, &into);
            }
        }
    }
    let changed: Vec<Stored> = rows.into_iter().filter(|r| r.value != r.was).collect();
    if changed.is_empty() {
        return Ok(());
    }
    let written = db.write_blocking(|c| {
        let all = c.unchecked_transaction()?;
        for r in &changed {
            // A text somebody rewrote meanwhile is theirs: the folder then stays.
            let n = all.execute(&format!("UPDATE {} SET {c} = ?1 WHERE rowid = ?2 AND {c} = ?3", r.table, c = r.column), rusqlite::params![r.value, r.rowid, r.was])?;
            if n == 0 {
                return Ok(false);
            }
        }
        all.commit().map(|()| true)
    });
    match written {
        Ok(true) => Ok(()),
        Ok(false) => Err("la card è cambiata mentre si copiavano i suoi allegati".into()),
        Err(error) => Err(error.to_string()),
    }
}

/// `None` when the folder is gone (or never existed), else why it stays.
pub fn remove_card_evidence(db: &Db, task_id: &str, dir: &Path, attachments: &Path, trash: &TrashDoor) -> Option<String> {
    if !dir.exists() {
        return None;
    }
    if let Err(error) = keep_what_is_named(db, task_id, dir, attachments) {
        return Some(format!("lettura fallita: {error}"));
    }
    leave_marked(dir, trash)
}

/// Inside an evidence folder that went to the Trash. Found in its place with this, it was
/// taken out again by a person: the round at the start of the server leaves it alone.
pub(super) const LEFT_ONCE: &str = ".topics-removed";

/// Into the Trash with its mark. `None` when it is gone, else why it stays, without the mark.
pub(super) fn leave_marked(dir: &Path, trash: &TrashDoor) -> Option<String> {
    let mark = dir.join(LEFT_ONCE);
    let _ = fs::write(&mark, "");
    let why = match trash(dir) {
        Err(error) => format!("Cestino: {error}"),
        Ok(()) if dir.exists() => "Cestino: la cartella è ancora lì".to_owned(),
        Ok(()) => return None,
    };
    let _ = fs::remove_file(&mark);
    Some(why)
}
