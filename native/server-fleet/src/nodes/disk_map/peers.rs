//! The maps of the paired machines (`services/disk-map-peers.ts`). Each node
//! measures itself; this server asks for the saved result and keeps the last
//! copy, so the screen never waits on a node and still shows one that is asleep.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::nodes::client::NODE_SESSION_COOKIE;
use crate::nodes::jsval::{iso_time, now_ms, stringify};
use crate::nodes::transport::{FetchRequest, Transport};

const ASK_EVERY_MS: i64 = 60 * 1000;
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct PeerNode {
    pub id: String,
    pub name: String,
    pub base_url: String,
}

/// Who the paired nodes are, this machine and the cloud left out, and their tokens.
pub trait PeerHost: Send + Sync {
    fn nodes(&self) -> Vec<PeerNode>;
    fn token_of(&self, machine_id: &str) -> Option<String>;
}

#[derive(Default)]
struct Kept {
    maps: Map<String, Value>,
    asked: HashMap<String, i64>,
}

pub struct DiskPeers<T> {
    file: PathBuf,
    host: Box<dyn PeerHost>,
    transport: T,
    kept: Mutex<Kept>,
}

impl<T: Transport + 'static> DiskPeers<T> {
    pub fn new(data_dir: PathBuf, host: Box<dyn PeerHost>, transport: T) -> Arc<Self> {
        let file = data_dir.join("disk-map-peers.json");
        let maps = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Arc::new(Self { file, host, transport, kept: Mutex::new(Kept { maps, asked: HashMap::new() }) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Kept> {
        self.kept.lock().unwrap_or_else(|p| p.into_inner())
    }

    async fn read(&self, node: PeerNode) {
        let before = self.lock().maps.get(&node.id).cloned().unwrap_or(Value::Null);
        let failed = |state: &str| json!({ "state": state, "fetchedAt": before["fetchedAt"], "map": before["map"] });
        let mut next = failed("unreachable");
        if let Some(token) = self.host.token_of(&node.id) {
            let request = FetchRequest {
                method: "GET",
                url: format!("{}/api/disk-space/map", node.base_url),
                headers: vec![("Accept".into(), "application/json".into()), ("Cookie".into(), format!("{NODE_SESSION_COOKIE}={token}"))],
                body: None,
                timeout: TIMEOUT,
            };
            // Asleep or away: the last map stays.
            if let Ok(response) = self.transport.fetch(request).await {
                // An older build has no such route, or does not let a node credential reach it.
                if matches!(response.status, 403 | 404) {
                    next = failed("unsupported");
                } else if (200..300).contains(&response.status) {
                    if let Some(map) = response.body.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
                        next = if map["volumes"].is_array() { json!({ "state": "ok", "fetchedAt": iso_time(now_ms()), "map": map }) } else { failed("unsupported") };
                    }
                }
            }
        }
        let mut kept = self.lock();
        kept.maps.insert(node.id, next);
        let tmp = self.file.with_extension("json.tmp");
        let write = || -> std::io::Result<()> {
            if let Some(parent) = self.file.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&tmp, stringify(&Value::Object(kept.maps.clone())))?;
            std::fs::rename(&tmp, &self.file)
        };
        if let Err(error) = write() {
            eprintln!("[disk-map] a node's map not saved: {error}");
        }
    }

    /// What is already here, at once. A node not asked for a minute is asked behind the answer.
    pub fn list(self: &Arc<Self>) -> Value {
        let nodes = self.host.nodes();
        let mut out = Vec::new();
        for node in nodes {
            let mut kept = self.lock();
            let now = now_ms();
            if now - kept.asked.get(&node.id).copied().unwrap_or(0) >= ASK_EVERY_MS {
                kept.asked.insert(node.id.clone(), now);
                let (me, asked) = (self.clone(), node.clone());
                tokio::spawn(async move { me.read(asked).await });
            }
            let mut peer = json!({ "machineId": node.id, "name": node.name });
            let held = kept.maps.get(&node.id).cloned().unwrap_or_else(|| json!({ "state": "waiting", "fetchedAt": null, "map": null }));
            if let (Value::Object(peer), Value::Object(held)) = (&mut peer, held) {
                peer.extend(held);
            }
            out.push(peer);
        }
        Value::Array(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::transport::FetchResponse;

    struct Node(&'static str);

    impl PeerHost for Node {
        fn nodes(&self) -> Vec<PeerNode> {
            vec![PeerNode { id: "n".into(), name: "node".into(), base_url: self.0.into() }]
        }
        fn token_of(&self, _: &str) -> Option<String> {
            Some("t".into())
        }
    }

    struct Answers(Mutex<Vec<Result<(u16, &'static str), String>>>);

    impl Transport for Answers {
        async fn fetch(&self, request: FetchRequest) -> Result<FetchResponse, String> {
            assert_eq!(request.url, "http://node/api/disk-space/map");
            let (status, body) = self.0.lock().unwrap_or_else(|p| p.into_inner()).remove(0)?;
            Ok(FetchResponse { status, headers: Vec::new(), body: Ok(body.into()) })
        }
    }

    #[tokio::test]
    async fn the_last_map_of_a_node_that_went_away_stays_and_an_old_build_is_said() {
        let dir = std::env::temp_dir().join(format!("disk-peers-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let answers = Answers(Mutex::new(vec![Ok((200, r#"{"volumes":[]}"#)), Err("away".into()), Ok((404, ""))]));
        let peers = DiskPeers::new(dir.clone(), Box::new(Node("http://node")), answers);
        assert_eq!(peers.list()[0]["state"], "waiting");
        for expected in ["ok", "unreachable", "unsupported"] {
            peers.read(Node("http://node").nodes().remove(0)).await;
            let peer = peers.lock().maps["n"].clone();
            assert_eq!((peer["state"].as_str(), peer["map"]["volumes"].is_array()), (Some(expected), true));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
