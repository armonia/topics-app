//! The `Host` of the running server: the known project folders as the database
//! records them, and the folders files are kept in. One for the HTTP adapter and
//! for the wiring that needs the same boundary.

use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{self, Connection};

use crate::{paths, ContextTopics, Host};

/// What the server says about itself; the closures reach what other crates own.
pub struct ServerHost {
    /// Bun's `STATE_DIR`.
    pub state: PathBuf,
    pub app_data: PathBuf,
    pub topics_home: PathBuf,
    pub home: PathBuf,
    /// The project paths the database records (see [`recorded_paths`]).
    pub recorded: Box<dyn Fn() -> Vec<String> + Send + Sync>,
    /// Waits for a slot before a call that reaches GitHub. `None`: no gate.
    pub gate: Option<Box<dyn Fn() -> Result<(), String> + Send + Sync>>,
    pub topics: Option<Box<dyn ContextTopics>>,
    cached: Mutex<Option<Known>>,
}

/// The folders of one look, and the recorded paths they came from.
struct Known {
    at: Instant,
    recorded: Vec<String>,
    dirs: Vec<PathBuf>,
}

impl ServerHost {
    pub fn new(state: PathBuf, app_data: PathBuf, topics_home: PathBuf, home: PathBuf, recorded: impl Fn() -> Vec<String> + Send + Sync + 'static) -> Self {
        Self { state, app_data, topics_home, home, recorded: Box::new(recorded), gate: None, topics: None, cached: Mutex::new(None) }
    }
}

impl Host for ServerHost {
    fn project_dirs(&self, fresh: bool) -> Vec<PathBuf> {
        let mut cached = self.cached.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(known) = cached.as_ref().filter(|known| !fresh && known.at.elapsed() < Duration::from_secs(5)) {
            return known.dirs.clone();
        }
        // Before a refusal the records are read again: a folder of a chat born a
        // moment ago is there already. The walk of the disk is the dear half, and
        // the same records within 500 ms do not repeat it.
        let recorded = (self.recorded)();
        if let Some(known) = cached.as_ref().filter(|known| known.at.elapsed() < Duration::from_millis(500) && known.recorded == recorded) {
            return known.dirs.clone();
        }
        let dirs = known_dirs(recorded.clone(), &self.home, &self.topics_home, &self.app_data.join("workspace"));
        *cached = Some(Known { at: Instant::now(), recorded, dirs: dirs.clone() });
        dirs
    }
    fn backups_dir(&self) -> PathBuf {
        let dir = self.state.join(".backups");
        let _ = std::fs::create_dir_all(&dir);
        dir
    }
    fn uploads_dir(&self) -> PathBuf {
        self.state.join("uploads")
    }
    fn app_data_dir(&self) -> PathBuf {
        self.app_data.clone()
    }
    fn context_dir(&self) -> PathBuf {
        self.state.join("context-files")
    }
    fn media_dirs(&self) -> Vec<PathBuf> {
        let mut found = vec![self.uploads_dir(), self.context_dir()];
        // The two app data roots of `appDataRoots`.
        for root in [&self.app_data, &self.topics_home] {
            found.extend([root.join("media"), root.join("workspace")]);
        }
        found
    }
    fn network_gate(&self) -> Result<(), String> {
        self.gate.as_ref().map_or(Ok(()), |wait| wait())
    }
    fn context_topics(&self) -> Option<&dyn ContextTopics> {
        self.topics.as_deref()
    }
}

/// Sources 1 to 5 of `server/services/known-project-dirs.ts`, as recorded. A
/// table that is not there contributes nothing.
pub fn recorded_paths(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let column = |sql: &str| -> Vec<String> {
        let read = || -> rusqlite::Result<Vec<Option<String>>> { db.prepare(sql)?.query_map([], |r| r.get(0))?.collect() };
        read().unwrap_or_default().into_iter().flatten().collect()
    };
    let mut found = column("SELECT path FROM projects");
    found.extend(column("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''"));
    found.extend(column("SELECT abs_path FROM worktrees"));
    found.extend(column("SELECT DISTINCT cwd FROM terminal_sessions"));
    // A browser tab carries the title and the address of a page, which name no folder.
    for value in column("SELECT value FROM ui_state WHERE key NOT LIKE '%browser%'") {
        found.extend(project_tokens(&value));
    }
    Ok(found)
}

