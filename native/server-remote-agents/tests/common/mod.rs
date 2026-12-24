//! A scratch database and a place for the stubs. No network
//! beyond loopback, no real agent, no real model.
#![allow(dead_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use topics_server_core::{rusqlite, Db, SOLE_WRITER};
use topics_server_providers::api::{Handler, StreamEvent};
use topics_server_remote_agents::adapter::Deps;
use topics_server_remote_agents::commands::EngineCommands;

pub struct Scratch(pub PathBuf);

impl Scratch {
    pub fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("remote-agents-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub fn path(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn deps(scratch: &Scratch) -> Deps {
    let path = scratch.0.join("topics.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS topics (session_key TEXT, project_path TEXT, worktree_id TEXT, effort TEXT);
         CREATE TABLE IF NOT EXISTS worktrees (id TEXT, abs_path TEXT, status TEXT);
         CREATE TABLE IF NOT EXISTS provider_sessions (provider TEXT, session_key TEXT, provider_session_id TEXT, cwd TEXT,
             created_at TEXT, updated_at TEXT, PRIMARY KEY (provider, session_key));",
    )
    .unwrap();
    let env = HashMap::from([
        ("HOME".to_string(), scratch.0.to_string_lossy().into_owned()),
        ("PATH".to_string(), std::env::var("PATH").unwrap_or_default()),
    ]);
    Deps {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        env: Arc::new(env),
        commands: Arc::new(EngineCommands::default()),
    }
}

pub fn sql(scratch: &Scratch, statement: &str) {
    rusqlite::Connection::open(scratch.0.join("topics.db")).unwrap().execute_batch(statement).unwrap();
}

/// A handler that keeps what it hears, as JSON.
#[derive(Clone, Default)]
pub struct Heard(pub Arc<Mutex<Vec<serde_json::Value>>>);

impl Heard {
    pub fn handler(&self) -> Handler {
        let heard = self.0.clone();
        Arc::new(move |event: StreamEvent| heard.lock().unwrap().push(serde_json::to_value(event).unwrap()))
    }

    pub fn all(&self) -> Vec<serde_json::Value> {
        self.0.lock().unwrap().clone()
    }

    pub fn kinds(&self) -> Vec<String> {
        self.all().iter().map(|e| e["type"].as_str().unwrap().to_string()).collect()
    }

    /// Waits up to five seconds for an event of this kind.
    pub async fn wait(&self, kind: &str) -> serde_json::Value {
        for _ in 0..500 {
            if let Some(found) = self.all().into_iter().find(|e| e["type"] == kind) {
                return found;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("no {kind} in {:?}", self.all());
    }
}
