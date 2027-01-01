//! `native/server-db` in the server without Bun.
//!
//! Registered here: `Mutex<Option<Database>>`, the one long-lived handle of the
//! process, which is the only writer of the database. Whoever owes a write at
//! shutdown registers it there (`Database::on_before_close`); `server-rs` takes
//! the handle out and closes it when the process ends, so `None` means closed.
//!
//! `server-db` has no routes. `start` runs the repairs of Bun's boot that only
//! touch the database (`boot/browser.ts`), before the first request is taken,
//! and arms the two database timers of the boot (planner statistics,
//! `ui_state` snapshots).

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::Router;
use serde_json::Value;
use topics_server_capacity::overflow::card_rules::{OverflowCard, RepoPlace};
use topics_server_capacity::overflow::Overflow;
use topics_server_capacity::ports as capacity;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{dirs, js, pane_marks, Ctx};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_fleet::machine::capabilities as machine;
use topics_server_fleet::nodes::stay_local::run_stay_local_sweep;
use topics_server_fleet::nodes::ui_state_cleanup::{purge_archived_browser_panes, purge_orphan_topic_refs, RewrittenRow};
use topics_server_fleet::ports::nodes::{PinWriter, UiStateWriter};
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase};
use topics_server_shared::server::canonical_project_path::canonical_project_path;
use topics_server_shared::shared::project_keys::project_panes_key;
use topics_server_system_around::housekeeping::ports::{KeyRename, PaneStore};
use topics_server_system_around::housekeeping::ui_state;
use topics_server_system_around::product::panes::{canonical_pane_snapshot, project_panes_key_renames, ProjectPathPair};
use topics_server_system_around::product::ports::PaneKeys;
use topics_server_tasks::pure::task_coding_models;
use topics_server_tasks::side::runs::tab_teardown::{task_browser_keys, TASK_LAYOUT_PREFIX, TASK_TABS_PREFIX};

use crate::App;

type Handle = Mutex<Option<Database>>;

/// `PANE_STORE_KEY` of `server/routes/ui-state.ts`.
const PANE_STORE_KEY: &str = "pane-store-v2";

fn lock(handle: &Handle) -> MutexGuard<'_, Option<Database>> {
    handle.lock().unwrap_or_else(|p| p.into_inner())
}

/// Opens the handle. A server that handed the primary over opens the file the
/// retired marker names, or fences the live one once the boot has run.
pub fn install(app: &Arc<App>) {
    let phase = read_retired(&dirs::app_data_dir()).map(|marker| marker.phase);
    let options = OpenOptions {
        data_dir: dirs::data_dir(&app.root),
        migrations: MigrationSource::default(),
        retired: phase == Some(RetiredPhase::SetAside),
        fenced: phase.is_some_and(|p| p != RetiredPhase::SetAside),
    };
    // Without a database there is no server: the same end as Bun's boot.
    let database = match Database::open(&options, &SystemEnv) {
        Ok(database) => database,
        Err(error) => {
            eprintln!("[DB] {error}");
            std::process::exit(1);
        }
    };
    if let Err(message) = assert_ui_state_migration(database.connection()) {
        eprintln!("[Startup] {message}");
        std::process::exit(1);
    }
    println!("[Startup] ui_state migration 012 applied — payload_version + server_seq columns present");
    app.services.put(Arc::new(Mutex::new(Some(database))));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(app: &Arc<App>) {
    let handle = app.services.get::<Handle>();
    if let Some(database) = lock(&handle).as_ref() {
        let db = database.connection();
        repair_ui_state(db, &app.ctx.home.to_string_lossy());
        snapshot_ui_state(db, "initial snapshot");
    }

    // `ANALYZE tasks` a minute after boot, then once a day (`boot/post-listen.ts`).
    let stats = handle.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            match lock(&stats).as_ref() {
                Some(database) => {
                    if let Err(error) = database.refresh_planner_stats() {
                        eprintln!("[db] ANALYZE tasks skipped: {error}");
                    }
                }
                None => return,
            }
            tokio::time::sleep(Duration::from_secs(24 * 60 * 60)).await;
        }
    });

    tokio::spawn(async move {
        loop {
            tokio::time::sleep(ui_state::BACKUP_EVERY).await;
            match lock(&handle).as_ref() {
                Some(database) => snapshot_ui_state(database.connection(), "snapshot"),
                None => return,
            }
        }
    });
}

fn snapshot_ui_state(db: &Connection, what: &str) {
    if let Err(error) = ui_state::snapshot(db, &dirs::topics_home(), js::now_ms()) {
        eprintln!("[UiStateBackup] {what} failed: {error}");
    }
}

