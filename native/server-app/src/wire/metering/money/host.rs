//! The ports of the money area over the neighbours' public functions.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};

use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, Db};
use topics_server_metering::api::ProfileEmail;
use topics_server_metering::money::ports::{ContextLevel, ContextTable, ContextWindow, DeviceClock, PlanLogin, PlanUsage, PlanWindow, Workspace};
use topics_server_native_agent::access::{self, Access};
use topics_server_prompt::agents as windows;

use crate::App;

static APP: OnceLock<Weak<App>> = OnceLock::new();

/// The native engine's credentials and catalog: the instance its wiring puts in
/// the registry (after this area installs, so it is looked up at each use).
fn native_access() -> Option<Arc<Access>> {
    APP.get().and_then(Weak::upgrade).and_then(|app| app.services.find::<Access>())
}

/// `TOPIC_SESSION_KEY_PREFIX` and `TOPIC_SESSION_KEY_ID_CHARS` of `agent-census.ts`.
pub(super) fn topic_key_matches_sql(key: &str, id: &str) -> String {
    format!("({key} = 'topic:' || substr({id}, 1, 8)\n        OR {key} = 'topic:' || {id})")
}

/// `boardTaskForSession(..).projectId`; `server-shared::services::agent_census` is still empty.
fn board_project(db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
    let by_key = |key: &str| -> rusqlite::Result<Option<String>> {
        let sql = format!(
            "SELECT project_id FROM tasks WHERE assigned_topic_id IS NOT NULL AND archived = 0 AND {} LIMIT 1",
            topic_key_matches_sql("?1", "assigned_topic_id")
        );
        let found: Option<Option<String>> = db.query_row(&sql, [key], |r| r.get(0)).optional()?;
        Ok(found.flatten().filter(|p| !p.is_empty()))
    };
    if session_key.starts_with("topic:") {
        return by_key(session_key);
    }
    let parent: Option<Option<String>> =
        db.query_row("SELECT parent_session_key FROM terminal_sessions WHERE id = ?", [session_key], |r| r.get(0)).optional()?;
    match parent.flatten().filter(|p| p.starts_with("topic:")) {
        Some(parent) => by_key(&parent),
        None => Ok(None),
    }
}

/// `worktreeRootDir()`, as `server-projects` reads it.
pub(in crate::wire) fn worktrees_root(db: &Connection, home: &Path) -> PathBuf {
    let env = topics_server_projects::Env {
        home: home.to_path_buf(),
        topics_home: dirs::topics_home(),
        worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok(),
        // Not read for the root.
        state_dir: PathBuf::new(),
    };
    topics_server_projects::worktree_root(&env, db).into()
}

/// The workspace of one read: the worktree root is taken from that connection.
pub struct MeteringWorkspace {
    home: PathBuf,
    worktrees_root: PathBuf,
}

impl MeteringWorkspace {
    pub fn new(db: &Connection, home: &Path) -> Self {
        Self { home: home.to_path_buf(), worktrees_root: worktrees_root(db, home) }
    }
}

impl Workspace for MeteringWorkspace {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }

    fn board_project_for_session(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
        board_project(db, session_key)
    }

    fn channel_only_people(&self, db: &Connection) -> rusqlite::Result<HashSet<String>> {
        topics_server_system_around::security::identities::channel_only_people(db)
    }

    /// The icons of `shared/channel-origin.ts`, which no crate exports.
    fn is_channel_icon(&self, icon: &str) -> bool {
        matches!(icon, "Discord" | "WhatsApp" | "Telegram")
    }

    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<PathBuf> {
        topics_server_chat::external::claude_transcript_path::find_claude_transcript(&self.home, cwd, claude_session_id)
    }

    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> PathBuf {
        topics_server_chat::external::claude_transcript_path::claude_transcript_path(&self.home, cwd, claude_session_id)
    }

    fn newest_claude_opus(&self) -> String {
        native_access().map_or_else(|| access::newest_claude_id("opus"), |a| a.catalog.newest_claude_id("opus"))
    }

    fn worktrees_root(&self) -> PathBuf {
        self.worktrees_root.clone()
    }
}

