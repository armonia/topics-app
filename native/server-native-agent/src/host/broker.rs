//! `ports::Broker` over the server's AI broker client, which the Claude Code
//! area builds. It is looked up at each call: without one every turn fails in
//! its chat with the reason.

use std::sync::Arc;

use async_trait::async_trait;
use topics_server_claude_code::api::{PoolSpec, SessionHandlers, SpawnOpts};
use topics_server_claude_code::bridge::{AiBridgeClient, BridgeError};

use crate::ports::{Attached, Broker, BrokerSession, BrokerSink, SpawnError, SpawnRequest};

pub type BrokerLookup = Box<dyn Fn() -> Option<AiBridgeClient> + Send + Sync>;

const UNWIRED: &str = "not wired: server-claude-code::AiBridgeClient";

pub struct Bridge(pub BrokerLookup);

impl Bridge {
    fn client(&self) -> Result<AiBridgeClient, String> {
        (self.0)().ok_or_else(|| UNWIRED.to_string())
    }
}

struct Frames(Arc<dyn BrokerSink>);

impl SessionHandlers for Frames {
    fn on_data(&self, chunk: &[u8], offset: u64) {
        self.0.on_data(chunk, offset);
    }
    fn on_stderr(&self, chunk: &[u8]) {
        self.0.on_stderr(chunk);
    }
    fn on_exit(&self, code: Option<i32>, end_offset: Option<u64>) {
        self.0.on_exit(code.map(i64::from), end_offset);
    }
}

#[async_trait]
impl Broker for Bridge {
    async fn ensure_connected(&self) -> Result<(), String> {
        self.client()?.ensure_connected().await.map_err(|e| e.to_string())
    }
    fn register_handlers(&self, id: &str, sink: Arc<dyn BrokerSink>) {
        if let Ok(client) = self.client() {
            client.register_handlers(id, Arc::new(Frames(sink)));
        }
    }
    fn unregister(&self, id: &str) {
        if let Ok(client) = self.client() {
            client.unregister(id);
        }
    }
    async fn spawn(&self, id: &str, request: SpawnRequest) -> Result<Option<u32>, SpawnError> {
        let client = self.client().map_err(SpawnError::Broker)?;
        let pool = request.pool.map(|p| PoolSpec { key: p.key, max: p.max as u32, lifetime: p.lifetime as u32 });
        let opts = SpawnOpts { cli_path: request.cli_path, args: request.args, cwd: request.cwd, env: request.env, pool };
        match client.spawn(id, opts).await {
            Ok(ack) => Ok(ack.pid.and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 0)),
            Err(BridgeError::SpawnRefused(why)) => Err(SpawnError::Refused(why)),
            Err(e) => Err(SpawnError::Broker(e.to_string())),
        }
    }
    fn write(&self, id: &str, line: &str) -> Result<(), String> {
        self.client()?.write_stdin(id, line, None).map_err(|e| e.to_string())
    }
    fn kill(&self, id: &str) {
        if let Ok(client) = self.client() {
            client.kill_session(id);
        }
    }
    fn detach(&self, id: &str) {
        if let Ok(client) = self.client() {
            client.detach(id);
        }
    }
    async fn attach_whole(&self, id: &str, offset: u64, tries: Option<u32>) -> Result<Attached, String> {
        let found = self.client()?.attach_whole(id, offset, tries).await.map_err(|e| e.to_string())?;
        Ok(Attached { alive: found.alive, missing: found.missing, exit_code: found.exit_code.map(i64::from), end_offset: found.end_offset })
    }
    async fn attach_probe(&self, id: &str, offset: u64) -> Result<Attached, String> {
        let found = self.client()?.attach(id, offset, Some(1)).await.map_err(|e| e.to_string())?;
        Ok(Attached { alive: found.alive, missing: found.missing, exit_code: found.exit_code.map(i64::from), end_offset: found.end_offset })
    }
    async fn has_live_session(&self, id: &str) -> Result<bool, String> {
        Ok(self.client()?.has_live_session(id).await)
    }
    async fn list(&self) -> Result<Vec<BrokerSession>, String> {
        let rows = self.client()?.list_sessions().await.map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|s| BrokerSession { id: s.id, alive: s.alive, end_offset: s.end_offset, created_at: (s.created_at > 0).then_some(s.created_at) })
            .collect())
    }
    async fn pid_of(&self, id: &str) -> Option<u32> {
        let rows = self.client().ok()?.list_sessions().await.ok()?;
        rows.into_iter().find(|s| s.id == id).and_then(|s| u32::try_from(s.pid).ok()).filter(|pid| *pid > 0)
    }
    fn on_reconnect(&self, hook: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        match self.client() {
            Ok(client) => Box::new(client.on_reconnect(hook)),
            Err(_) => Box::new(|| {}),
        }
    }
}
