//! Three reads of the Bun server that had no route here: the sessions running
//! outside Topics (`routes/external-sessions.ts`), the hub's live numbers
//! (`routes/hub.ts` over `lib/hub-live.ts`) and a tab permalink resolved
//! (`routes/tabs.ts`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::Query;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::WaitingStore;
use topics_server_browser::{BrowserEngine as _, ChromiumEngine};
use topics_server_core::{js, Reply};
use topics_server_hub::local::LocalHub;
use topics_server_shared::server::tab_resolver::{resolve_tab_ref, BrowserContext, TabResolverDeps};
use topics_server_shared::shared::hub_live::HUB_LIVE_TOPICS;
use topics_server_system_around::api::HubLive;
use topics_server_system_around::product::hub_live::HUB_LIVE_INTERVAL_MS;
use topics_server_system_around::product::ports::{HubHost, HubResponse};

use super::bridge::{client, Upstream};
use crate::wire::shared::SharedPorts;
use crate::{App, Ctx};

type Params = Query<HashMap<String, String>>;

async fn external_sessions(app: Arc<App>, Query(query): Params) -> Response {
    let Some(census) = crate::wire::dispatcher::external_census(&app) else {
        return Reply::error(503, "the outside sessions cannot be told from our own: the claude tracker is not running");
    };
    // The census reads transcripts from disk.
    let read = tokio::task::spawn_blocking(move || (census.list(false), census.by_project())).await;
    let Ok((all, projects)) = read else { return Reply::error(500, "Internal Server Error") };
    let project = query.get("project_id").filter(|p| !p.is_empty());
    let sessions: Vec<_> = all.into_iter().filter(|s| project.is_none_or(|p| s.project_id.as_ref() == Some(p))).collect();
    Reply::json_status(200, json!({ "sessions": sessions, "projects": projects, "generatedAt": js::iso_time(js::now_ms()) }))
}

struct Host(Arc<App>);

impl HubHost for Host {
    fn base(&self) -> Option<String> {
        Upstream::Hub.base()
    }

    async fn get(&self, url: &str, timeout_ms: u64) -> Result<HubResponse, String> {
        let client = client().ok_or("no HTTP client")?;
        let response = client.get(url).timeout(Duration::from_millis(timeout_ms)).send().await.map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        Ok(HubResponse { status, body: response.text().await.map_err(|e| e.to_string())? })
    }

    fn broadcast(&self, frame: Value) {
        self.0.ctx.events.publish(frame);
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    fn ingest_waiting(&self, hub_items: Option<&Vec<Value>>) -> Option<Value> {
        let store = self.0.services.find::<Mutex<WaitingStore>>()?;
        let mut store = store.lock().unwrap_or_else(PoisonError::into_inner);
        // Without an item list the hub's answer goes through as it came.
        store.ingest_hub_items(hub_items?);
        // The bell must not show an item whose card already left review.
        store.sync_cards(None);
        Some(Value::Array(store.list()))
    }
}

struct Feed(HubLive<Host>);

fn feed(app: &Arc<App>) -> Arc<Feed> {
    if let Some(found) = app.services.find::<Feed>() {
        return found;
    }
    let topics = HUB_LIVE_TOPICS.iter().map(|t| t.to_string()).collect();
    app.services.put(Arc::new(Feed(HubLive::new(Host(app.clone()), topics))));
    app.services.get::<Feed>()
}

async fn hub_live(app: Arc<App>) -> Response {
    Reply::json_status(200, feed(&app).0.snapshot().await)
}

/// The feed's timer: it asks the hub only while a window is connected.
pub(super) fn start(app: &Arc<App>) {
    let app = app.clone();
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(Duration::from_millis(HUB_LIVE_INTERVAL_MS as u64));
        beat.tick().await;
        loop {
            beat.tick().await;
            if app.services.find::<LocalHub>().is_some_and(|hub| hub.client_count() > 0) {
                feed(&app).0.tick().await;
            }
        }
    });
}

/// The headless engine and the registered native panes, as the resolver's sources.
fn resolve(app: &Arc<App>, reference: &str) -> Result<Option<Value>, String> {
    let engine = app.services.find::<ChromiumEngine>();
    let delegated = crate::wire::chat_around::delegated_context_ids(app);
    let contexts = move || -> Vec<BrowserContext> {
        let listed = engine.as_ref().map(|e| e.list_contexts()).unwrap_or_default();
        listed.into_iter().filter_map(|c| serde_json::to_value(c).and_then(serde_json::from_value).ok()).collect()
    };
    let panes = move || delegated.clone();
    let cwd = |topic_id: &str| crate::wire::prompt::topic_cwd(app, topic_id);
    app.ctx
        .db
        .read_blocking(|db| {
            let deps = TabResolverDeps {
                db,
                board_ids: &SharedPorts,
                slugs: &SharedPorts,
                task_ids: &SharedPorts,
                list_browser_contexts: Some(&contexts),
                list_delegated_context_ids: Some(&panes),
                resolve_cwd_for_topic: Some(&cwd),
            };
            Ok(resolve_tab_ref(reference, &deps).map(|tab| serde_json::to_value(tab).unwrap_or(Value::Null)))
        })
        .map_err(|e| e.to_string())
}

async fn tab_resolve(app: Arc<App>, Query(query): Params) -> Response {
    let Some(reference) = query.get("ref").filter(|r| !r.trim().is_empty()).cloned() else {
        return Reply::error(400, "ref required (a /tab/… permalink or path)");
    };
    match tokio::task::spawn_blocking(move || resolve(&app, &reference)).await {
        Ok(Ok(Some(tab))) if !tab["conflict"].is_null() => Reply::json_status(409, tab["conflict"].clone()),
        Ok(Ok(Some(tab))) => Reply::json_status(200, tab),
        Ok(Ok(None)) => Reply::error(400, "ref is not a tab permalink"),
        Ok(Err(error)) => Reply::error(500, &error),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let (outside, hub, tabs) = (app.clone(), app.clone(), app.clone());
    Router::new()
        .route("/api/external-sessions", get(move |query: Params| external_sessions(outside.clone(), query)))
        .route("/api/hub-live", get(move || hub_live(hub.clone())))
        .route("/api/tabs/resolve", get(move |query: Params| tab_resolve(tabs.clone(), query)))
}
