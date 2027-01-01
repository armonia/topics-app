//! What the owner is told when a project's pause opens: the channels of
//! `server-system-around` over the neighbours. Bun announces behind the sweep, so
//! everything here runs on a blocking thread, never inside the sweep's write.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_attention::api::{project_pause_action_bundle, AttentionStore, OutgoingPushPayload, PushService, SystemNotices};
use topics_server_attention::ports::NoticeLog;
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_core::{js, Ctx};
use topics_server_metering::schedule::agent::Store;
use topics_server_metering::schedule::deliver::send::{SendRequest, Sender};
use topics_server_metering::schedule::deliver::settings::Destination;
use topics_server_metering::schedule::store::Fail;
use topics_server_shared::services::project_pause;
use topics_server_system_around::integrations::ports::{PauseChannels, PauseDelivery};
use topics_server_system_around::integrations::project_pause as channels;
use topics_server_system_around::integrations::project_pause::TopChatEntry;

use super::machine::PauseLimits;
use super::quiet_skip;
use crate::App;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A connection of its own, for the synchronous ports that hold on to one.
fn open(ctx: &Ctx) -> Result<Connection, String> {
    let path = ctx.db.read_blocking(|c| c.query_row("PRAGMA database_list", [], |r| r.get::<_, String>(2))).map_err(|e| e.to_string())?;
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    Ok(db)
}

struct Own(Mutex<Connection>);

impl Store for Own {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        work(&locked(&self.0))
    }
}

impl NoticeLog for Own {
    fn update_by_dedupe_key(&self, dedupe_key: &str, title: &str, body: Option<&str>) -> bool {
        topics_server_db::notification_log::update_notification_by_dedupe_key(&locked(&self.0), &topics_server_db::SystemEnv, dedupe_key, title, body)
    }
}

#[derive(Clone)]
pub(super) struct Owner {
    pub app: Weak<App>,
    pub ctx: Ctx,
    pub limits: Arc<PauseLimits>,
    pub runtime: tokio::runtime::Handle,
}

impl Owner {
    /// `announcePauseOpened`, then the delivery adapter and the bell when nobody was reached.
    pub(super) fn announce(&self, project_id: &str, points: Option<f64>) {
        let (owner, project) = (self.clone(), project_id.to_string());
        self.runtime.spawn_blocking(move || {
            let Some(app) = owner.app.upgrade() else { return };
            let channels_of = Channels { owner: owner.clone(), unreached: Mutex::default() };
            channels::announce_pause_opened(&channels_of, &base_url(&app), &project, points);
            let Some(text) = locked(&channels_of.unreached).take() else { return };
            let title = format!("{}: project paused at its quota limit", channels_of.name_of(&project));
            if !owner.deliver(&project, &title, &text) {
                eprintln!("[project-pause] no push, owner command or delivery adapter reached anyone: the pause stays on the bell");
                owner.record_notice(
                    &format!("project-pause-unreached:{project}"),
                    &js::now_ms().to_string(),
                    "A project is paused and nobody was notified",
                    &text,
                );
            }
        });
    }

    /// Blocking: it runs the adapter.
    pub(super) fn deliver(&self, project_id: &str, title: &str, text: &str) -> bool {
        let Some(sender) = self.app.upgrade().and_then(|app| app.services.find::<Sender>()) else {
            eprintln!("[project-pause] no delivery sender is installed");
            return false;
        };
        let store = match open(&self.ctx) {
            Ok(db) => Own(Mutex::new(db)),
            Err(error) => {
                eprintln!("[project-pause] owner delivery fallback failed: {error}");
                return false;
            }
        };
        channels::deliver_pause_to_owner(&Delivery { sender, store }, project_id, title, text)
    }

    /// `recordSystemNotice`. Blocking.
    pub(super) fn record_notice(&self, key: &str, cycle: &str, title: &str, body: &str) {
        if let Err(error) = self.try_record(key, cycle, title, body) {
            eprintln!("[project-pause] notice not recorded: {error}");
        }
    }

    fn try_record(&self, key: &str, cycle: &str, title: &str, body: &str) -> Result<(), String> {
        let store = self.app.upgrade().and_then(|app| app.services.find::<Mutex<AttentionStore>>()).ok_or("no attention store")?;
        let log = Own(Mutex::new(open(&self.ctx)?));
        SystemNotices::default().record(&mut locked(&store), &log, key, cycle, title, Some(body));
        Ok(())
    }
}

/// The scheme this server listens with, as `post-listen.ts` writes the link.
fn base_url(app: &App) -> String {
    let certs = std::env::var_os("TOPICS_TLS_DIR").filter(|v| !v.is_empty()).map_or_else(|| app.root.join("certs"), std::path::PathBuf::from);
    let no_tls = std::env::var_os("NO_TLS").is_some_and(|v| !v.is_empty());
    let tls = !no_tls && certs.join("fullchain.pem").exists() && certs.join("key.pem").exists();
    format!("{}://localhost:{}", if tls { "https" } else { "http" }, app.port)
}