/// `projectPathTokensIn`: the `project:` pane ids of the saved UI state.
fn project_tokens(value: &str) -> Vec<String> {
    static TOKEN: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"project:((?:%2[Ff]|/|[A-Za-z](?::|%3[Aa])(?:\\\\|[\\/]|%5[Cc]))(?:\\\\|[^"\\])*)"#).ok()
    });
    let Some(token) = TOKEN.as_ref() else { return Vec::new() };
    token
        .captures_iter(value)
        .map(|found| {
            let raw = found[1].replace("\\\\", "\\");
            percent_decode(&raw).unwrap_or(raw)
        })
        .collect()
}

/// `decodeURIComponent`: `None` where it would throw.
fn percent_decode(text: &str) -> Option<String> {
    let mut out = Vec::with_capacity(text.len());
    let mut bytes = text.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let pair = [bytes.next()?, bytes.next()?];
        out.push(u8::from_str_radix(std::str::from_utf8(&pair).ok()?, 16).ok()?);
    }
    String::from_utf8(out).ok()
}

const SKIPPED: [&str; 4] = ["node_modules", "memory", "backups", "test-results"];
const MARKERS: [&str; 15] = [
    ".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile", "README.md",
    "tsconfig.json", "requirements.txt", "Dockerfile", "index.html", "server.ts", "server.py", "server.js",
];

/// Real paths, without home or anything above it, and the projects of the workspace.
/// The folder of Topics itself is no root either: it holds the keys, and what lives
/// inside it (worktrees, agents, media) is recorded or served on its own.
fn known_dirs(recorded: Vec<String>, home: &Path, topics_home: &Path, workspace: &Path) -> Vec<PathBuf> {
    let workspace_projects = std::fs::read_dir(workspace).into_iter().flatten().flatten().filter_map(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        let project = entry.file_type().ok()?.is_dir() && !name.starts_with('.') && !SKIPPED.contains(&name.as_str())
            && MARKERS.iter().any(|m| entry.path().join(m).exists());
        project.then(|| entry.path())
    });
    let (home, topics_home) = (paths::real_or_same(home), paths::real_or_same(topics_home));
    let mut seen = std::collections::HashSet::new();
    let mut out = std::collections::BTreeSet::new();
    for path in recorded.into_iter().map(PathBuf::from).chain(workspace_projects) {
        if path.as_os_str().is_empty() || !seen.insert(path.clone()) {
            continue;
        }
        // Judged when it was written, `..` leads elsewhere once a folder or a link appears before it.
        if path.components().any(|part| part == Component::ParentDir) {
            continue;
        }
        let Ok(real) = paths::real(&path) else { continue };
        // A root at home or above it is no boundary at all.
        if real.parent().is_none() || paths::is_inside(&home, &real) || paths::is_inside(&topics_home, &real) {
            continue;
        }
        out.insert(real);
    }
    out.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_panes_of_the_saved_state_are_read_in_both_spellings() {
        let value = r#"{"a":"project:%2Fsrv%2Fone","b":["project:/srv/two"],"c":"project:C:\\work"}"#;
        assert_eq!(project_tokens(value), ["/srv/one", "/srv/two", r"C:\work"]);
    }

    /// The first files asked of a project just added were refused as an invalid path.
    #[test]
    fn a_project_recorded_a_moment_ago_is_known_before_a_refusal() {
        let root = std::env::temp_dir().join(format!("known-dirs-{}", std::process::id()));
        std::fs::create_dir_all(root.join("new")).unwrap();
        let root = paths::real(&root).unwrap();
        let recorded = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let read = recorded.clone();
        let host = ServerHost::new(root.join("state"), root.join("data"), root.join("topics"), root.join("home"), move || read.lock().unwrap().clone());
        let asked = paths::text(&root.join("new/a.txt"));
        assert!(crate::project_path(&host, &asked).is_none());
        recorded.lock().unwrap().push(paths::text(&root.join("new")));
        assert!(crate::project_path(&host, &asked).is_some());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