/// `assertUiStateMigrationApplied`.
fn assert_ui_state_migration(db: &Connection) -> Result<(), String> {
    let sql: Option<String> = db
        .query_row("SELECT sql FROM sqlite_master WHERE type='table' AND name='ui_state'", [], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let Some(sql) = sql.map(|s| s.to_ascii_lowercase()) else {
        return Err("[ui-state] boot check: ui_state table missing. Migrations did not run. Run `bun run db:migrate`.".into());
    };
    for column in ["payload_version", "server_seq"] {
        if !sql.contains(column) {
            return Err(format!("[ui-state] boot check: migration 012 not applied: {column} column missing. Run `bun run db:migrate`."));
        }
    }
    Ok(())
}

/// The five repairs of `boot/browser.ts`, in its order. One that fails is said
/// and does not stop the others.
fn repair_ui_state(db: &Connection, home: &str) {
    match purge_orphan_topic_refs(db, &Writers(db)) {
        Ok(r) if r.rows_affected > 0 => println!("[Startup] ui_state orphan cleanup: rewrote {} row(s), stripped {} orphan ref(s)", r.rows_affected, r.refs_removed),
        Ok(_) => println!("[Startup] ui_state orphan cleanup: clean (no orphans found)"),
        Err(error) => eprintln!("[Startup] ui_state orphan cleanup failed: {error}"),
    }
    match purge_archived_browser_panes(db, &Writers(db)) {
        Ok(r) if r.rows_affected > 0 => println!("[Startup] archived chats' browser tabs dropped: {} row(s)", r.rows_affected),
        Ok(_) => {}
        Err(error) => eprintln!("[Startup] archived browser tab cleanup failed: {error}"),
    }
    match ui_state::repair_canonical_pane_state(&Panes { db, home }, js::now_ms()) {
        Ok(r) if !r.pairs.is_empty() => println!(
            "[Startup] ui_state canonical repair: {} project pane(s) resolved, {} per-project row(s) renamed, {} dropped",
            r.pairs.len(),
            r.renamed.len(),
            r.dropped.len()
        ),
        Ok(_) => println!("[Startup] ui_state canonical repair: clean (every project pane already canonical)"),
        Err(error) => eprintln!("[Startup] ui_state canonical repair failed: {error}"),
    }
    match sweep_archived_task_browser_state(db) {
        Ok((0, _)) => println!("[Startup] tab dei task archiviati: pulito"),
        Ok((keys, bytes)) => println!("[Startup] tab dei task archiviati: {keys} chiave/i ui_state via ({bytes} byte)"),
        Err(error) => eprintln!("[Startup] tab dei task archiviati: ripasso fallito: {error}"),
    }
    match run_stay_local_sweep(db, &Writers(db)) {
        Ok(s) => println!("[Startup] stay-local sweep: scanned {}, cleared {}, kept {}, already decided {}", s.scanned, s.cleared, s.kept, s.skipped),
        Err(error) => eprintln!("[Startup] stay-local sweep failed: {error}"),
    }
}

/// `sweepArchivedTaskBrowserState`: the tab keys of cards archived or gone. At
/// boot nobody is told and no browser context exists yet, so only rows go
/// (`server-tasks` wants every run port for its own version of this).
fn sweep_archived_task_browser_state(db: &Connection) -> rusqlite::Result<(usize, usize)> {
    let keys: Vec<String> = db
        .prepare("SELECT key FROM ui_state WHERE key LIKE 'task-browser-tabs:%' OR key LIKE 'task-browser-layout:%'")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if keys.is_empty() {
        return Ok((0, 0));
    }
    let total: i64 = db.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))?;
    let ids: std::collections::BTreeSet<&str> = keys
        .iter()
        .filter_map(|k| k.strip_prefix(TASK_TABS_PREFIX).or_else(|| k.strip_prefix(TASK_LAYOUT_PREFIX)))
        .filter(|id| !id.is_empty())
        .collect();
    let (mut gone, mut bytes) = (0, 0);
    for id in ids {
        let archived: Option<Option<i64>> = db.query_row("SELECT archived FROM tasks WHERE id = ?", [id], |r| r.get(0)).optional()?;
        if !archived.map_or(total > 0, |flag| flag.unwrap_or(0) != 0) {
            continue;
        }
        for key in task_browser_keys(id) {
            let value: Option<Option<String>> = db.query_row("DELETE FROM ui_state WHERE key = ? RETURNING value", [&key], |r| r.get(0)).optional()?;
            if let Some(value) = value {
                gone += 1;
                bytes += key.len() + value.map_or(0, |v| v.len());
            }
        }
    }
    Ok((gone, bytes))
}