struct Delivery {
    sender: Arc<Sender>,
    store: Own,
}

impl PauseDelivery for Delivery {
    fn settings(&self) -> (Option<String>, Option<Value>) {
        let settings = self.sender.settings();
        let owner = settings.owner.map(|d| json!({ "channel": d.channel, "chat": d.chat, "thread": d.thread }));
        (settings.adapter.map(|_| "configured".to_string()), owner)
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    fn send(&self, request: &Value) -> Result<String, String> {
        self.sender.send(&self.store, &send_request(request))
    }
}

fn send_request(request: &Value) -> SendRequest {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let values = &request["values"];
    SendRequest {
        key: text(&request["key"]),
        kind: text(&request["kind"]),
        text: text(&request["text"]),
        destination: Destination { channel: text(&values["channel"]), chat: text(&values["chat"]), thread: text(&values["thread"]) },
        title: text(&values["title"]),
        job_id: text(&values["jobId"]),
        run_id: text(&values["runId"]),
    }
}

struct Channels {
    owner: Owner,
    unreached: Mutex<Option<String>>,
}

impl Channels {
    fn info(&self, project_id: &str, points: Option<f64>) -> Option<project_pause::ProjectPauseInfo> {
        let limits = &self.owner.limits;
        self.owner
            .ctx
            .db
            .read_blocking(|db| Ok(project_pause::project_pause_info(db, limits.as_ref(), project_id, points, js::now_ms())))
            .ok()
    }
}

impl PauseChannels for Channels {
    fn name_of(&self, project: &str) -> String {
        let name = self
            .owner
            .ctx
            .db
            .read_blocking(|db| db.query_row("SELECT name FROM projects WHERE id = ?", [project], |r| r.get::<_, Option<String>>(0)));
        name.ok().flatten().filter(|n| !n.is_empty()).unwrap_or_else(|| project.to_string())
    }

    fn limit_of(&self, project: &str, points: Option<f64>) -> Option<f64> {
        self.info(project, points)?.limit
    }

    fn unit_of(&self, project: &str) -> String {
        self.info(project, None).map_or_else(|| "points".to_string(), |i| i.measure_unit.to_string())
    }

    fn points_per_usd(&self) -> Option<f64> {
        self.owner.limits.money.quota.shared(js::now_ms() as f64)?.data["rates"]["pointsPerUsd"].as_f64()
    }

    fn top_chats(&self, project: &str) -> Result<Vec<TopChatEntry>, String> {
        let Some(reading) = self.owner.limits.money.quota.shared(js::now_ms() as f64) else { return Ok(Vec::new()) };
        let row = reading.data["projects"].as_array().into_iter().flatten().find(|p| p["projectId"] == project);
        let chats = row.map_or(&Value::Null, |p| &p["topChats"]);
        if chats.is_null() {
            return Ok(Vec::new());
        }
        serde_json::from_value(chats.clone()).map_err(|e| e.to_string())
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    fn record_notice(&self, key: &str, cycle: &str, title: &str, body: &str) -> Result<(), String> {
        self.owner.try_record(key, cycle, title, body)
    }

    fn send_alert(&self, text: &str) -> Result<Option<bool>, String> {
        let env = std::env::vars().collect();
        let argv = channels::parse_owner_alert_command(&env);
        let quiet = argv.is_some() && quiet_skip("owner alert command");
        Ok(Some(channels::send_owner_alert(argv.as_deref(), text, &self.owner.ctx.home, quiet, channels::ALERT_TIMEOUT)))
    }

    fn action_bundle(&self, project: &str) -> (Value, Value) {
        let bundle = project_pause_action_bundle(project);
        (serde_json::to_value(bundle.actions).unwrap_or(Value::Null), Value::Object(bundle.requests))
    }

    fn send_push(&self, payload: &Value) -> Result<Option<i64>, String> {
        let push = self.owner.app.upgrade().and_then(|app| app.services.find::<PushService>()).ok_or("no push sender")?;
        let payload: OutgoingPushPayload = serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
        let summary = self.owner.runtime.block_on(push.send_notice(topics_server_attention::notices::types::NoticeType::Look, payload, None))?;
        Ok(Some(summary.delivered as i64))
    }

    fn on_unreached(&self, text: &str) -> Result<(), String> {
        *locked(&self.unreached) = Some(text.to_string());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fallback_request_carries_the_destination_and_the_title() {
        let got = send_request(&json!({ "key": "k", "kind": "alert", "text": "t\nb", "values": { "chat": "c", "title": "t", "jobId": "", "runId": "" } }));
        assert_eq!((got.key.as_str(), got.text.as_str(), got.destination.chat.as_str(), got.title.as_str()), ("k", "t\nb", "c", "t"));
        assert!(got.destination.channel.is_empty() && got.job_id.is_empty());
    }
}
