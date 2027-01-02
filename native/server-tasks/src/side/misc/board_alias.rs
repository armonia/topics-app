//! `server/lib/board-alias.ts`: a board id learned from an old path of a
//! project (a symlink) reads and moves as the board of the real path.

use std::path::{Path, PathBuf};

use topics_server_core::rusqlite::Connection;

use crate::ports::WritePorts;
use crate::pure::{board_base::project_id_for_path, js_text};

const SCAN_MIN_INTERVAL_MS: i64 = 30_000;
const MAX_ENTRIES_PER_DIR: usize = 5000;
const MAX_HOPS: usize = 5;

/// `canonicalProjectPath`: expanded, without trailing slashes, symlinks resolved.
pub fn canonical_project_path(path: &str, home: &Path) -> String {
    let raw = js_text::trim(path);
    if raw.is_empty() {
        return String::new();
    }
    let expanded = match raw.strip_prefix("~/") {
        Some(rest) => home.join(rest).to_string_lossy().into_owned(),
        None if raw == "~" => home.to_string_lossy().into_owned(),
        None => raw.to_string(),
    };
    let trimmed = expanded.trim_end_matches('/');
    let abs = if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() };
    match topics_server_core::paths::real(std::path::Path::new(&abs)) {
        Ok(real) => real.to_string_lossy().into_owned(),
        Err(_) => abs,
    }
}

fn has_cards(db: &Connection, project_id: &str) -> bool {
    db.query_row("SELECT 1 FROM tasks WHERE project_id = ? LIMIT 1", [project_id], |_| Ok(())).is_ok()
}

fn move_cards(db: &Connection, old_id: &str, new_id: &str) {
    // Read-only or very old database: the cards stay where they are.
    let _ = db.execute("UPDATE tasks SET project_id = ? WHERE project_id = ?", [new_id, old_id]);
}

fn lookup(db: &Connection, id: &str) -> Option<String> {
    db.query_row("SELECT new_id FROM board_aliases WHERE old_id = ?", [id], |r| r.get::<_, Option<String>>(0)).ok().flatten()
}

fn record(db: &Connection, old_path: &str, new_path: &str) {
    let (old_id, new_id) = (project_id_for_path(old_path), project_id_for_path(new_path));
    if old_id == new_id {
        return;
    }
    // Table missing on a very old database: the alias is simply not learned.
    let _ = db.execute(
        "INSERT OR IGNORE INTO board_aliases (old_id, new_id, old_path, created_at) VALUES (?, ?, ?, ?)",
        (&old_id, &new_id, old_path, topics_server_core::js::now_ms()),
    );
}

fn dirname(path: &Path) -> PathBuf {
    path.parent().filter(|p| !p.as_os_str().is_empty()).map_or_else(|| PathBuf::from("/"), Path::to_path_buf)
}

/// `encodeURIComponent`.
fn encode_component(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) => char::from(b).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

/// `decodeURIComponent`; `None` where JavaScript throws.
fn decode_component(value: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut bytes = value.bytes();
    while let Some(b) = bytes.next() {
        if b != b'%' {
            out.push(b);
            continue;
        }
        let high = char::from(bytes.next()?).to_digit(16)?;
        let low = char::from(bytes.next()?).to_digit(16)?;
        out.push(u8::try_from(high * 16 + low).ok()?);
    }
    String::from_utf8(out).ok()
}

/// A `projects.id` (a UUID) is another name of the board of that project's path.
/// Any other id, and a UUID with no project row, passes through untouched.
pub fn board_of_project_row(db: &Connection, id: &str) -> String {
    let groups: Vec<&str> = id.split('-').collect();
    let uuid = groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(g, n)| g.len() == n && g.bytes().all(|c| c.is_ascii_hexdigit()));
    if !uuid {
        return id.to_string();
    }
    let path = db.query_row("SELECT path FROM projects WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0));
    path.ok().flatten().filter(|p| !p.is_empty()).map_or_else(|| id.to_string(), |p| project_id_for_path(&p))
}

/// The aliases, with the memory of when the disk was last scanned for one. A scan
/// learns every link at once, so one serves all the boards with no card.
#[derive(Default)]
pub struct BoardAliases {
    pub home: PathBuf,
    last_miss_scan: i64,
}

impl BoardAliases {
    pub fn new(home: PathBuf) -> Self {
        Self { home, last_miss_scan: 0 }
    }

    pub fn canonical_board_id_for_path(&self, project_path: &str) -> String {
        let canonical = canonical_project_path(project_path, &self.home);
        project_id_for_path(if canonical.is_empty() { project_path } else { &canonical })
    }

    /// `syncBoardAliases`: the symlinks next to the known projects. Answers how
    /// many point at one.
    pub fn sync(&self, db: &Connection, ports: &dyn WritePorts) -> usize {
        let mut real = std::collections::HashSet::new();
        let mut dirs: Vec<PathBuf> = Vec::new();
        for path in ports.known_project_paths(db) {
            let canonical = canonical_project_path(&path, &self.home);
            if canonical.is_empty() {
                continue;
            }
            real.insert(canonical.clone());
            if canonical != path {
                record(db, &path, &canonical);
            }
            for base in [&path, &canonical] {
                let parent = dirname(Path::new(base));
                for dir in [parent.clone(), dirname(&parent)] {
                    if !dirs.contains(&dir) {
                        dirs.push(dir);
                    }
                }
            }
        }
        let mut found = 0;
        for dir in dirs {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            let mut entries: Vec<_> = entries.flatten().collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries.into_iter().take(MAX_ENTRIES_PER_DIR) {
                if !entry.file_type().is_ok_and(|t| t.is_symlink()) {
                    continue;
                }
                let link = entry.path();
                let Ok(target) = topics_server_core::paths::real(&link) else { continue };
                let target = target.to_string_lossy().into_owned();
                if !real.contains(&target) {
                    continue;
                }
                record(db, &link.to_string_lossy(), &target);
                found += 1;
            }
        }
        found
    }

