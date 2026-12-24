//! The parity driver's operations (`muse.*`), with fakes for every port.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::ports::*;
use super::store::MuseStore;
use super::*;
use crate::api::*;

/// The other parts of the server, as the test says they are.
#[derive(Default)]
pub(crate) struct FakeHost {
    pub bin: Option<String>,
    pub workspace: Option<String>,
    pub effort: Option<String>,
    /// Handed over to a fresh session when there is history.
    pub preamble: String,
    pub deadline_ms: Option<u64>,
}

struct FakeDeadline(Option<Duration>);

#[async_trait]
impl MuseTurnDeadline for FakeDeadline {
    fn note_activity(&self) {}
    async fn expired(&self) {
        match self.0 {
            Some(after) => tokio::time::sleep(after).await,
            None => std::future::pending().await,
        }
    }
}

#[async_trait]
impl MuseHost for FakeHost {
    fn muse_bin(&self) -> Option<String> {
        self.bin.clone()
    }
    async fn probe_binary(&self, path: &str) -> BinaryProbe {
        BinaryProbe { available: Path::new(path).exists(), path: Some(path.into()), version: None }
    }
    async fn topic_workspace(&self, _: &str) -> Option<String> {
        self.workspace.clone()
    }
    fn reasoning_effort(&self, topic: Option<&str>) -> Option<String> {
        topic.map(String::from).or_else(|| self.effort.clone())
    }
    async fn fresh_session_preamble(&self, _: &str, history: &[ChatMessage]) -> String {
        if history.is_empty() { String::new() } else { self.preamble.clone() }
    }
    async fn bridge_spec(&self, session_key: &str, _: bool) -> Result<BridgeSpec, String> {
        Ok(BridgeSpec { command: "bun".into(), args: vec![format!("--session-key={session_key}")] })
    }
    async fn apply_job_quota(&self, _: &str, _: &mut BTreeMap<String, String>) {}
    async fn demote_agent_cli(&self, _: &str, _: &str, _: u32) {}
    fn is_human_hold(&self, _: &str) -> bool {
        false
    }
    fn arm_turn_deadline(&self, _: &str) -> Box<dyn MuseTurnDeadline> {
        Box::new(FakeDeadline(self.deadline_ms.map(Duration::from_millis)))
    }
}

#[derive(Default)]
pub(crate) struct FakeStore(pub Mutex<BTreeMap<String, String>>);

