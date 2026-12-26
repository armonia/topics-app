//! [`Broker`] of `api.rs`, over the client.

use std::sync::Arc;

use super::AiBridgeClient;
use crate::api::{AttachResult, Broker, Error, SessionHandlers, SessionInfo, SpawnOpts, Task};

impl Broker for AiBridgeClient {
    /// A program that could not be started answers pid 0 and then exits, as
    /// Bun answers no pid.
    fn spawn<'a>(&'a self, id: &'a str, opts: SpawnOpts, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<i64, Error>> {
        Box::pin(async move {
            let token = self.mark_spawn(id, Some(handlers));
            Ok(self.spawn_marked(id, opts, token).await?.pid.unwrap_or(0))
        })
    }

    fn attach<'a>(&'a self, id: &'a str, from_offset: u64, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<AttachResult, Error>> {
        Box::pin(async move {
            self.register_handlers(id, handlers);
            Ok(AiBridgeClient::attach(self, id, from_offset, None).await?)
        })
    }

    fn write<'a>(&'a self, id: &'a str, data: &'a str) -> Task<'a, Result<(), Error>> {
        Box::pin(async move { Ok(self.write_stdin(id, data, None)?) })
    }

    fn signal<'a>(&'a self, id: &'a str, signal: &'a str) -> Task<'a, Result<(), Error>> {
        Box::pin(async move { Ok(self.send_signal(id, signal)?) })
    }

    fn kill<'a>(&'a self, id: &'a str) -> Task<'a, Result<(), Error>> {
        Box::pin(async move {
            self.kill_session(id);
            Ok(())
        })
    }

    fn list<'a>(&'a self) -> Task<'a, Result<Vec<SessionInfo>, Error>> {
        Box::pin(async move { Ok(self.list_sessions().await?) })
    }
}
