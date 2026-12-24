//! `resolveProjectPath` of `server/utils.ts` over the folders the server knows.
//!
//! In the registry as [`ProjectDirs`]: the boundary a local file in a pane, and
//! the folder a paired device asks a terminal in, are checked against.

use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use serde_json::{json, Value};
use topics_server_agents_around::machine::broad_cwd::is_broad_cwd;
use topics_server_chat_around::ports::ProjectDirPorts;
use topics_server_chat_around::utils::paths::KnownDirs;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, js, Db};
use topics_server_shared::services::project_path_resolver::scan_workspace_projects;
use topics_server_system_around::product::ports::ProjectDirSources;
use topics_server_system_around::product::projects::{known_project_dirs, topic_project_paths_of};

pub(crate) struct ProjectDirs {
    db: Db,
    home: PathBuf,
    known: Mutex<KnownDirs>,
}

impl ProjectDirs {
    pub(crate) fn new(db: Db, home: PathBuf) -> Self {
        Self { db, home, known: Mutex::default() }
    }

    /// The path as resolved, or `None` when it is outside every known folder.
    /// Blocks on the database: the caller must not hold a connection of it.
    pub(crate) fn resolve(&self, input: &str) -> Option<String> {
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        known.resolve_project_path(self, input, &self.home, js::now_ms()).map(|p| p.to_string_lossy().into_owned())
    }

    fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, ()> {
        self.db.read_blocking(query).map_err(|error| eprintln!("[projects] the known folders could not be read: {error}"))
    }

    fn column(&self, sql: &str) -> Result<Vec<Value>, ()> {
        self.read(|db| db.prepare(sql)?.query_map([], |r| Ok(json!(r.get::<_, Option<String>>(0)?)))?.collect())
    }
}

impl ProjectDirSources for ProjectDirs {
    fn project_store_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT path FROM projects")
    }
    fn topic_project_paths(&self) -> Result<Vec<Value>, ()> {
        Ok(self.read(topic_project_paths_of)?.into_iter().map(Value::from).collect())
    }
    fn worktree_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT abs_path FROM worktrees")
    }
    fn terminal_cwds(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT DISTINCT cwd FROM terminal_sessions")
    }
    fn ui_state_values(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT value FROM ui_state")
    }
    fn workspace_projects(&self) -> Result<Vec<String>, ()> {
        Ok(scan_workspace_projects(&dirs::app_data_dir().join("workspace").to_string_lossy()))
    }
    fn home_dir(&self) -> String {
        std::env::var("HOME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| self.home.to_string_lossy().into_owned())
    }
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool {
        is_broad_cwd(dir, home)
    }
}

impl ProjectDirPorts for ProjectDirs {
    fn known_project_dirs(&self) -> (Vec<PathBuf>, Vec<String>) {
        let mut inputs = Vec::new();
        let dirs = known_project_dirs(self, &mut inputs);
        (dirs, inputs)
    }
    fn ready_worktree_path(&self, worktree_id: &str) -> Option<String> {
        let sql = "SELECT abs_path FROM worktrees WHERE id = ? AND status = 'ready'";
        self.read(|db| db.query_row(sql, [worktree_id], |r| r.get(0)).optional()).ok().flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_folder_inside_a_known_project_resolves() {
        let root = std::env::temp_dir().join(format!("topics-project-dirs-{}", std::process::id()));
        let project = root.join("home/work/app");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(root.join("elsewhere")).unwrap();
        let file = root.join("db.sqlite");
        {
            let db = Connection::open(&file).unwrap();
            db.execute_batch("CREATE TABLE projects (path TEXT)").unwrap();
            db.execute("INSERT INTO projects VALUES (?)", [project.to_string_lossy()]).unwrap();
        }
        let dirs = ProjectDirs::new(Db::new(Some(file), []), root.join("home"));
        let inside = project.join("index.html").to_string_lossy().into_owned();
        assert!(dirs.resolve(&inside).is_some());
        assert!(dirs.resolve(&root.join("elsewhere/index.html").to_string_lossy()).is_none());
        assert!(dirs.resolve("").is_none());
        let _ = std::fs::remove_dir_all(root);
    }
}
