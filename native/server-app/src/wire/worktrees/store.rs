//! What the worktree manager asks of the server: rows, roots, the person's hook,
//! the scripts Topics started.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::runtime::Handle;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{js, paths, Db};
use topics_server_db::{notification_log, SystemEnv};
use topics_server_files::watch::Watchers;
use topics_server_fleet::api::{commands::Commands, processes};
use topics_server_projects as projects;
use topics_server_shared::server::project_scripts;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;
use topics_server_shared::services::project_path_resolver::{canonical_project_for, CanonicalProjectDeps, CanonicalProjectRow};
use topics_server_usage::projects::project_id_for_path;
use topics_server_worktrees::api::{
    clamp_into, install_worktree_deps, CardBranch, Worktree, ABANDON_DAYS, DEFAULT_GC_FOREIGN_MODE, GC_FOREIGN_MODES, INSTALL_TIMEOUT, MAX_PER_PROJECT,
    QUARANTINE_DAYS,
};
use topics_server_worktrees::ports::{InsertError, LifecyclePorts, NewWorktree, ProjectRef, WorktreeHookAsk};

use super::{frame, row_of, shown};
use crate::App;

const KILL_GRACE: Duration = Duration::from_secs(2);

#[derive(Clone)]
pub struct Store {
    pub db: Db,
    pub env: Arc<projects::Env>,
    /// The neighbours, asked when needed.
    pub app: Weak<App>,
    /// The writes are async and this trait is not.
    pub runtime: Handle,
    pub publish: Arc<dyn Fn(Value) + Send + Sync>,
}

fn worktree(row: Value) -> Result<Worktree, String> {
    serde_json::from_value(row).map_err(|e| format!("unreadable worktree row: {e}"))
}

