//! The life signal of a node paired over the network (`services/node-heartbeat.ts`).
//!
//! The probe reads a run no node has: `not_found` proves the tunnel carries, the
//! node is up and it still accepts this device.

use std::future::Future;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::watch;
use url::Url;

use crate::nodes::client::{NodeCallError, NodeClient, NodeFailureReason, NodeVersion, Run};
use crate::nodes::transport::Transport;
use crate::ports::nodes::{MachineRow, NodeRegistry, NodeWiring};

pub const PROBE_RUN_ID: &str = "heartbeat-probe";

/// The calls a probe makes: [`NodeClient`], or a fake.
pub trait ProbeClient: Send + Sync + 'static {
    fn probe(&self, base_url: &str, token: &str) -> impl Future<Output = Result<(), NodeCallError>> + Send;
    fn version(&self, base_url: &str, token: &str) -> impl Future<Output = Option<NodeVersion>> + Send;
    fn models(&self, base_url: &str, token: &str) -> impl Future<Output = Option<Vec<String>>> + Send;
    fn runtimes(&self, base_url: &str, token: &str) -> impl Future<Output = Option<Vec<String>>> + Send;
    fn node_capabilities(&self, base_url: &str, token: &str) -> impl Future<Output = Value> + Send;
    fn summary(&self, base_url: &str, token: &str) -> impl Future<Output = Option<Value>> + Send;
}

impl<T: Transport + 'static, W: NodeWiring + 'static> ProbeClient for NodeClient<T, W> {
    async fn probe(&self, base_url: &str, token: &str) -> Result<(), NodeCallError> {
        self.read_run(Run { base_url, token, run_id: PROBE_RUN_ID, capability: None }, None).await.map(drop)
    }
    async fn version(&self, base_url: &str, token: &str) -> Option<NodeVersion> {
        self.read_version(base_url, token).await.ok()
    }
    async fn models(&self, base_url: &str, token: &str) -> Option<Vec<String>> {
        self.coding_models(base_url, token).await.ok()
    }
    async fn runtimes(&self, base_url: &str, token: &str) -> Option<Vec<String>> {
        self.coding_runtimes(base_url, token).await.ok()
    }
    async fn node_capabilities(&self, base_url: &str, token: &str) -> Value {
        self.capabilities(base_url, token).await.unwrap_or(Value::Null)
    }
    async fn summary(&self, base_url: &str, token: &str) -> Option<Value> {
        self.worktree_summary(base_url, token, false).await.ok().map(|r| r.summary)
    }
}

fn url_host(base_url: &str) -> String {
    let Ok(u) = Url::parse(base_url) else { return String::new() };
    let host = u.host_str().unwrap_or_default();
    match u.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

async fn probe_node<C: ProbeClient, R: NodeRegistry>(client: &C, registry: &R, node: MachineRow) -> bool {
    let Some(base_url) = node.base_url.clone() else { return false };
    let Some(token) = registry.token_of(&node.id).filter(|t| !t.is_empty()) else { return false };
    match client.probe(&base_url, &token).await {
        Ok(()) => {}
        Err(e) if e.reason() == Some(NodeFailureReason::NotFound) => {}
        Err(_) => return false,
    }
    let written = async {
        let mut row = registry.touch(&node.id)?;
        if row.is_some() {
            let (version, models, runtimes, capabilities) = tokio::join!(
                client.version(&base_url, &token),
                client.models(&base_url, &token),
                client.runtimes(&base_url, &token),
                client.node_capabilities(&base_url, &token),
            );
            // Always recorded: a failed read clears the old figures.
            let mut input = json!({
                "version": version.as_ref().and_then(|v| v.version.clone()),
                "models": models,
                "runtimes": runtimes,
                "freeMemoryMb": version.as_ref().and_then(|v| v.free_memory_mb),
                "freeDiskGb": version.as_ref().and_then(|v| v.free_disk_gb),
                "cpuBusyPercent": version.as_ref().and_then(|v| v.cpu_busy_percent),
                "capabilities": capabilities,
            });
            if let Some(v) = &version {
                input["resourceReport"] = Value::Bool(v.resource_report);
            }
            row = registry.record_reported(&node.id, input)?.or(row);
            if let Some(version) = &version {
                // Only a row still keyed by its URL host is renamed.
                if let Some(hostname) = version.hostname.as_deref() {
                    if node.hostname.as_deref() != Some(hostname) && node.hostname.as_deref() == Some(url_host(&base_url).as_str()) {
                        row = registry.rename_host(&node.id, hostname)?.or(row);
                    }
                }
                if !version.worktree_standard {
                    registry.record_worktree_report(&node.id, json!({ "supported": false, "summary": null }))?;
                } else if let Some(summary) = client.summary(&base_url, &token).await.filter(|s| !s.is_null()) {
                    registry.record_worktree_report(&node.id, json!({ "supported": true, "summary": summary }))?;
                }
            }
        }
        if let Some(row) = row {
            registry.refreshed(&row)?;
        }
        Ok::<(), String>(())
    };
    if let Err(error) = written.await {
        registry.log(&format!("nodo: battito di {} non scritto: {error}", node.name));
    }
    true
}

async fn probe_once<C: ProbeClient, R: NodeRegistry + 'static>(client: Arc<C>, registry: Arc<R>) -> u32 {
    let rows = match registry.list() {
        Ok(rows) => rows,
        Err(error) => {
            registry.log(&format!("nodo: sonda dei nodi fallita: {error}"));
            return 0;
        }
    };
    let mut round = tokio::task::JoinSet::new();
    for node in rows {
        let Some(base_url) = node.base_url.as_deref().filter(|u| !u.is_empty()) else { continue };
        if registry.is_cloud(base_url) {
            continue;
        }
        let (client, registry) = (client.clone(), registry.clone());
        round.spawn(async move { probe_node(client.as_ref(), registry.as_ref(), node).await });
    }
    let mut answered = 0;
    while let Some(done) = round.join_next().await {
        answered += u32::from(done.unwrap_or(false));
    }
    answered
}

/// What the 30-second ticker calls. Rounds never overlap.
pub struct NodeProbe<C, R> {
    client: Arc<C>,
    registry: Arc<R>,
    round: Arc<std::sync::Mutex<Option<watch::Receiver<Option<u32>>>>>,
}

impl<C: ProbeClient, R: NodeRegistry + 'static> NodeProbe<C, R> {
    pub fn new(client: Arc<C>, registry: Arc<R>) -> Self {
        Self { client, registry, round: Arc::default() }
    }

    /// Settles when the round it started, or the one already running, ends.
    pub async fn tick(&self) -> u32 {
        let mut done = {
            let mut round = self.round.lock().unwrap_or_else(|p| p.into_inner());
            match round.as_ref() {
                Some(running) => running.clone(),
                None => {
                    let (tell, done) = watch::channel(None);
                    *round = Some(done.clone());
                    let (client, registry, slot) = (self.client.clone(), self.registry.clone(), self.round.clone());
                    tokio::spawn(async move {
                        let answered = probe_once(client, registry).await;
                        *slot.lock().unwrap_or_else(|p| p.into_inner()) = None;
                        let _ = tell.send(Some(answered));
                    });
                    done
                }
            }
        };
        let answered = done.wait_for(Option::is_some).await.ok().and_then(|v| *v);
        answered.unwrap_or(0)
    }
}
