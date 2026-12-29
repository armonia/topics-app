//! Fixtures of the primary handover tests: folders, the role, and DB files
//! shaped like the primary's.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use topics_server_core::rusqlite::Connection;
use topics_server_fleet::ports::primary::{InstanceEntry, InstanceFiles};
use topics_server_fleet::primary::instance_files;
use topics_server_fleet::primary::replica::ReplicaCommands;
use topics_server_fleet::primary::role::{PrimaryRole, RoleDeps};
use topics_server_fleet::primary::switch::{ReceiveChecks, Switch};

pub const SESSION: &str = "0b7c2a52-6d1e-4a3f-9b58-1f2e3d4c5b6a";
const STATE_SQL: &str = include_str!("../../../../server/db/migrations/20261118110000-primary-state.sql");

pub fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fleet-handover-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// One computer's folders.
pub struct Computer {
    pub root: PathBuf,
    pub state: PathBuf,
    pub app: PathBuf,
    pub projects: PathBuf,
    pub secrets: PathBuf,
    pub db: PathBuf,
}

impl Computer {
    pub fn new(name: &str) -> Self {
        let root = folder(name);
        let state = root.join("state");
        let (app, projects) = (root.join("app-data"), root.join("claude-projects"));
        for dir in [&state.join("data"), &app, &projects] {
            std::fs::create_dir_all(dir).unwrap();
        }
        Self { secrets: state.join(".topics-secrets"), db: state.join("data/topics.db"), root, state, app, projects }
    }

    pub fn checks(&self) -> ReceiveChecks {
        let mut checks = ReceiveChecks::new(self.secrets.clone(), self.app.clone(), self.db.clone(), self.projects.clone(), ReplicaCommands::default());
        checks.holders_of = Box::new(|_| Vec::new());
        checks
    }

    pub fn role(&self, machine_id: &'static str) -> Arc<PrimaryRole> {
        let db = Connection::open(&self.db).unwrap();
        db.execute_batch(STATE_SQL).unwrap();
        let mut deps = RoleDeps::new(Arc::new(Mutex::new(db)), self.app.join("primary-state.json"), move || machine_id.to_string());
        deps.log = Box::new(|_| {});
        Arc::new(PrimaryRole::new(deps).unwrap())
    }
}

/// The tables the handover reads, with `messages` rows and one card.
pub fn primary_db(path: &Path, messages: usize) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch("PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, updated_at TEXT);
        CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, session_key TEXT);
        CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, timestamp TEXT, content TEXT, blocks TEXT, metadata TEXT);
        CREATE TABLE IF NOT EXISTS claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT);
        CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, name TEXT, hostname TEXT, arch TEXT, platform TEXT, daemon_version TEXT,
            status TEXT, base_url TEXT, last_heartbeat_at TEXT, last_seen_at TEXT, acknowledged_warnings TEXT, created_at TEXT, updated_at TEXT);")
    .unwrap();
    db.execute_batch(STATE_SQL).unwrap();
    db.execute("INSERT INTO tasks (id, updated_at) VALUES ('t1', '2026-11-28T11:58:00.000Z')", []).unwrap();
    for i in 0..messages {
        db.execute("INSERT INTO messages (timestamp) VALUES (?1)", [format!("2026-11-28T11:59:{i:02}.000Z")]).unwrap();
    }
    db
}

struct Instance;

impl InstanceFiles for Instance {
    fn entries(&self) -> Vec<InstanceEntry> {
        instance_files::entries()
    }
    fn id_segment(&self) -> String {
        instance_files::ID_SEGMENT.into()
    }
    fn find_cli_transcript(&self, session_id: &str, projects_dir: &Path) -> Option<PathBuf> {
        std::fs::read_dir(projects_dir).ok()?.filter_map(|e| Some(e.ok()?.path().join(format!("{session_id}.jsonl")))).find(|p| p.exists())
    }
    fn decode_column(&self, _: &[u8]) -> Option<String> {
        None
    }
}

pub fn switch() -> Arc<Switch> {
    Arc::new(Switch::new(Arc::new(Instance)).unwrap())
}
