//! Where a project is born in the sidebar's folders (PROJECT-FILING-01). Filing is done
//! once, when the row is created: whoever moves it out later is not overruled.

use topics_server_core::rusqlite::{self, params, Connection};

/// Siblings needed to say «this directory goes in that folder».
const NEIGHBOURS_MIN: usize = 2;

fn segments(path: &str) -> Vec<&str> {
    path.split(['/', '\\']).filter(|s| !s.is_empty()).collect()
}

/// The folder most of `filed` sit in: more than half of them, at least `min`.
fn majority<'a>(filed: &[&(Vec<&str>, &'a str)], min: usize) -> Option<&'a str> {
    filed.iter().map(|(_, folder)| *folder).find(|folder| {
        let count = filed.iter().filter(|(_, f)| f == folder).count();
        count >= min && count * 2 > filed.len()
    })
}

/// The folder of the projects around `path`, `None` when they do not agree.
/// A directory that holds filed projects follows them. Otherwise the nearest
/// directory above with filed projects decides, and nothing wider than it.
fn folder_for<'a>(path: &[&str], filed: &[(Vec<&str>, &'a str)]) -> Option<&'a str> {
    // Already filed, or inside a filed project: it is drawn there.
    if filed.iter().any(|(at, _)| path.starts_with(at)) {
        return None;
    }
    let under = |dir: &[&str]| filed.iter().filter(|(at, _)| at.starts_with(dir)).collect::<Vec<_>>();
    let inside = under(path);
    if !inside.is_empty() {
        return majority(&inside, 1);
    }
    let around = (1..path.len()).rev().map(|depth| under(&path[..depth])).find(|found| !found.is_empty())?;
    majority(&around, NEIGHBOURS_MIN)
}

fn file(db: &Connection, path: &str) -> rusqlite::Result<()> {
    let rows: Vec<(String, String)> = db
        .prepare("SELECT item_key, folder_id FROM sidebar_folder_items WHERE item_key LIKE 'project:%' ORDER BY item_key")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let filed: Vec<(Vec<&str>, &str)> = rows.iter().map(|(key, folder)| (segments(&key["project:".len()..]), folder.as_str())).collect();
    let Some(folder) = folder_for(&segments(path), &filed) else { return Ok(()) };
    db.execute(
        "INSERT OR IGNORE INTO sidebar_folder_items (item_key, folder_id, position)
         SELECT ?1, id, 1 + MAX(
           COALESCE((SELECT MAX(position) FROM sidebar_folder_items WHERE folder_id = ?2), -1),
           COALESCE((SELECT MAX(position) FROM sidebar_folders WHERE parent_id = ?2), -1))
         FROM sidebar_folders WHERE id = ?2",
        params![format!("project:{path}"), folder],
    )?;
    Ok(())
}

/// Called right after a project row is inserted. A failure is logged and the
/// project stays on the first level: registering it must not depend on this.
pub fn file_newborn(db: &Connection, path: &str) {
    if let Err(error) = file(db, path) {
        eprintln!("[projects] not filed in a sidebar folder: {error}");
    }
}
