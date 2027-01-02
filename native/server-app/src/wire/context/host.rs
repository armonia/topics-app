//! What `server-context` asks of the server around it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde_json::Value;
use topics_server_context::{Paths, RuleConflict};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::snapshot::SnapshotManager;

use crate::App;

pub(super) struct Host {
    app: Arc<App>,
    paths: Paths,
}

impl Host {
    pub(super) fn new(app: Arc<App>) -> Self {
        let paths = super::paths(&app);
        Self { app, paths }
    }
}

/// The crate's writes need a connection of their own (`&mut`, for transactions).
fn writer(app: &App) -> Option<&'static Mutex<Connection>> {
    static WRITER: OnceLock<Mutex<Connection>> = OnceLock::new();
    if WRITER.get().is_none() {
        let path = app.ctx.db.read_blocking(|db| Ok(db.path().map(PathBuf::from))).ok().flatten()?;
        let open = || -> Result<Connection, topics_server_core::rusqlite::Error> {
            let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
            db.busy_timeout(Duration::from_secs(10))?;
            db.pragma_update(None, "foreign_keys", true)?;
            db.pragma_update(None, "synchronous", "NORMAL")?;
            Ok(db)
        };
        match open() {
            Ok(db) => drop(WRITER.set(Mutex::new(db))),
            Err(error) => eprintln!("[Context] no writer: {error}"),
        }
    }
    WRITER.get()
}

impl topics_server_context::Host for Host {
    fn paths(&self) -> &Paths {
        &self.paths
    }

    fn read<T>(&self, run: impl FnOnce(&Connection) -> T) -> Option<T> {
        self.app.ctx.db.read_blocking(|db| Ok(run(db))).map_err(|e| eprintln!("[Context] read failed: {e}")).ok()
    }

    fn write<T>(&self, run: impl FnOnce(&mut Connection) -> T) -> Option<T> {
        let mut db = writer(&self.app)?.lock().unwrap_or_else(PoisonError::into_inner);
        Some(run(&mut db))
    }

    fn publish(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn declared_windows(&self) -> HashMap<String, u64> {
        match self.app.services.find::<SnapshotManager>() {
            Some(snapshots) => topics_server_context::slice::declared_windows(&snapshots.snapshot()),
            // Without the providers no window is declared: the table answers.
            None => HashMap::new(),
        }
    }

    fn latest_envelope(&self) -> Option<(Value, usize)> {
        let prompt = self.app.services.find::<PromptService>()?;
        let envelope = prompt.snapshots.latest()?;
        let tools_chars = prompt.snapshots.turn_tools_size(&envelope.topic_id);
        Some((serde_json::to_value(envelope).ok()?, tools_chars))
    }

    fn rule_conflicts(&self) -> Vec<RuleConflict> {
        let mut env = topics_server_agents::Env::from_process(self.app.root.clone());
        env.channels_home = self.paths.engine_home.clone();
        let Some(registry) = topics_server_agents::registry::read(&env) else { return Vec::new() };
        let text = |v: &Value| v.as_str().map(str::to_owned);
        let issues = registry["issues"].as_array().into_iter().flatten();
        issues
            .filter(|i| i["type"] == "source-contradiction")
            .filter_map(|i| Some(RuleConflict { text: text(&i["text"])?, sources: i["sources"].as_array()?.iter().filter_map(text).collect() }))
            .collect()
    }
}