/// The zone the person is in: the setting, else the device's.
pub struct MeteringClock {
    pub(super) db: Db,
}

impl DeviceClock for MeteringClock {
    fn device_time_zone(&self) -> String {
        let env = topics_server_machine::Env::from_process();
        let zone = self
            .db
            .read_blocking(|db| Ok(topics_server_machine::time::device_zone(Some(db), &env)))
            .unwrap_or_else(|_| topics_server_machine::time::device_zone(None, &env));
        zone.iana_name().unwrap_or("UTC").to_string()
    }
}

/// The window table of the context slice.
pub struct MeteringContext;

fn level(level: windows::ContextLevel) -> ContextLevel {
    match level {
        windows::ContextLevel::Ok => ContextLevel::Ok,
        windows::ContextLevel::Warn => ContextLevel::Warn,
        windows::ContextLevel::Critical => ContextLevel::Critical,
    }
}

impl ContextTable for MeteringContext {
    fn context_window_for(&self, model: Option<&str>, declared: Option<f64>) -> ContextWindow {
        let found = windows::context_window(model, declared.filter(|d| *d > 0.0).map(|d| d as u64));
        ContextWindow { tokens: found.tokens as f64, known: found.known }
    }

    fn window_covering_measure(&self, window: ContextWindow, model: Option<&str>, used_tokens: f64) -> ContextWindow {
        let covered = windows::window_covering_measure(windows::ContextWindow { tokens: window.tokens as u64, known: window.known }, model, used_tokens);
        ContextWindow { tokens: covered.tokens as f64, known: covered.known }
    }

    fn window_model_for(&self, per_call: Option<&str>, requested: Option<&str>) -> Option<String> {
        windows::window_model_for(per_call, requested)
    }

    fn default_context_window(&self) -> f64 {
        windows::DEFAULT_CONTEXT_WINDOW as f64
    }

    fn level_from_percent(&self, percent: f64) -> ContextLevel {
        level(windows::level_from_percent(percent))
    }

    fn level_from_tokens(&self, used: f64) -> ContextLevel {
        level(windows::level_from_tokens(used))
    }
}

/// The login the sampler reads, from the native engine's credentials. Blocking.
pub struct MeteringLogin {
    profile: ProfileEmail,
}

impl MeteringLogin {
    pub fn new(app: &Arc<App>) -> Self {
        // One server per process: a second set keeps the first.
        let _ = APP.set(Arc::downgrade(app));
        Self { profile: ProfileEmail::default() }
    }

    fn session(&self) -> Result<Option<(Arc<Access>, String)>, String> {
        let access = native_access().ok_or("the native engine's access is not installed")?;
        let token = tokio::runtime::Handle::current().block_on(access.auth.access_token()).map_err(|e| e.to_string())?;
        Ok(token.map(|token| (access, token)))
    }
}

impl PlanLogin for MeteringLogin {
    fn login_email(&self) -> Result<Option<String>, String> {
        match self.session()? {
            Some((_, token)) => self.profile.of(&token),
            None => Ok(None),
        }
    }

    fn read_usage(&self) -> Result<Option<PlanUsage>, String> {
        let Some((access, token)) = self.session()? else { return Ok(None) };
        let usage = tokio::runtime::Handle::current().block_on(access.usage.fetch_usage_as(&token, &access.auth));
        Ok(usage.map(|usage| {
            let window = |w: access::usage_window::Window| PlanWindow { utilization: w.utilization, resets_at_ms: w.resets_at_ms };
            PlanUsage { five_hour: usage.five_hour.map(window), seven_day: usage.seven_day.map(window) }
        }))
    }
}
