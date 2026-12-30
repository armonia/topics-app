//! `services/model-follow-wiring.ts`: saved model choices follow the successor
//! model, two minutes after boot and every six hours. Only the server that may
//! resume writes.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_chat::api::{TurnLedger, TurnSource};
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_chat::external::chat_tools;
use topics_server_chat_around::ports::{ColumnCodec, TopicPorts};
use topics_server_core::js;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{self, Connection, OpenFlags};
use topics_server_native_agent::access::Access;
use topics_server_native_agent::host::NativeAgent;
use topics_server_providers::registry::registry::Registry;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_system_around::integrations::model_follow::{check, CodexRow, LiveRow, CHECK_EVERY_MS, FIRST_CHECK_DELAY_MS};
use topics_server_system_around::integrations::ports::{FollowModels, FollowWindows};
use topics_server_tasks::ports::Clock;

use super::timers::is_primary;
use super::{e2e, quiet_skip};
use crate::wire::tasks::{date_ms, Board};
use crate::App;

/// The keys of `activeStreams`: the sessions the route holds open.
pub(in crate::wire::system_around) fn route_sessions(app: &App) -> Vec<String> {
    let Some(ledger) = app.services.find::<Mutex<TurnLedger>>() else { return Vec::new() };
    let ledger = ledger.lock().unwrap_or_else(PoisonError::into_inner);
    let open = ledger.snapshot().open;
    open.into_iter().map(|t| t.session_key).filter(|k| ledger.sources_of(k).contains(&TurnSource::Route)).collect()
}

/// A connection of its own: a round makes network calls and must not hold the
/// server's one writer while it does.
pub(super) fn own_connection(app: &App) -> Result<Connection, String> {
    let path = app.ctx.db.read_blocking(|c| Ok(c.path().map(str::to_string))).map_err(|e| e.to_string())?.filter(|p| !p.is_empty()).ok_or("the database has no path")?;
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    Ok(db)
}

struct Models<'a> {
    app: &'a Arc<App>,
    runtime: tokio::runtime::Handle,
}

impl FollowModels for Models<'_> {
    fn parse_claude_id(&self, id: &str) -> Option<(String, i64)> {
        topics_server_tasks::pure::claude_model_id::parse_claude_model_id(id).map(|m| (m.family.as_str().to_string(), i64::from(m.rank)))
    }
    fn date_ms(&self, date: &str) -> Option<i64> {
        date_ms(date).map(|ms| ms.round() as i64)
    }
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn new_id(&self) -> String {
        self.app.services.get::<Board>().uuid()
    }
    fn live_rows(&self) -> Result<Vec<LiveRow>, String> {
        let access = self.app.services.find::<Access>().ok_or("not wired: server-native-agent::access::Access")?;
        let rows = self.runtime.block_on(access.catalog.live_models());
        Ok(rows.into_iter().map(|m| LiveRow { id: m.id, created_at: m.created_at }).collect())
    }
    fn cli_models(&self, live_ids: &[String]) -> Result<Vec<String>, String> {
        let cli = topics_server_claude_code::provider::cli_launch::resolve_cli_path();
        let path = std::env::var("PATH").unwrap_or_default();
        let catalog = topics_server_claude_code::provider::models::ModelCatalog::default();
        Ok(self.runtime.block_on(catalog.discover(&cli, &path, live_ids)))
    }
    fn codex_models(&self) -> Vec<CodexRow> {
        use topics_server_providers::codex::models::{codex_home, read_upgrades};
        let cache = codex_home(|k| std::env::var(k).ok()).join("models_cache.json");
        read_upgrades(&cache).into_iter().map(|u| CodexRow { slug: u.slug, replacement: u.replacement, listed: Some(u.listed) }).collect()
    }
    fn in_flight_session_keys(&self) -> HashSet<String> {
        let Some(ledger) = self.app.services.find::<Mutex<TurnLedger>>() else { return HashSet::new() };
        let open = ledger.lock().unwrap_or_else(PoisonError::into_inner).snapshot().open;
        open.into_iter().map(|t| t.session_key).collect()
    }
    fn probe(&self, model: &str) -> Result<i64, String> {
        let agent = self.app.services.find::<NativeAgent>().ok_or("not wired: server-native-agent::host::NativeAgent")?;
        Ok(i64::from(self.runtime.block_on(agent.probe_model(model))))
    }
}

/// What reading a whole topic needs, as the chat wiring reads it.
struct Topics;

impl TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(orchestrator::list_global_orchestrator_topic_ids(db))
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(chat_tools::limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        chat_tools::read_chat_tools(Some(db), session_key)
    }
}

impl ColumnCodec for Topics {
    fn encode(&self, text: &str) -> Sql {
        topics_server_chat::turn::shared_message_blob::encode_col(Some(text))
    }
    fn decode(&self, value: &Sql) -> Result<Option<String>, String> {
        topics_server_db::decode_col(value).map_err(|e| e.to_string())
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        topics_server_chat::turn::shared_message_blob::encodes_as_blob(text)
    }
    fn machine_marks(&self) -> Vec<String> {
        Vec::new()
    }
}