fn project(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRef> {
    Ok(ProjectRef { id: row.get(0)?, slug: row.get(1)?, path: row.get(2)? })
}

/// `crypto.randomUUID`, with the random bytes of SQLite.
fn new_id(db: &Connection) -> rusqlite::Result<String> {
    let mut b: [u8; 16] = db.query_row("SELECT randomblob(16)", [], |r| r.get(0))?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}

impl Store {
    pub fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        self.db.read_blocking(query).map_err(|e| e.to_string())
    }

    fn write<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Result<T, String> {
        self.runtime.block_on(self.db.write(change)).map_err(|e| e.to_string())
    }

    /// The folder is gone: nothing may watch it any more.
    pub fn unwatch(&self, path: &str) {
        if let Some(watchers) = self.app.upgrade().and_then(|app| app.services.find::<Watchers>()) {
            watchers.unwatch(Path::new(path));
        }
    }

    pub fn purge_ui_state(&self, id: &str) -> Result<Vec<Value>, String> {
        let id = id.to_owned();
        self.write(move |c| super::ui_state::purge(c, &id))
    }

    /// A number of the settings row; `None` when it was never chosen.
    fn setting(&self, column: &str) -> Option<f64> {
        let sql = format!("SELECT {column} FROM app_settings WHERE id = 1");
        self.read(|c| c.query_row(&sql, [], |r| r.get::<_, Option<f64>>(0)).optional()).ok().flatten().flatten()
    }

    pub fn max_per_project(&self) -> usize {
        usize::try_from(clamp_into(self.setting("worktree_max_per_project"), MAX_PER_PROJECT)).unwrap_or(usize::MAX)
    }

    pub fn quarantine_days(&self) -> i64 {
        clamp_into(self.setting("worktree_quarantine_days"), QUARANTINE_DAYS)
    }

    /// `resolveGcForeign`.
    pub fn removes_merged_foreign(&self) -> bool {
        let read = self.read(|c| c.query_row("SELECT gc_foreign FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).optional());
        let chosen = read.ok().flatten().flatten().map(|m| m.trim().to_lowercase()).filter(|m| GC_FOREIGN_MODES.contains(&m.as_str()));
        chosen.as_deref().unwrap_or(DEFAULT_GC_FOREIGN_MODE) == "merged"
    }

    /// The live cards of the board of this folder, with the branches they may own.
    pub fn cards_with_branches(&self, project_path: &str) -> Result<Vec<CardBranch>, String> {
        let board = project_id_for_path(project_path);
        self.read(|c| {
            // No order, as in Bun: of two cards with one branch the last read wins.
            let mut statement = c.prepare(
                "SELECT t.id, t.text, t.status, t.delivery_branch, w.branch_name FROM tasks t
                 LEFT JOIN topics tp ON tp.id = t.assigned_topic_id LEFT JOIN worktrees w ON w.id = tp.worktree_id
                 WHERE t.project_id = ? AND t.archived = 0",
            )?;
            let card = |r: &rusqlite::Row<'_>| {
                Ok(CardBranch { task_id: r.get(0)?, task_text: r.get(1)?, task_status: r.get(2)?, delivery_branch: r.get(3)?, worktree_branch: r.get(4)? })
            };
            let cards = statement.query_map([board], card)?.collect();
            cards
        })
    }

    /// `canonicalProjectFor`: the project of a checkout, through git's common folder.
    pub fn project_of(&self, path: &Path) -> Result<Option<ProjectRef>, String> {
        let rows = self.read(|c| {
            let mut statement = c.prepare("SELECT id, path, slug, parent_id FROM projects ORDER BY updated_at DESC")?;
            let rows = statement.query_map([], |r| Ok(CanonicalProjectRow { id: r.get(0)?, path: r.get(1)?, slug: r.get(2)?, parent_id: r.get(3)? }))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        let owner = |path: &str| {
            let read = self.read(|c| c.query_row("SELECT project_id FROM worktrees WHERE abs_path = ?", [path], |r| r.get::<_, String>(0)).optional());
            read.ok().flatten()
        };
        let root = paths::text(&self.root()?);
        let deps = CanonicalProjectDeps { worktree_owner: Some(&owner), worktree_root: Some(&root), ..CanonicalProjectDeps::default() };
        let found = canonical_project_for(&path.to_string_lossy(), &rows, &deps);
        Ok(found.map(|p| ProjectRef { id: p.id.clone(), slug: p.slug.clone().unwrap_or_default(), path: p.path.clone() }))
    }
}

impl LifecyclePorts for Store {
    fn worktree(&self, id: &str) -> Result<Option<Worktree>, String> {
        self.read(|c| row_of(c, id))?.map(worktree).transpose()
    }

    fn worktrees(&self) -> Result<Vec<Worktree>, String> {
        let rows = self.read(|c| {
            let mut statement = c.prepare("SELECT id FROM worktrees ORDER BY updated_at DESC")?;
            let ids = statement.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            ids.iter().map(|id| row_of(c, id)).collect::<rusqlite::Result<Vec<_>>>()
        })?;
        rows.into_iter().flatten().map(worktree).collect()
    }

    fn project(&self, id: &str) -> Result<Option<ProjectRef>, String> {
        self.read(|c| c.query_row("SELECT id, slug, path FROM projects WHERE id = ?", [id], project).optional())
    }

    fn projects(&self) -> Result<Vec<ProjectRef>, String> {
        self.read(|c| c.prepare("SELECT id, slug, path FROM projects ORDER BY updated_at DESC")?.query_map([], project)?.collect())
    }

    fn root(&self) -> Result<PathBuf, String> {
        self.read(|c| Ok(PathBuf::from(projects::worktree_root(&self.env, c))))
    }

    fn default_root(&self) -> PathBuf {
        let from_env = self.env.worktrees_dir.as_deref().filter(|d| !d.is_empty()).map(PathBuf::from);
        from_env.unwrap_or_else(|| self.env.topics_home.join("worktrees"))
    }

    fn insert(&self, new: &NewWorktree) -> Result<Worktree, InsertError> {
        let new = new.clone();
        let inserted = self.write(move |c| {
            let (id, now) = (new_id(c)?, js::iso_time(js::now_ms()));
            c.execute(
                "INSERT INTO worktrees (id, project_id, name, branch_name, base_ref, mode, abs_path, is_pushed, branch_renamed, status, error_message, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 'pending', NULL, ?8, ?8)",
                rusqlite::params![id, new.project_id, new.name, new.branch_name, new.base_ref, new.mode, new.abs_path, now],
            )?;
            if new.source.is_some() || new.session_ref.is_some() {
                let source = new.source.as_deref().unwrap_or("topics");
                c.execute("UPDATE worktrees SET source = ?, session_ref = ? WHERE id = ?", rusqlite::params![source, new.session_ref, id])?;
            }
            row_of(c, &id)
        });
        match inserted {
            Ok(Some(row)) => worktree(row).map_err(InsertError::Other),
            Ok(None) => Err(InsertError::Other("Worktree insert succeeded but row missing".into())),
            Err(why) if why.contains("UNIQUE") && why.contains("worktrees.abs_path") => Err(InsertError::PathTaken),
            Err(why) => Err(InsertError::Other(why)),
        }
    }

    fn set_status(&self, id: &str, status: &str, error: Option<&str>) -> Result<Option<Worktree>, String> {
        let (id, status, error) = (id.to_owned(), status.to_owned(), error.map(str::to_owned));
        let row = self.write(move |c| {
            let now = js::iso_time(js::now_ms());
            // Bun writes the message only with an error: a `ready` keeps the one there was.
            c.execute(
                "UPDATE worktrees SET status = ?, error_message = COALESCE(?, error_message), updated_at = ? WHERE id = ?",
                rusqlite::params![status, error, now, id],
            )?;
            row_of(c, &id)
        })?;
        row.map(worktree).transpose()
    }

    fn set_path(&self, id: &str, abs_path: &str) -> Result<bool, String> {
        let (id, abs_path) = (id.to_owned(), abs_path.to_owned());
        self.write(move |c| Ok(c.execute("UPDATE worktrees SET abs_path = ?, updated_at = ? WHERE id = ?", [abs_path, js::iso_time(js::now_ms()), id])? > 0))
    }

    fn remove_row(&self, id: &str) -> Result<bool, String> {
        let id = id.to_owned();
        self.write(move |c| Ok(c.execute("DELETE FROM worktrees WHERE id = ?", [id])? > 0))
    }

    fn card_branches(&self) -> Vec<String> {
        let read = |sql: &str| {
            self.read(|c| c.prepare(sql)?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<String>>>()).unwrap_or_default()
        };
        // A column may hold several names (`past_delivery_branches`).
        let columns = ["delivery_branch", "prior_branch", "past_delivery_branches", "base_branch"];
        let mut out: Vec<String> = columns.iter().flat_map(|c| read(&format!("SELECT {c} FROM tasks WHERE {c} IS NOT NULL"))).collect();
        out.extend(read("SELECT branch FROM task_attempts WHERE branch IS NOT NULL"));
        out.iter().flat_map(|names| names.split_whitespace()).map(str::to_owned).collect()
    }

    fn abandon_days(&self) -> f64 {
        let from_env = || std::env::var("TOPICS_WORKTREE_ABANDON_DAYS").ok()?.trim().parse::<f64>().ok().filter(|n| n.is_finite());
        clamp_into(self.setting("worktree_abandon_days").or_else(from_env), ABANDON_DAYS) as f64
    }

    fn before_create(&self, ask: &WorktreeHookAsk) -> Result<(), String> {
        let Some(hooks) = self.app.upgrade().and_then(|app| app.services.find::<LifecycleHooks>()) else { return Ok(()) };
        let mut payload = Map::new();
        for (key, value) in [
            ("hook_event_name", json!("worktree-create")),
            ("session_id", json!("")),
            ("cwd", json!(ask.cwd)),
            ("worktree_name", json!(ask.name)),
            ("worktree_path", json!(ask.path)),
            ("branch_name", json!(ask.branch)),
            ("base_ref", json!(ask.base_ref)),
        ] {
            payload.insert(key.into(), value);
        }
        let verdict = self.runtime.block_on(hooks.run("worktree-create", &payload));
        if verdict.ok { Ok(()) } else { Err(verdict.reason.unwrap_or_default()) }
    }

    /// Bun checks the cap of the project here: it belongs to the collector, not armed.
    fn after_create(&self, _project_id: &str) {}

    fn install_deps(&self, path: &Path) {
        let done = install_worktree_deps(path, INSTALL_TIMEOUT, |dir| match project_scripts::missing_package_manager(&dir.to_string_lossy(), project_scripts::which) {
            Some(why) => Err(why),
            None => Ok(project_scripts::install_argv(dir)),
        });
        println!("[WorktreeManager] deps installed {{ worktree: {}, ok: {}/{} }}", path.display(), done.ok, done.attempted);
    }

    fn port_of(&self, abs_path: &str) -> u32 {
        self.read(|c| projects::port_for_path(c, abs_path)).unwrap_or_else(|why| {
            eprintln!("[WorktreeManager] port of {abs_path}: {why}");
            0
        })
    }

    /// Only said, not done, without `TOPICS_GHOST_REAP=1`, as in Bun.
    fn evict_scripts(&self, path: &Path) {
        let Some(commands) = self.app.upgrade().and_then(|app| app.services.find::<Commands>()) else { return };
        let armed = std::env::var("TOPICS_GHOST_REAP").as_deref() == Ok("1");
        let mut told = false;
        for script in commands.list_owned_scripts() {
            let inside = script["projectPath"].as_str().is_some_and(|p| !p.is_empty() && paths::is_inside(Path::new(p), path));
            let Some(pid) = script["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok()).filter(|pid| inside && *pid > 1) else { continue };
            println!("[ghost-reap] pid={pid} inside {}: {}", path.display(), if armed { "KILLING" } else { "only log (TOPICS_GHOST_REAP=1 to arm)" });
            if armed {
                self.runtime.block_on(processes::kill_process_tree(pid, KILL_GRACE, false));
                told = true;
            }
        }
        if told {
            std::thread::sleep(KILL_GRACE);
        }
    }

    /// `recordSystemNotice`: one row per folder, not one per attempt.
    fn notify(&self, title: &str, body: &str, dedupe_key: &str) {
        let input = notification_log::RecordInput {
            kind: "system".into(),
            title: title.into(),
            body: Some(body.into()),
            target_kind: None,
            target_id: None,
            dedupe_key: format!("system:worktree-gc:{dedupe_key}"),
            group_key: Some("system:worktree-gc".into()),
            source: Some("push".into()),
            seen: false,
        };
        let written = self.write(move |c| Ok(notification_log::record_notification(c, &SystemEnv, &input, js::now_ms()).is_some()));
        if let Err(why) = written {
            eprintln!("[WorktreeManager] notify failed: {why}");
        }
    }

    fn updated(&self, row: &Worktree) {
        (self.publish)(frame("worktree:updated", shown(row)));
    }
}
