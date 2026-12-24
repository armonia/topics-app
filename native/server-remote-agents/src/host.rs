//! What the external agents need from the rest of the server.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use topics_server_core::Db;

use crate::commands::EngineCommands;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// One bounded command.
#[derive(Debug, Clone, Default)]
pub struct Command {
    pub argv: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// Added to the server's environment.
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

#[derive(Debug, Clone, Default)]
pub struct Output {
    /// `None`: killed, timed out or never started.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

pub trait Host: Send + Sync {
    /// `runBounded`. A GitHub call waits at the server's one door first.
    fn run(&self, command: Command) -> BoxFuture<'_, Output>;
    /// `newestClaudeId(family)`.
    fn newest_claude_id(&self, family: &str) -> String;
}

/// Everything a provider of this crate is built with.
#[derive(Clone)]
pub struct Deps {
    pub db: Db,
    /// `process.env` as the server started.
    pub env: Arc<HashMap<String, String>>,
    pub host: Arc<dyn Host>,
    /// The slash commands the engines announced (`recordEngineCommands`).
    pub commands: Arc<EngineCommands>,
}

impl Deps {
    /// A variable that is set and not empty.
    pub fn env_set(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|v| !v.is_empty())
    }
}