/// `BEGIN IMMEDIATE` around `work`, rolled back when it fails.
fn immediate<T>(db: &Connection, work: impl FnOnce() -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    db.execute_batch("BEGIN IMMEDIATE")?;
    let done = work().and_then(|value| db.execute_batch("COMMIT").map(|()| value));
    if done.is_err() {
        let _ = db.execute_batch("ROLLBACK");
    }
    done
}

fn max_seq(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))
}

struct Writers<'a>(&'a Connection);

impl UiStateWriter for Writers<'_> {
    fn upsert(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        immediate(self.0, || {
            let base = max_seq(self.0)?;
            for (seq, row) in (base + 1..).zip(rows) {
                self.0.execute(
                    "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?, ?, 2, ?, datetime('now'))
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, payload_version = 2, server_seq = excluded.server_seq, updated_at = datetime('now')",
                    params![row.key, row.value, seq],
                )?;
            }
            Ok(())
        })
    }

    fn update(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        immediate(self.0, || {
            let base = max_seq(self.0)?;
            for (seq, row) in (base + 1..).zip(rows) {
                self.0.execute("UPDATE ui_state SET value = ?, server_seq = ?, updated_at = datetime('now') WHERE key = ?", params![row.value, seq, row.key])?;
            }
            Ok(())
        })
    }
}

/// `macOnlyMatch` with no repo: what in the text belongs to this machine.
pub(crate) fn mac_only_match(text: &str, description: &str) -> Option<String> {
    let card = OverflowCard { text: Some(text.into()), description: Some(description.into()), ..Default::default() };
    let rules = Overflow { models: &Rules, nodes: &Rules, attachments: &Attachments, disk_floor_gb: 0.0 };
    rules.mac_only_match(&card, RepoPlace::default())
}

impl PinWriter for Writers<'_> {
    fn names_mac_only_paths(&self, text: &str, description: &str) -> bool {
        mac_only_match(text, description).is_some()
    }

    fn clear_pin(&self, task_id: &str, stamp: &str) -> rusqlite::Result<()> {
        topics_server_tasks::rows::clear_open_pin(self.0, task_id, stamp)?;
        Ok(())
    }

    fn add_service_comment(&self, id: &str, task_id: &str, content: &str, stamp: &str) -> rusqlite::Result<()> {
        self.0.execute(
            "INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, 'system', ?, ?, 'service')",
            params![id, task_id, content, stamp],
        )?;
        Ok(())
    }

    /// Nobody is connected at boot.
    fn cleared(&self, _task_id: &str) {}
}

struct Attachments;

impl capacity::CitedAttachments for Attachments {
    fn cited_card_attachments(&self, text: &str) -> Option<String> {
        topics_server_agents_around::api::cited_card_attachments(text)
    }
}

/// The model and machine rules of a card, answered by the crates that own them.
struct Rules;

impl capacity::TaskModels for Rules {
    fn selection(&self, value: Option<&str>) -> capacity::ModelSelection {
        let found = task_coding_models::task_model_selection(value);
        capacity::ModelSelection { provider: found.provider, model: found.model }
    }
    fn is_claude_provider(&self, provider: &str) -> bool {
        task_coding_models::CLAUDE_CODING_PROVIDERS.contains(&provider)
    }
}

impl capacity::NodeCapabilities for Rules {
    fn missing(&self, capabilities: Option<&capacity::MachineCapabilities>, requires: &[String]) -> Vec<String> {
        let caps = capabilities.map(|c| machine::MachineCapabilities { os: c.os.clone(), tools: c.tools.clone(), secrets: c.secrets.clone() });
        machine::missing_capabilities(caps.as_ref(), requires)
    }
    fn os_of_platform(&self, platform: Option<&str>) -> Option<String> {
        machine::os_of_platform(platform).map(str::to_string)
    }
}

pub(crate) struct Keys;

impl PaneKeys for Keys {
    fn project_panes_key(&self, project_path: &str) -> String {
        project_panes_key(project_path)
    }
}

pub(crate) struct Panes<'a> {
    pub(crate) db: &'a Connection,
    pub(crate) home: &'a str,
}

