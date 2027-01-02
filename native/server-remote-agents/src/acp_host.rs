//! [`AcpHost`] on the server's database. The provider calls it from the agent's
//! own thread, or from a blocking one: a write is run on the server's runtime
//! and waited for.

use tokio::runtime::Handle;
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_core::{js, Db};
use topics_server_shared::server::slash_command_source;

use crate::acp::session_store::{ProviderSession, FORGET_SQL, READ_SQL, WRITE_SQL};
use crate::acp::translate::EngineCommand;
use crate::acp::AcpHost;
use crate::adapter::Deps;
use crate::util::topic_workspace_blocking;

pub struct DbHost {
    deps: Deps,
    server: Handle,
}

impl DbHost {
    pub fn new(deps: Deps) -> Result<Self, String> {
        let server = Handle::try_current().map_err(|e| e.to_string())?;
        Ok(Self { deps, server })
    }

    fn write(&self, change: impl FnOnce(&topics_server_core::rusqlite::Connection) -> topics_server_core::rusqlite::Result<usize> + Send + 'static) -> Result<(), String> {
        let db: Db = self.deps.db.clone();
        let (done, written) = std::sync::mpsc::channel();
        self.server.spawn(async move {
            let _ = done.send(db.write(change).await.map(|_| ()).map_err(|e| e.to_string()));
        });
        written.recv().unwrap_or_else(|_| Err("the server is stopping".into()))
    }
}

impl AcpHost for DbHost {
    fn workspace(&self, session_key: &str) -> Option<String> {
        topic_workspace_blocking(&self.deps.db, self.deps.env.get("HOME").map(String::as_str), session_key)
    }

    fn effort(&self, session_key: &str) -> Option<String> {
        self.deps
            .db
            .read_blocking(|c| c.query_row("SELECT effort FROM topics WHERE session_key = ?1 LIMIT 1", [session_key], |r| r.get(0)).optional())
            .ok()
            .flatten()
            .flatten()
    }

    fn remembered_session(&self, provider: &str, session_key: &str) -> Option<ProviderSession> {
        self.deps
            .db
            .read_blocking(|c| {
                c.query_row(READ_SQL, params![provider, session_key], |r| Ok(ProviderSession { provider_session_id: r.get(0)?, cwd: r.get(1)? })).optional()
            })
            .ok()
            .flatten()
    }

    fn remember_session(&self, provider: &str, session_key: &str, session: &ProviderSession) -> Result<(), String> {
        let (provider, key, session) = (provider.to_string(), session_key.to_string(), session.clone());
        let now = js::iso_time(js::now_ms());
        self.write(move |c| c.execute(WRITE_SQL, params![provider, key, session.provider_session_id, session.cwd, now, now]))
    }

    fn forget_session(&self, provider: &str, session_key: &str) {
        let (provider, key) = (provider.to_string(), session_key.to_string());
        let _ = self.write(move |c| c.execute(FORGET_SQL, params![provider, key]));
    }

    fn engine_commands(&self, session_key: &str, commands: &[EngineCommand], provider: &str, project_path: &str) {
        // The one list the «/» menu reads, whatever engine announced it.
        let list: Vec<_> = commands
            .iter()
            .map(|c| slash_command_source::EngineCommand { name: c.name.clone(), description: c.description.clone(), argument_hint: c.argument_hint.clone(), ..Default::default() })
            .collect();
        slash_command_source::record_engine_commands(session_key, &list, provider, Some(project_path));
    }

    fn warn(&self, message: &str) {
        eprintln!("{message}");
    }
}
