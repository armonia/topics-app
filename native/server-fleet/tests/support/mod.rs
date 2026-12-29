//! Two computers on folders of their own, with the real schema, for the tests
//! of the claim and of the switch.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use topics_server_core::rusqlite::Connection;
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_fleet::ports::machine::CpuGate;
use topics_server_fleet::ports::primary::{InstanceEntry, InstanceFiles};
use topics_server_fleet::primary::instance_files;
use topics_server_fleet::primary::replica::ReplicaCommands;
use topics_server_fleet::primary::role::{PrimaryRole, RoleDeps};
use topics_server_fleet::primary::switch::{PendingChange, ReceiveChecks, Switch};

#[derive(Default, Clone)]
pub struct Said(pub Arc<Mutex<VecDeque<String>>>);

impl Said {
    pub fn push(&self, line: impl Into<String>) {
        self.0.lock().unwrap().push_back(line.into());
    }
    pub fn list(&self) -> Vec<String> {
        self.0.lock().unwrap().iter().cloned().collect()
    }
}

#[allow(dead_code)]
pub struct Cpu;

impl CpuGate for Cpu {
    fn closed(&self, _: f64, was: bool) -> bool {
        was
    }
}

pub struct Files;

impl InstanceFiles for Files {
    fn entries(&self) -> Vec<InstanceEntry> {
        instance_files::entries()
    }
    fn id_segment(&self) -> String {
        instance_files::ID_SEGMENT.into()
    }
    fn find_cli_transcript(&self, session_id: &str, projects_dir: &Path) -> Option<PathBuf> {
        let folders = std::fs::read_dir(projects_dir).ok()?;
        folders.flatten().map(|f| f.path().join(format!("{session_id}.jsonl"))).find(|p| p.exists())
    }
    fn decode_column(&self, _: &[u8]) -> Option<String> {
        None
    }
}

/// Built once: its patterns take seconds to compile without optimisation.
pub fn switch() -> Arc<Switch> {
    static SWITCH: OnceLock<Arc<Switch>> = OnceLock::new();
    SWITCH.get_or_init(|| Arc::new(Switch::new(Arc::new(Files)).unwrap())).clone()
}

/// The migrations run once per test binary; every computer starts from a copy.
fn template() -> &'static [u8] {
    static TEMPLATE: OnceLock<Vec<u8>> = OnceLock::new();
    TEMPLATE.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("handover-template-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::Embedded, retired: false, fenced: false };
        Database::open(&options, &SystemEnv).unwrap().close(&SystemEnv).unwrap();
        let bytes = std::fs::read(dir.join("topics.db")).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        bytes
    })
}

#[derive(Clone)]
pub struct Computer {
    pub root: PathBuf,
    pub state: PathBuf,
    pub app_data: PathBuf,
    pub secrets: PathBuf,
    pub projects: PathBuf,
    pub data: PathBuf,
    pub db: PathBuf,
    _removed: Arc<Removed>,
}

/// The folder goes with the last handle on the computer.
struct Removed(PathBuf);

impl Drop for Removed {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Computer {
    /// A folder of its own with a migrated database.
    pub fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("handover-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let state = root.join("state");
        let c = Self {
            app_data: root.join("app-data"),
            secrets: state.join(".topics-secrets"),
            projects: root.join("claude-projects"),
            data: state.join("data"),
            db: state.join("data/topics.db"),
            state,
            _removed: Arc::new(Removed(root.clone())),
            root,
        };
        for dir in [&c.data, &c.app_data, &c.projects] {
            std::fs::create_dir_all(dir).unwrap();
        }
        c.ensure_db();
        c
    }

    /// What a boot does where the live database was set aside: a fresh one in its place.
    pub fn ensure_db(&self) {
        if !self.db.exists() {
            std::fs::write(&self.db, template()).unwrap();
        }
    }

    pub fn open(&self) -> Connection {
        let db = Connection::open(&self.db).unwrap();
        db.busy_timeout(std::time::Duration::from_millis(200)).unwrap();
        db
    }

    pub fn role(&self, id: &str) -> Arc<PrimaryRole> {
        let id = id.to_string();
        let mut deps = RoleDeps::new(Arc::new(Mutex::new(self.open())), self.app_data.join("primary-state.json"), move || id.clone());
        deps.log = Box::new(|_| {});
        Arc::new(PrimaryRole::new(deps).unwrap())
    }

    pub fn receive(&self) -> ReceiveChecks {
        let mut checks = ReceiveChecks::new(
            self.secrets.clone(),
            self.app_data.clone(),
            self.db.clone(),
            self.projects.clone(),
            ReplicaCommands::default(),
        );
        checks.holders_of = Box::new(|_| Vec::new());
        checks
    }

    /// The boot half, before the database is opened.
    pub fn boot(&self) -> Result<(), String> {
        switch()
            .apply_pending_primary_change(&PendingChange {
                state_dir: self.state.clone(),
                secrets_dir: self.secrets.clone(),
                db_path: self.db.clone(),
                app_data_dir: self.app_data.clone(),
                projects_dir: self.projects.clone(),
                replica: ReplicaCommands::default(),
                holders_of: Box::new(|_| Vec::new()),
                now: Box::new(|| "2026-11-28T12:00:00.000Z".into()),
                log: Box::new(|_| {}),
            })
            .map(drop)
    }

    /// Cards, a chat bound to a CLI session, and its messages.
    pub fn fill(&self, cards: usize, messages: usize) {
        let db = self.open();
        for i in 0..cards {
            db.execute(
                "INSERT INTO tasks (id, project_id, text, created_at, updated_at) VALUES (?1, 'p', 'card', '2026-11-28T10:00:00.000Z', '2026-11-28T10:00:00.000Z')",
                [format!("t{i}")],
            )
            .unwrap();
        }
        db.execute(
            "INSERT OR IGNORE INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('topic-1', 'chat', 'chat', 'topic:topic-1', '2026-11-28T10:00:00.000Z', '2026-11-28T10:00:00.000Z')",
            [],
        )
        .unwrap();
        for i in 0..messages {
            say(&db, &format!("m{i}"), &format!("2026-11-28T11:59:{i:02}.000Z"));
        }
    }

    pub fn count(&self, sql: &str) -> i64 {
        self.open().query_row(sql, [], |r| r.get(0)).unwrap()
    }
}

pub fn say(db: &Connection, id: &str, at: &str) {
    db.execute("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES (?1, 'topic:topic-1', 'user', ?1, ?2)", [id, at]).unwrap();
}
