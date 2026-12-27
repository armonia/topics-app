//! `GET /api/hub-live` and the `hub:live` frames (`server/lib/hub-live.ts`): one
//! reader of the usage hub, on a timer only while a window is connected.

use std::sync::Arc;
use std::time::Duration;

use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_hub::local::LocalHub;
use topics_server_shared::api::process_env;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_shared::shared::hub_live::HUB_LIVE_TOPICS;
use topics_server_system_around::product::hub_live::{HubLive, HUB_LIVE_INTERVAL_MS};
use topics_server_system_around::product::ports::{HubHost, HubResponse};

use super::bridge::{client, Upstream};
use crate::wire::attention::{ingest_hub_waiting, refresh_waiting_cards};
use crate::App;

/// How long a write waits for the hub to be read back.
const WRITE_READ_BACK: Duration = Duration::from_secs(3);

/// Weak: the reader lives in the registry of the app it reads.
struct Host(std::sync::Weak<App>);

impl HubHost for Host {
    fn base(&self) -> Option<String> {
        Upstream::Hub.base()
    }

    async fn get(&self, url: &str, timeout_ms: u64) -> Result<HubResponse, String> {
        let client = client().ok_or("no HTTP client")?;
        let asked = async {
            let response = client.get(url).send().await?;
            let status = response.status().as_u16();
            Ok::<_, reqwest::Error>(HubResponse { status, body: response.text().await? })
        };
        match tokio::time::timeout(Duration::from_millis(timeout_ms), asked).await {
            Ok(answered) => answered.map_err(|e| e.to_string()),
            Err(_) => Err(format!("timed out after {timeout_ms} ms")),
        }
    }

    fn broadcast(&self, frame: Value) {
        if let Some(app) = self.0.upgrade() {
            app.ctx.events.publish(frame);
        }
    }

    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn ingest_waiting(&self, hub_items: Option<&Vec<Value>>) -> Option<Value> {
        let app = self.0.upgrade()?;
        ingest_hub_waiting(&app, hub_items)
    }
}

pub(crate) struct Feed(HubLive<Host>);

impl Feed {
    /// A read after a write the hub or the inbox took, so that the window that
    /// wrote does not get the list from before. Bounded: a slow hub holds nothing.
    pub(crate) async fn read_back(app: &Arc<App>) {
        let Some(feed) = app.services.find::<Feed>() else { return };
        let read = async {
            refresh_waiting_cards(app).await;
            feed.0.refresh().await;
        };
        let _ = tokio::time::timeout(WRITE_READ_BACK, read).await;
    }
}

async fn snapshot(app: Arc<App>) -> Response {
    let Some(feed) = app.services.find::<Feed>() else { return Reply::json_status(503, serde_json::json!({ "error": "hub live data not available on this server" })) };
    refresh_waiting_cards(&app).await;
    Reply::json(feed.0.snapshot().await)
}

pub(super) fn install(app: &Arc<App>) {
    let topics = HUB_LIVE_TOPICS.iter().map(ToString::to_string).collect();
    app.services.put(Arc::new(Feed(HubLive::new(Host(Arc::downgrade(app)), topics))));
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    Router::new().route("/api/hub-live", get(move || snapshot(app.clone())))
}

pub(super) fn start(app: &Arc<App>) {
    if quiet_skip("usage hub live feed", &process_env()) {
        return;
    }
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        let every = Duration::from_millis(HUB_LIVE_INTERVAL_MS.unsigned_abs());
        let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        loop {
            beat.tick().await;
            let Some(app) = app.upgrade() else { return };
            let watched = app.services.find::<LocalHub>().is_some_and(|hub| hub.client_count() > 0);
            // Only the primary reads the usage hub on its timer.
            if !watched || app.services.find::<PrimaryRole>().is_some_and(|role| !role.is_primary()) {
                continue;
            }
            let Some(feed) = app.services.find::<Feed>() else { return };
            refresh_waiting_cards(&app).await;
            feed.0.tick().await;
        }
    });
}