    /// `resolveBoardAlias`: where this board lives now.
    pub fn resolve(&mut self, db: &Connection, ports: &dyn WritePorts, project_id: &str) -> String {
        if project_id.is_empty() || project_id.starts_with('_') || project_id == "*" {
            return project_id.to_string();
        }
        let mut current = project_id.to_string();
        for hop in 0..MAX_HOPS {
            let mut next = lookup(db, &current);
            let now = topics_server_core::js::now_ms();
            if next.is_none() && hop == 0 && !has_cards(db, &current) && now - self.last_miss_scan > SCAN_MIN_INTERVAL_MS {
                self.last_miss_scan = now;
                self.sync(db, ports);
                next = lookup(db, &current);
            }
            let Some(next) = next.filter(|n| !n.is_empty() && *n != current) else { break };
            if has_cards(db, &current) && !has_cards(db, &next) {
                break;
            }
            if has_cards(db, &current) {
                move_cards(db, &current, &next);
            }
            current = next;
        }
        adopt_stranded(db, &current);
        current
    }

    /// `resolveBoardPath`: a `/api/boards/:id/...` path rewritten to the live
    /// board, for a project row id and for an old id of a moved folder.
    pub fn resolve_path(&mut self, db: &Connection, ports: &dyn WritePorts, pathname: &str) -> String {
        let Some(rest) = pathname.strip_prefix("/api/boards/") else { return pathname.to_string() };
        let (encoded, tail) = rest.find('/').map_or((rest, ""), |at| rest.split_at(at));
        if encoded.is_empty() || tail.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return pathname.to_string();
        }
        let Some(id) = decode_component(encoded) else { return pathname.to_string() };
        let board = board_of_project_row(db, &id);
        // Cards written under the row id would be unreachable once it is rewritten.
        if board != id && has_cards(db, &id) {
            move_cards(db, &id, &board);
        }
        let target = self.resolve(db, ports, &board);
        if target == id {
            pathname.to_string()
        } else {
            format!("/api/boards/{}{tail}", encode_component(&target))
        }
    }
}

/// Cards left under an id the aliases already moved away from.
fn adopt_stranded(db: &Connection, board_id: &str) {
    if board_id.is_empty() || board_id.starts_with('_') || board_id == "*" {
        return;
    }
    let olds = db.prepare("SELECT old_id FROM board_aliases WHERE new_id = ?").and_then(|mut s| {
        s.query_map([board_id], |r| r.get::<_, String>(0)).map(|rows| rows.flatten().collect::<Vec<_>>())
    });
    for old in olds.unwrap_or_default() {
        if old != board_id && has_cards(db, &old) && has_cards(db, board_id) {
            move_cards(db, &old, board_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::FakePorts;

    const UUID: &str = "75e5098a-c416-4676-9956-99ca9916cd28";
    const ORPHAN: &str = "00000000-0000-4000-8000-000000000000";

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
             CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE board_aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, old_path TEXT, created_at INTEGER);",
        )
        .unwrap();
        db.execute("INSERT INTO projects (id, path) VALUES (?, '/proj/one')", [UUID]).unwrap();
        db
    }

    /// @covers PERF-IDLE-READS-01
    // The folders are told apart by a symbolic link, which Windows gives only to an administrator.
    #[cfg(unix)]
    #[test]
    fn boards_with_no_card_share_one_scan_of_the_disk() {
        let dir = std::env::temp_dir().join(format!("board-alias-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let project = dir.join("real/project");
        std::fs::create_dir_all(&project).unwrap();
        let project = canonical_project_path(&project.to_string_lossy(), &dir);
        let link = |name: &str| {
            let path = Path::new(&project).with_file_name(name);
            std::os::unix::fs::symlink(&project, &path).unwrap();
            project_id_for_path(&path.to_string_lossy())
        };
        let db = db();
        let ports = FakePorts { answers: serde_json::json!({ "projectPaths": [&project] }), ..Default::default() };
        let mut aliases = BoardAliases::new(dir.clone());

        let first = link("first");
        assert_eq!(aliases.resolve(&db, &ports, &first), project_id_for_path(&project));
        // Made after the scan, asked inside its interval: no second scan.
        let second = link("second");
        assert_eq!(aliases.resolve(&db, &ports, &second), second);
        // Once the interval is over the next miss scans again.
        aliases.last_miss_scan -= SCAN_MIN_INTERVAL_MS + 1;
        assert_eq!(aliases.resolve(&db, &ports, &second), project_id_for_path(&project));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_path_naming_the_project_row_is_the_path_of_its_board() {
        let db = db();
        db.execute("INSERT INTO tasks (id, project_id) VALUES ('stranded', ?)", [UUID]).unwrap();
        let board = project_id_for_path("/proj/one");
        let mut aliases = BoardAliases::new(PathBuf::from("/nowhere"));
        let ports = FakePorts::default();
        for tail in ["/tasks", "/tasks/stranded"] {
            let path = aliases.resolve_path(&db, &ports, &format!("/api/boards/{UUID}{tail}"));
            assert_eq!(path, format!("/api/boards/{board}{tail}"));
        }
        let on: String = db.query_row("SELECT project_id FROM tasks WHERE id = 'stranded'", [], |r| r.get(0)).unwrap();
        assert_eq!(on, board);
        // No project row: the id is a board of its own.
        let orphan = format!("/api/boards/{ORPHAN}/tasks");
        assert_eq!(aliases.resolve_path(&db, &ports, &orphan), orphan);
    }
}