impl PaneStore for Panes<'_> {
    fn canonical_snapshot(&self, snapshot: &Value, now: i64) -> (Value, Vec<(String, String)>) {
        let (value, pairs) = canonical_pane_snapshot(snapshot, |raw| canonical_project_path(raw, self.home), now);
        // `pairs` carry raw and canonical path; the renames are asked right after.
        (value, pairs.into_iter().map(|p| (p.raw, p.canon)).collect())
    }

    fn key_renames(&self, pairs: &[(String, String)]) -> Vec<KeyRename> {
        let pairs: Vec<_> = pairs.iter().map(|(raw, canon)| ProjectPathPair { raw: raw.clone(), canon: canon.clone() }).collect();
        project_panes_key_renames(&pairs, &Keys).into_iter().map(|(from, to)| KeyRename { from, to }).collect()
    }

    fn pane_store(&self) -> Option<String> {
        self.db.query_row("SELECT value FROM ui_state WHERE key = ?", [PANE_STORE_KEY], |r| r.get(0)).optional().ok().flatten()
    }

    fn rewrite(&self, value: String, renames: &[KeyRename]) -> Result<(Vec<KeyRename>, Vec<String>), String> {
        immediate(self.db, || {
            let seq = max_seq(self.db)? + 1;
            let value = pane_marks::dated_text(PANE_STORE_KEY, &value, seq).unwrap_or(value);
            self.db.execute(
                "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = ?",
                params![value, seq, PANE_STORE_KEY],
            )?;
            let exists = |key: &str| self.db.query_row("SELECT 1 FROM ui_state WHERE key = ?", [key], |_| Ok(())).optional().map(|r| r.is_some());
            let (mut renamed, mut dropped) = (Vec::new(), Vec::new());
            for rename in renames {
                if !exists(&rename.from)? {
                    continue;
                }
                if exists(&rename.to)? {
                    self.db.execute("DELETE FROM ui_state WHERE key = ?", [&rename.from])?;
                    dropped.push(rename.from.clone());
                } else {
                    self.db.execute("UPDATE ui_state SET key = ? WHERE key = ?", [&rename.to, &rename.from])?;
                    renamed.push(rename.clone());
                }
            }
            Ok((renamed, dropped))
        })
        .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened(name: &str) -> Database {
        let dir = std::env::temp_dir().join(format!("wire-db-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Database::open(&OpenOptions { data_dir: dir, ..Default::default() }, &SystemEnv).unwrap()
    }

    #[test]
    fn a_migrated_database_passes_the_check_and_the_repairs_run_on_it_empty() {
        let database = opened("repairs");
        let db = database.connection();
        assert_eq!(assert_ui_state_migration(db), Ok(()));
        repair_ui_state(db, "/home/nobody");
    }

    /// The boot really runs the cleanup, on the real schema, and the row it rewrites
    /// is newer than all: a window with the old layout does not win over it.
    ///
    /// @covers TOPIC-PURGE-01
    #[test]
    fn the_boot_takes_project_chats_out_of_the_shared_layout_only() {
        let (chat, alone) = ("11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "44444444-dddd-4ddd-8ddd-dddddddddddd");
        let database = opened("layout-orphans");
        let db = database.connection();
        for (id, project) in [(chat, Some("/work")), (alone, None)] {
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?1, ?1, ?1, 'topic:' || ?1, ?2, 'x', 'x')", params![id, project]).unwrap();
        }
        let layout = |ids: &[&str]| serde_json::json!({ "openChatTopicIds": ids }).to_string();
        for (key, ids, seq) in [("legacy-open-chats", vec![alone, chat], 5), ("topics-project-panes-abc", vec![chat], 9)] {
            db.execute("INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?, ?, 2, ?, 'x')", params![key, layout(&ids), seq]).unwrap();
        }

        repair_ui_state(db, "/home/nobody");

        let row = |key: &str| db.query_row("SELECT value, server_seq FROM ui_state WHERE key = ?", [key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).unwrap();
        assert_eq!(row("legacy-open-chats"), (layout(&[alone]), 10));
        assert_eq!(row("topics-project-panes-abc"), (layout(&[chat]), 9));
    }

    #[test]
    fn the_tabs_of_an_archived_or_vanished_card_go_and_a_live_ones_stay() {
        let database = opened("tabs");
        let db = database.connection();
        db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        db.execute("INSERT INTO tasks (id, text, project_id, created_at, updated_at) VALUES ('live', 't', 'p', 'now', 'now')", []).unwrap();
        for id in ["live", "gone"] {
            db.execute("INSERT INTO ui_state (key, value, updated_at) VALUES (?, '{}', 'now')", [format!("task-browser-tabs:{id}")]).unwrap();
        }
        assert_eq!(sweep_archived_task_browser_state(db).unwrap().0, 1);
        let left: String = db.query_row("SELECT key FROM ui_state", [], |r| r.get(0)).unwrap();
        assert_eq!(left, "task-browser-tabs:live");
    }
}
