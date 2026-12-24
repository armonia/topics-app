//! Agents that speak the Agent Client Protocol: one process per agent, JSON-RPC
//! on its stdio, N chats inside it. The port of `server/providers/acp.ts` and
//! `server/providers/acp/`.
//!
//! [`AcpProvider`] is the shell (process, sessions, turns). Everything else is
//! pure and usable on its own.

pub mod agents;
pub mod config_options;
pub mod diagnostic;
pub mod helpers;
pub mod js;
pub mod jsonrpc;
pub mod process;
mod provider;
pub mod session_store;
pub mod translate;

use std::time::Duration;

pub use provider::AcpProvider;
use session_store::ProviderSession;
use translate::EngineCommand;

/// What the Bun provider imported from the rest of the server: the database and
/// the log. Called from the agent's own thread, so a method may block.
pub trait AcpHost: Send + Sync {
    /// The folder of the chat's worktree or project (`getTopicWorkspaceForSession`).
    fn workspace(&self, session_key: &str) -> Option<String>;
    /// The `effort` column of the chat's topic, as stored.
    fn effort(&self, session_key: &str) -> Option<String>;
    /// The agent session remembered for this chat ([`session_store::READ_SQL`]).
    fn remembered_session(&self, provider: &str, session_key: &str) -> Option<ProviderSession>;
    fn remember_session(&self, provider: &str, session_key: &str, session: &ProviderSession) -> Result<(), String>;
    fn forget_session(&self, provider: &str, session_key: &str);
    /// The whole list of commands the agent says it runs (`recordEngineCommands`).
    fn engine_commands(&self, session_key: &str, commands: &[EngineCommand], provider: &str, project_path: &str);
    /// One line of the server log.
    fn warn(&self, message: &str);
}

/// The waits of the provider. The defaults are the values of the Bun server.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Hard cap of a turn.
    pub prompt: Duration,
    /// How long a new prompt waits for the agent to answer the cancel of the one before it.
    pub previous_prompt: Duration,
    /// How long a model or effort change may take before the turn goes on without it.
    pub set_option: Duration,
    /// Between the polite kill and the hard one.
    pub kill_grace: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            prompt: Duration::from_secs(30 * 60),
            previous_prompt: Duration::from_secs(60),
            set_option: Duration::from_secs(10),
            kill_grace: Duration::from_secs(3),
        }
    }
}
