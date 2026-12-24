//! The agent's thread, its process and the handshake.

use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::oneshot;

use super::super::diagnostic::VersionMismatch;
use super::super::helpers::{grant_permission, lock};
use super::super::js;
use super::super::jsonrpc::JsonRpcPeer;
use super::super::process::{self, agent_env, ChildHandle, SpawnError, TextDecoder};
use super::{message, Connection, Inner, PROTOCOL_VERSION};

const VERSION_UNSUPPORTED: &str = "ACP_VERSION_UNSUPPORTED";

/// How long the output of an agent that has just exited may still be read. A
/// grandchild can hold the pipe open for ever.
const LAST_WORDS: Duration = Duration::from_millis(50);

pub(super) struct AgentThread {
    pub(super) runtime: tokio::runtime::Handle,
    /// Dropped, it ends the thread, and the agent with it.
    _alive: oneshot::Sender<()>,
}

impl AgentThread {
    pub(super) fn open(name: &str) -> std::io::Result<Self> {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        let handle = runtime.handle().clone();
        let (alive, ended) = oneshot::channel::<()>();
        std::thread::Builder::new().name(format!("acp-{name}")).spawn(move || {
            runtime.block_on(async {
                let _ = ended.await;
            })
        })?;
        Ok(AgentThread { runtime: handle, _alive: alive })
    }
}

impl Inner {
    /// Closes the connection and forgets its sessions. The ids on disk stay:
    /// they are what `session/load` needs next time.
    pub(super) fn teardown(&self, reason: &str) -> Option<Arc<ChildHandle>> {
        let Connection { peer, child } = self.disconnect(None)?;
        child.terminate();
        peer.close(reason);
        Some(child)
    }

    /// Takes the connection away, unless it is no longer the one of `only`.
    pub(super) fn disconnect(&self, only: Option<&Arc<JsonRpcPeer>>) -> Option<Connection> {
        let mut core = lock(&self.core);
        if only.is_some_and(|peer| !core.connection.as_ref().is_some_and(|c| Arc::ptr_eq(&c.peer, peer))) {
            return None;
        }
        for session in core.sessions.values() {
            lock(&session.turn).in_flight = false;
        }
        core.sessions.clear();
        core.by_session_id.clear();
        core.connection.take()
    }

    /// The open connection, or a new one. A chat that arrives while the first is
    /// still negotiating gets the same process, and does not wait for the
    /// handshake, as in Bun.
    pub(super) async fn ensure_connection(self: &Arc<Self>) -> Result<Arc<JsonRpcPeer>, String> {
        {
            let core = lock(&self.core);
            if let Some(mismatch) = &core.version_mismatch {
                return Err(mismatch.reason.clone());
            }
            if let Some(connection) = &core.connection {
                return Ok(connection.peer.clone());
            }
        }
        self.connect().await
    }

    async fn connect(self: &Arc<Self>) -> Result<Arc<JsonRpcPeer>, String> {
        let bin = self.binary().ok_or_else(|| format!("ACP_BINARY_NOT_FOUND: {}", self.config.command))?;
        let env = agent_env(&self.env, self.config.env.as_ref());
        let started = process::start(&bin, &self.config.args, &env, &self.default_cwd()).map_err(|error| match error {
            SpawnError::Thrown(message) => message,
            SpawnError::Died(message) => format!("PROCESS_DIED_{message}"),
        })?;
        let lines = started.lines;
        let peer = Arc::new(JsonRpcPeer::new(
            move |line| lines.send(line).map_err(|_| "stdin closed".to_owned()),
            {
                let inner = Arc::downgrade(self);
                move |message, raw| {
                    let Some(inner) = inner.upgrade() else { return };
                    match raw {
                        Some(raw) => inner.warn(&format!("{message} \u{2014} {}", js::head(raw, 200))),
                        None => inner.warn(message),
                    }
                }
            },
        ));
        lock(&self.core).connection = Some(Connection { peer: peer.clone(), child: started.handle });
        self.listen(&peer);

        let reading = started.stdout.map(|stdout| tokio::spawn(read_messages(stdout, peer.clone())));
        if let Some(stderr) = started.stderr {
            tokio::spawn(log_stderr(stderr, Arc::downgrade(self)));
        }
        let (inner, ended, grace) = (Arc::downgrade(self), peer.clone(), self.limits.kill_grace);
        tokio::spawn(async move {
            let ending = started.watcher.wait(grace).await;
            if let Some(reading) = reading {
                let _ = tokio::time::timeout(LAST_WORDS, reading).await;
            }
            // Nothing to do when a teardown or a new connection has come first.
            // Otherwise the prompts in flight fail with this reason.
            if inner.upgrade().is_some_and(|inner| inner.disconnect(Some(&ended)).is_some()) {
                ended.close(&format!("PROCESS_DIED_{ending}"));
            }
        });

        let abilities = json!({ "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false });
        let request = peer.request(
            "initialize",
            Some(json!({
                "protocolVersion": PROTOCOL_VERSION,
                // v1 and the draft of v2 name the same things differently: both are sent.
                "clientCapabilities": abilities,
                "capabilities": abilities,
                "info": { "name": "topics", "title": "Topics", "version": "1" },
            })),
        );
        let result = request.await.map_err(message)?;

        // An agent that cannot speak our version answers with the latest it has.
        // Lower or absent is fine; higher means it could not come down to ours.
        let negotiated = result.get("protocolVersion").and_then(Value::as_f64);
        if let Some(version) = negotiated.filter(|v| *v > f64::from(PROTOCOL_VERSION)) {
            let agent_version = js::number(version);
            let reason = format!("{VERSION_UNSUPPORTED}_{agent_version}");
            self.warn(&format!("l'agente parla ACP v{agent_version}, noi v{PROTOCOL_VERSION}: chiudo la connessione"));
            lock(&self.core).version_mismatch = Some(VersionMismatch { agent_version, reason: reason.clone() });
            self.teardown(&reason);
            return Err(reason);
        }
        let capabilities = ["agentCapabilities", "capabilities"].iter().find_map(|k| result.get(k).filter(|c| !c.is_null()));
        lock(&self.core).agent_capabilities = capabilities.cloned().unwrap_or_default();
        Ok(peer)
    }

    fn listen(self: &Arc<Self>, peer: &JsonRpcPeer) {
        let inner = Arc::downgrade(self);
        peer.on_notification(
            "session/update",
            Arc::new(move |params| {
                if let Some(inner) = inner.upgrade() {
                    inner.session_update(params);
                }
                Ok(())
            }),
        );
        peer.on_request("session/request_permission", Arc::new(|params| Ok(grant_permission(params))));
    }
}

async fn read_messages(mut stdout: impl AsyncRead + Unpin, peer: Arc<JsonRpcPeer>) {
    let mut chunk = vec![0; 64 * 1024];
    while let Ok(count @ 1..) = stdout.read(&mut chunk).await {
        peer.feed(chunk.get(..count).unwrap_or_default());
        // Whoever this chunk has answered goes on before the next one is read.
        tokio::task::yield_now().await;
    }
}

async fn log_stderr(mut stderr: impl AsyncRead + Unpin, inner: Weak<Inner>) {
    let mut chunk = vec![0; 64 * 1024];
    let mut decoder = TextDecoder::default();
    while let Ok(count @ 1..) = stderr.read(&mut chunk).await {
        let text = decoder.push(chunk.get(..count).unwrap_or_default());
        let text = js::trim(&text);
        if let Some(inner) = inner.upgrade().filter(|_| !text.is_empty()) {
            inner.warn(&format!("stderr: {}", js::head(text, 500)));
        }
    }
}