impl FakeStore {
    fn ids(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, String>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[async_trait]
impl MuseStore for FakeStore {
    async fn session_id(&self, key: &str) -> Option<String> {
        self.ids().get(key).cloned()
    }
    async fn save_session_id(&self, key: &str, id: &str) {
        self.ids().insert(key.into(), id.into());
    }
    async fn forget_session_id(&self, key: &str) {
        self.ids().remove(key);
    }
    async fn topic_effort(&self, _: &str) -> Option<String> {
        None
    }
    async fn mcp_policy(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

struct FakeSettings(Vec<String>, bool);

impl McpSettings for FakeSettings {
    fn parked_mcp(&self) -> Vec<String> {
        self.0.clone()
    }
    fn gateway_configured(&self) -> bool {
        self.1
    }
}

fn from<T: DeserializeOwned + Default>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

fn to(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn text<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input[key].as_str()
}

/// Runs the turns of one session against a CLI and returns what each said.
async fn turns(input: &Value) -> Result<Value, String> {
    let host = FakeHost {
        bin: text(input, "bin").map(String::from),
        workspace: text(input, "workspace").map(String::from),
        preamble: text(input, "preamble").unwrap_or("").into(),
        deadline_ms: input["deadlineMs"].as_u64(),
        ..Default::default()
    };
    let store = Arc::new(FakeStore::default());
    let key = text(input, "sessionKey").unwrap_or("s").to_string();
    if let Some(stored) = text(input, "stored") {
        store.save_session_id(&key, stored).await;
    }
    let provider = MuseProvider::new(MuseConfig::default(), Arc::new(host), store.clone(), from(&input["env"]));
    provider.start();
    let mut out = Vec::new();
    for turn in input["turns"].as_array().into_iter().flatten() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let handler: Handler = Arc::new(move |event: StreamEvent| {
            let _ = tx.send(event);
        });
        let options = SendOptions { history: serde_json::from_value(turn["history"].clone()).ok(), ..Default::default() };
        let message = text(turn, "message").unwrap_or("");
        provider.send_chat(&key, message, handler, options).await.map_err(|e| e.0)?;
        let abort_on = text(turn, "abortOn");
        let mut events = Vec::new();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(15), rx.recv()).await.map_err(|_| "no end of turn".to_string())?;
            let Some(event) = event else { break };
            let end = matches!(event, StreamEvent::Done { .. } | StreamEvent::Error { .. } | StreamEvent::Aborted { .. });
            if let (StreamEvent::TextDelta { text, .. }, Some(mark)) = (&event, abort_on) {
                if text.contains(mark) {
                    provider.abort(&key, None, AbortReason::User).await.map_err(|e| e.0)?;
                }
            }
            events.push(to(event)?);
            // A turn may report more than once: the linger below collects the rest.
            if end {
                break;
            }
        }
        // Anything said after the end of the turn (a second error) shows up here.
        tokio::time::sleep(Duration::from_millis(input["lingerMs"].as_u64().unwrap_or(0))).await;
        while let Ok(event) = rx.try_recv() {
            events.push(to(event)?);
        }
        out.push(json!({ "events": events, "stored": store.session_id(&key).await, "owns": provider.owns_session(&key) }));
    }
    provider.stop().await;
    Ok(Value::Array(out))
}

pub async fn drive(op: &str, input: Value) -> Result<Value, String> {
    let env: Env = from(&input["env"]);
    let dir = Path::new(text(&input, "dir").unwrap_or(""));
    Ok(match op {
        "muse.buildArgs" => to(args::build(&args::ExecArgs {
            model: text(&input, "model"),
            session_id: text(&input, "sessionId").unwrap_or(""),
            reasoning_effort: text(&input, "reasoningEffort"),
            workspace: text(&input, "workspace"),
            approval_mode: text(&input, "approvalMode"),
            prompt_file: text(&input, "promptFile").unwrap_or(""),
        }))?,
        "muse.buildSingleShot" => to(args::build_single_shot(text(&input, "model"), text(&input, "reasoningEffort"), text(&input, "promptFile").unwrap_or("")))?,
        "muse.parseOneShot" => to(wire::parse_one_shot(text(&input, "stdout").unwrap_or("")))?,
        "muse.extractTerminal" => to(wire::extract_terminal(&input["payload"], text(&input, "type").unwrap_or("")))?,
        "muse.route" => {
            let heard = Arc::new(Mutex::new(Vec::new()));
            let log = heard.clone();
            let sink = move |event: StreamEvent| log.lock().unwrap_or_else(|p| p.into_inner()).push(event);
            let mut state = wire::TurnState::default();
            let mut full = String::new();
            let mut surfaced = Vec::new();
            for event in input["events"].as_array().into_iter().flatten() {
                let text = state.route(event, &sink, &full);
                full.push_str(text.as_deref().unwrap_or(""));
                surfaced.push(text);
            }
            let events = heard.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "events": to(events)?, "surfaced": surfaced, "terminal": to(state.terminal)?, "model": state.model })
        }
        "muse.stalled" => {
            let mut state = wire::TurnState::default();
            for (i, t) in input["tasks"].as_array().into_iter().flatten().enumerate() {
                let task = wire::ToolTask {
                    name: text(t, "name").unwrap_or("").into(),
                    started: t["started"] == true,
                    closed: t["closed"] == true,
                    started_at: t["startedAt"].as_i64(),
                    ..Default::default()
                };
                state.tasks.push((i.to_string(), task));
            }
            to(state.stalled_step(input["now"].as_i64().unwrap_or(0), input["cap"].as_i64().unwrap_or(0)))?
        }
        "muse.resume" => match wire::resume_id(text(&input, "storedSessionId"), input["logExists"] == true) {
            Some(id) => json!({ "mode": "resume", "sessionId": id }),
            None => json!({ "mode": "fresh" }),
        },
        "muse.logExists" => Value::from(wire::session_log_exists(&env, text(&input, "sessionId").unwrap_or(""))),
        "muse.authPath" => to(wire::auth_path(&env))?,
        "muse.hasSession" => Value::from(wire::has_stored_session(&env, &text(&input, "authPath").map(Into::into).unwrap_or_else(|| wire::auth_path(&env)))),
        "muse.safeEnv" => to(wire::safe_env(&env))?,
        "muse.models" => to(models::read_models(dir))?,
        "muse.modelInfo" => Value::Object(models::model_info(&models::read_models(dir))),
        "muse.windows" => to(models::context_windows(&models::read_models(dir)))?,
        "muse.configured" => to(models::configured_model(Path::new(text(&input, "path").unwrap_or(""))))?,
        "muse.default" => Value::from(models::default_model(text(&input, "configured"), &models::read_models(dir))),
        "muse.merge" => mcp_config::merge_settings(&input["real"], input["bridge"].clone())?,
        "muse.stage" => {
            let staged = mcp_config::stage(input["bridge"].clone(), dir)?;
            let inside = staged.0.join("muse");
            let settings = std::fs::read_to_string(inside.join("settings.json")).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            let mode = std::os::unix::fs::MetadataExt::mode(&std::fs::metadata(inside.join("settings.json")).map_err(|e| e.to_string())?) & 0o777;
            #[cfg(not(unix))]
            let mode = 0o600;
            let links: Vec<&str> = ["auth.json", "trust.json", "skills"].into_iter().filter(|n| std::fs::symlink_metadata(inside.join(n)).is_ok_and(|m| m.is_symlink())).collect();
            json!({ "settings": settings, "mode": mode, "links": links })
        }
        "muse.inherit" => {
            let settings = FakeSettings(from(&input["parked"]), input["gateway"] == true);
            to(inheritance::resolve(&env, &settings)?)?
        }
        "muse.coldBoot" => Value::from(inheritance::is_cold_boot_server(&input["def"])?),
        "muse.turns" => turns(&input).await?,
        "muse.complete" => {
            let effort = text(&input, "effort").map(String::from);
            let host = FakeHost { bin: text(&input, "bin").map(String::from), effort, ..Default::default() };
            let provider = MuseProvider::new(MuseConfig::default(), Arc::new(host), Arc::new(FakeStore::default()), env);
            let messages = serde_json::from_value(input["messages"].clone()).map_err(|e| e.to_string())?;
            let options = CompletionOptions { timeout_ms: input["timeoutMs"].as_u64(), ..Default::default() };
            to(provider.complete(messages, options).await.map_err(|e| e.0)?)?
        }
        _ => return Err(format!("unknown op {op}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::muse::store::SqliteStore;
    use topics_server_core::rusqlite::Connection;
    use topics_server_core::Db;

    fn script(name: &str, body: &str) -> (mcp_config::TempDir, String) {
        let dir = mcp_config::TempDir::new(name).unwrap();
        let path = dir.0.join("muse");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let shown = path.to_string_lossy().into_owned();
        (dir, shown)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_session_id_is_kept_in_the_table_the_slice_owns() {
        let dir = mcp_config::TempDir::new("muse-db-").unwrap();
        let path = dir.0.join("t.db");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE muse_sessions (session_key TEXT PRIMARY KEY, muse_session_id TEXT, created_at TEXT, updated_at TEXT);
                 CREATE TABLE topics (session_key TEXT, effort TEXT, mcp_policy TEXT);
                 INSERT INTO topics VALUES ('k', 'low', NULL);",
            )
            .unwrap();
        let store = SqliteStore(Db::new(Some(path), store::OWNED_TABLES.iter().map(|t| t.to_string())));
        assert_eq!(store.session_id("k").await, None);
        store.save_session_id("k", "one").await;
        store.save_session_id("k", "two").await;
        assert_eq!(store.session_id("k").await.as_deref(), Some("two"));
        assert_eq!(store.topic_effort("k").await.as_deref(), Some("low"));
        assert_eq!(store.mcp_policy("k").await, Ok(None));
        store.forget_session_id("k").await;
        assert_eq!(store.session_id("k").await, None);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_deadline_reports_once_and_kills_a_cli_that_ignores_sigterm() {
        let (_dir, bin) = script("muse-hang-", "trap '' TERM\nwhile :; do sleep 0.1; done >/dev/null 2>&1");
        let input = json!({ "bin": bin, "workspace": "/tmp", "env": { "PATH": "/usr/bin:/bin" }, "deadlineMs": 100, "turns": [{ "message": "hi" }] });
        let out = turns(&input).await.unwrap();
        assert_eq!(out[0]["events"], json!([{ "type": "error", "error": "Muse turn timed out after 30 minutes" }]));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_send_stopped_while_the_previous_child_dies_writes_nothing() {
        // Speaks once SIGINT is ignored: a Stop sent before that would just kill it.
        let ready = r#"echo '{"payload_type":"run.output.delta","payload":{"text":"ready"}}'"#;
        let (_dir, bin) = script("muse-slow-", &format!("trap '' INT\n{ready}\nsleep 1 >/dev/null 2>&1"));
        let host = FakeHost { bin: Some(bin), workspace: Some("/tmp".into()), ..Default::default() };
        let env = Env::from([("PATH".into(), "/usr/bin:/bin".into())]);
        let provider = MuseProvider::new(MuseConfig::default(), Arc::new(host), Arc::new(FakeStore::default()), env);
        let quiet: Handler = Arc::new(|_: StreamEvent| {});
        let (tx, mut heard) = tokio::sync::mpsc::unbounded_channel();
        let first: Handler = Arc::new(move |event: StreamEvent| {
            let _ = tx.send(event);
        });
        provider.send_chat("k", "one", first, Default::default()).await.unwrap();
        heard.recv().await.unwrap();
        assert_eq!(provider.is_turn_process_alive("k"), Some(true));
        provider.abort("k", None, AbortReason::User).await.unwrap();
        let waiting = provider.clone();
        let second = tokio::spawn(async move { waiting.send_chat("k", "two", quiet, Default::default()).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        provider.abort("k", None, AbortReason::User).await.unwrap();
        assert_eq!(second.await.unwrap().unwrap().not_sent, Some(true));
        provider.stop().await;
        assert_eq!(provider.is_turn_process_alive("k"), Some(false));
    }
}