struct Windows<'a> {
    app: &'a Arc<App>,
}

impl FollowWindows for Windows<'_> {
    fn resume_refused(&self) -> bool {
        !is_primary(self.app)
    }
    fn topic(&self, id: &str) -> Result<Option<Value>, String> {
        let found = self.app.ctx.db.read_blocking(|db| topics_server_chat_around::utils::topics::topic_by_id(db, &Topics, id));
        found.map_err(|e| e.to_string())
    }
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
    fn refresh_model(&self, provider: Option<&str>, session_key: &str) -> Result<(), String> {
        let registry = self.app.services.find::<Registry>().ok_or("not wired: server-providers::Registry")?;
        if let Some(provider) = registry.try_get(provider) {
            provider.refresh_session_config(session_key, &["model".to_string()]);
        }
        Ok(())
    }
    fn announce_task(&self, id: &str) -> Result<(), String> {
        let board = self.app.services.find::<Board>().ok_or("not wired: the board")?;
        if let Some(detail) = board.read(|s| s.get(id, None)).map_err(|e| e.to_string())? {
            let task = serde_json::to_value(&detail.task).map_err(|e| e.to_string())?;
            self.broadcast(json!({ "type": "task:updated", "projectId": task["projectId"], "task": task }));
        }
        Ok(())
    }
    fn announce_board(&self, project_id: &str) -> Result<(), String> {
        let board = self.app.services.find::<Board>().ok_or("not wired: the board")?;
        let settings = board.read(|s| s.get_board_settings(project_id)).map_err(|e| e.to_string())?;
        self.broadcast(json!({ "type": "board:settings", "projectId": project_id, "settings": settings }));
        Ok(())
    }
    fn invalidate_snapshot(&self, provider: &str) {
        if let Some(snapshot) = self.app.services.find::<SnapshotManager>() {
            snapshot.invalidate(provider);
        }
    }
}

fn round(app: &Arc<App>, runtime: tokio::runtime::Handle) {
    let windows = Windows { app };
    if windows.resume_refused() {
        return;
    }
    match own_connection(app) {
        Ok(mut db) => check(&mut db, &Models { app, runtime }, &windows),
        Err(error) => eprintln!("[model-follow] check skipped: {error}"),
    }
}

pub(super) fn start(app: &Arc<App>) {
    // The e2e server writes nothing by itself and probes no API.
    if e2e() || quiet_skip("saved models follow the successor") {
        return;
    }
    let weak: Weak<App> = Arc::downgrade(app);
    let runtime = tokio::runtime::Handle::current();
    super::timers::every(Duration::from_millis(FIRST_CHECK_DELAY_MS), Duration::from_millis(CHECK_EVERY_MS), move || {
        if let Some(app) = weak.upgrade() {
            round(&app, runtime.clone());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use topics_server_native_agent::access::Env;

    /// An unwired probe stopped every round that would move a Claude choice:
    /// the saved choices stayed on the old model.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_probe_of_a_new_claude_model_is_asked_of_the_account() {
        let app = crate::wire::nodes::test_app("follow-probe");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let api = format!("http://{}", listener.local_addr().expect("address"));
        let (said, asked) = tokio::sync::oneshot::channel::<String>();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("a request");
            let mut request = Vec::new();
            let mut chunk = [0u8; 8192];
            // The body is JSON: it has ended when it parses.
            while !String::from_utf8_lossy(&request).split_once("\r\n\r\n").is_some_and(|(_, body)| serde_json::from_str::<Value>(body).is_ok()) {
                match socket.read(&mut chunk).await {
                    Ok(n) if n > 0 => request.extend_from_slice(&chunk[..n]),
                    _ => break,
                }
            }
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
            let _ = said.send(String::from_utf8_lossy(&request).into_owned());
        });
        let home = app.ctx.data_dir.join("home");
        std::fs::create_dir_all(home.join(".claude")).expect("home");
        let account = json!({ "claudeAiOauth": { "accessToken": "fake", "refreshToken": "r", "expiresAt": 4_102_444_800_000u64 } });
        std::fs::write(home.join(".claude/.credentials.json"), account.to_string()).expect("credentials");
        let home = home.to_string_lossy().into_owned();
        let env = Env::new(
            move |name| match name {
                "HOME" => Some(home.clone()),
                "ANTHROPIC_BASE_URL" => Some(api.clone()),
                "TOPICS_CREDENTIALS_KEYCHAIN" => Some("0".into()),
                _ => None,
            },
            false,
        );
        app.services.swap(crate::wire::native_agent::agent_on(&app, env));
        let (of, runtime) = (app.clone(), tokio::runtime::Handle::current());
        let status = tokio::task::spawn_blocking(move || Models { app: &of, runtime }.probe("claude-opus-9-9")).await.expect("probe");
        assert_eq!(status, Ok(200));
        let request = asked.await.expect("the request");
        assert!(request.starts_with("POST /v1/messages") && request.contains("claude-opus-9-9"), "{request}");
    }
}
