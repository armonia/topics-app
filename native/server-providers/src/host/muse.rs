//! What Muse asks the server ([`MuseHost`]).

use std::collections::BTreeMap;

use async_trait::async_trait;

use crate::api::ChatMessage;
use crate::muse::ports::{BinaryProbe, BridgeSpec, MuseHost, MuseTurnDeadline};

use super::codex::{probe, Server};
use super::turns::{silent, Activity, TURN_TIMEOUT};

struct Deadline {
    activity: Activity,
    expired: tokio::sync::watch::Receiver<bool>,
    task: tokio::task::JoinHandle<()>,
}

#[async_trait]
impl MuseTurnDeadline for Deadline {
    fn note_activity(&self) {
        self.activity.note();
    }

    async fn expired(&self) {
        let mut expired = self.expired.clone();
        if expired.wait_for(|e| *e).await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

impl Drop for Deadline {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[async_trait]
impl MuseHost for Server {
    fn muse_bin(&self) -> Option<String> {
        self.bins.muse()
    }

    async fn probe_binary(&self, path: &str) -> BinaryProbe {
        probe(path).await
    }

    async fn topic_workspace(&self, session_key: &str) -> Option<String> {
        Server::topic_workspace(self, session_key)
    }

    fn reasoning_effort(&self, topic_override: Option<&str>) -> Option<String> {
        self.muse_effort(topic_override)
    }

    async fn fresh_session_preamble(&self, session_key: &str, history: &[ChatMessage]) -> String {
        self.preamble(session_key, history)
    }

    async fn bridge_spec(&self, session_key: &str, dispatch_only: bool) -> Result<BridgeSpec, String> {
        let spec = Server::bridge_spec(self, session_key, dispatch_only.then_some("dispatch"))?;
        Ok(BridgeSpec { command: spec.command, args: spec.args })
    }

    async fn apply_job_quota(&self, session_key: &str, env: &mut BTreeMap<String, String>) {
        let mut pairs: Vec<(String, String)> = env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        // A chat of no card has no quota, and still a cargo folder to share.
        let _ = Server::apply_job_quota(self, session_key, &mut pairs);
        env.extend(pairs);
    }

    async fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: u32) {
        Server::demote_agent_cli(self, session_key, workspace, pid);
    }

    fn is_human_hold(&self, session_key: &str) -> bool {
        self.ctx.plugs.is_human_hold(session_key)
    }

    fn arm_turn_deadline(&self, session_key: &str) -> Box<dyn MuseTurnDeadline> {
        let activity = Activity::now();
        let (over, expired) = tokio::sync::watch::channel(false);
        let waited = silent(self.ctx.plugs.clone(), session_key.to_string(), activity.clone(), TURN_TIMEOUT);
        let task = tokio::spawn(async move {
            waited.await;
            let _ = over.send(true);
        });
        Box::new(Deadline { activity, expired, task })
    }
}
