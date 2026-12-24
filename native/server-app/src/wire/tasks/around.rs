//! How a port reaches a neighbour: found when used, waited for from a thread of
//! its own, or run after the write that asked for it.

use std::any::Any;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;

use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_shared::ports::BoardIds;
use topics_server_shared::services::project_path_resolver::{build_project_candidates, resolve_project_path, AliasPathFinder};
use topics_server_tasks::pure::board_base::project_id_for_path;

use super::Board;

/// Said on the log and handed back, so no caller takes the silence for an answer.
pub(super) fn not_wired(what: &str) -> String {
    let line = format!("not wired: {what}");
    eprintln!("[tasks] {line}");
    line
}

struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
}

fn texts(db: &Connection, sql: &str) -> Vec<String> {
    let Ok(mut query) = db.prepare(sql) else { return Vec::new() };
    let Ok(rows) = query.query_map([], |r| r.get::<_, Option<String>>(0)) else { return Vec::new() };
    rows.flatten().flatten().filter(|t| !t.is_empty()).collect()
}

impl Board {
    pub(super) fn find<T: Any + Send + Sync>(&self) -> Option<Arc<T>> {
        self.app.services.find::<T>()
    }

    /// The answer of an async neighbour. `None` without a runtime.
    pub(super) fn wait<T: Send>(&self, answer: impl Future<Output = T> + Send) -> Option<T> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        std::thread::scope(|scope| scope.spawn(move || runtime.block_on(answer)).join().ok())
    }

    /// Runs on a thread of its own, after the write this thread may be inside:
    /// the job sees the committed card and may write.
    pub(super) fn detach(&self, what: &'static str, job: impl FnOnce(Board) + Send + 'static) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            eprintln!("[tasks] {what}: no runtime to run on");
            return;
        };
        let board = self.detached();
        let start = move || {
            std::thread::spawn(move || {
                let _inside = runtime.enter();
                job(board)
            });
        };
        if Board::writing() {
            self.later(what, move |_| start());
        } else {
            start();
        }
    }

    /// The folder of a board id: the registered projects, the workspace, then the
    /// folders topics and terminals name (`buildProjectCandidates`).
    pub(super) fn project_folder(&self, project_id: &str) -> Option<String> {
        let (registered, extra) = self.side(|c| {
            let mut registered = Vec::new();
            if let Ok(mut query) = c.prepare("SELECT path, id FROM projects WHERE archived = 0 ORDER BY updated_at DESC") {
                let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
                registered.extend(rows.flatten());
            }
            let mut extra = texts(c, "SELECT DISTINCT project_path FROM topics");
            extra.extend(texts(c, "SELECT DISTINCT cwd FROM terminal_sessions"));
            Ok((registered, extra))
        })?;
        let workspace = self.app.ctx.data_dir.join("workspace");
        let candidates = build_project_candidates(&registered, &workspace.to_string_lossy(), &extra);
        let mut aliases = AliasPathFinder::new(&self.app.ctx.home.to_string_lossy());
        resolve_project_path(&Ids, project_id, &candidates, |path| aliases.alias_paths_of(path)).map(|found| found.path)
    }

    /// `repoRootForCard`: the agent's worktree, else its repository, else the board's.
    pub(super) fn repo_root_for(&self, project_id: Option<&str>, topic_id: Option<&str>) -> Option<String> {
        let exists = |p: &String| !p.is_empty() && Path::new(p).exists();
        if let Some(topic) = topic_id.filter(|t| !t.is_empty()) {
            let row = self.side(|c| {
                c.query_row(
                    "SELECT w.abs_path, t.project_path FROM topics t LEFT JOIN worktrees w ON w.id = t.worktree_id WHERE t.id = ?",
                    [topic],
                    |r| Ok([r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?]),
                )
                .optional()
            });
            // The worktree may be reaped: the topic still knows its repository.
            if let Some(found) = row.flatten().into_iter().flatten().flatten().find(exists) {
                return Some(found);
            }
        }
        self.project_folder(project_id.filter(|p| !p.is_empty())?).filter(exists)
    }
}
