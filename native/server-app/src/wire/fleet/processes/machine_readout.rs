//! `GET /api/system/machine-readout[?machine=<id>]` (`routes/machine-readout.ts`):
//! the load screen's process list and sleep countdown, of this machine or of a
//! paired node. Who may ask is the gate's business (the node scope includes it,
//! a paired screen's does not).
//!
//! The answer is always 200 with `{ machine, readout, error }`: «the node does
//! not answer» is something the screen says. The node's token never leaves.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::RawQuery;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{dirs, js, Ctx};
use topics_server_fleet::api::machine::{machine_cores, MachineStore};
use topics_server_fleet::api::processes::LocalReadout;
use topics_server_fleet::nodes::transport::{FetchRequest, HttpTransport, Transport};

use super::host::guard;
use super::routes::query_of;
use crate::App;

const REMOTE_TIMEOUT: Duration = Duration::from_secs(5);
/// Every screen polling the Mac does not become a call to the PC.
const REMOTE_TTL: Duration = Duration::from_secs(15);

type Slot = Arc<tokio::sync::Mutex<Option<(Instant, Value)>>>;

pub(crate) struct Readouts {
    app: Arc<App>,
    state_dir: PathBuf,
    transport: Option<HttpTransport>,
    local: Arc<Mutex<LocalReadout>>,
    /// One slot per node: two askers of the same node share one call.
    remote: Mutex<HashMap<String, Slot>>,
}

impl Readouts {
    async fn fetch(&self, id: &str, base_url: &str) -> (Value, Option<String>) {
        let token = topics_server_metering::machine::node_token::read_node_token(&self.state_dir.to_string_lossy(), id).ok().flatten();
        let Some(token) = token else { return (Value::Null, Some("not_paired".into())) };
        let Some(transport) = &self.transport else { return (Value::Null, Some("unreachable".into())) };
        let request = FetchRequest {
            method: "GET",
            url: format!("{base_url}/api/system/machine-readout"),
            headers: vec![("Accept".into(), "application/json".into()), ("Cookie".into(), format!("topics_device={token}"))],
            body: None,
            timeout: REMOTE_TIMEOUT,
        };
        let Ok(answer) = transport.fetch(request).await else { return (Value::Null, Some("unreachable".into())) };
        if !(200..300).contains(&answer.status) {
            return (Value::Null, Some(format!("http_{}", answer.status)));
        }
        match answer.body.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
            Some(mut body) => match body.get_mut("readout").map(Value::take) {
                Some(readout) if !readout.is_null() => (readout, None),
                _ => (Value::Null, Some("empty".into())),
            },
            None => (Value::Null, Some("unreachable".into())),
        }
    }

    async fn remote(&self, id: &str, name: &Value, base_url: &str) -> Value {
        let slot = guard(&self.remote).entry(id.to_string()).or_default().clone();
        let mut held = slot.lock().await;
        if let Some((at, answer)) = held.as_ref() {
            if at.elapsed() < REMOTE_TTL {
                return answer.clone();
            }
        }
        let (readout, error) = self.fetch(id, base_url).await;
        let answer = json!({ "machine": { "id": id, "name": name, "local": false }, "readout": readout, "error": error });
        *held = Some((Instant::now(), answer.clone()));
        answer
    }

    pub(crate) async fn answer(&self, wanted: Option<String>) -> Value {
        // The machines area installs the store; without it (the area did not start) that is said.
        let store = self.app.services.find::<MachineStore>();
        let local = match &store {
            Some(store) => store.upsert_local().await.ok(),
            None => None,
        };
        if let Some(wanted) = wanted.filter(|w| !w.is_empty() && local.as_ref().is_none_or(|l| l.id.as_str() != Some(w))) {
            let unknown = |error: &str| json!({ "machine": { "id": wanted, "name": wanted, "local": false }, "readout": null, "error": error });
            let Some(store) = store else { return unknown("machines_unavailable") };
            let Some(row) = store.get(&wanted).await.ok().flatten() else { return unknown("unknown_machine") };
            let id = row.id.as_str().unwrap_or(&wanted).to_string();
            let base_url = row.base_url.as_str().unwrap_or_default();
            // `isCloudBaseUrl`: a cloud node runs no Topics to ask.
            if base_url.is_empty() || base_url.starts_with("claude-cloud://") {
                return json!({ "machine": { "id": id, "name": row.name, "local": false }, "readout": null, "error": "not_a_node" });
            }
            return self.remote(&id, &row.name, base_url).await;
        }
        let reader = self.local.clone();
        let readout = tokio::task::spawn_blocking(move || {
            let total = topics_server_fleet::machine::host::memory_bytes().map(|(total, _)| (total / (1024.0 * 1024.0)).round());
            let platform = topics_server_fleet::machine::host::platform();
            guard(&reader).read(js::now_ms(), &platform, machine_cores(), total)
        })
        .await
        .unwrap_or(Value::Null);
        let name = local.as_ref().map_or_else(|| Value::String(hostname()), |l| l.name.clone());
        let id = local.as_ref().map_or(Value::Null, |l| l.id.clone());
        json!({ "machine": { "id": id, "name": name, "local": true }, "readout": readout, "error": null })
    }
}

fn hostname() -> String {
    std::process::Command::new("hostname").output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

/// `Response.json`, which this route answers with instead of `ctx.json`.
fn plain_json(body: Value) -> Response {
    ([(header::CONTENT_TYPE, "application/json;charset=utf-8")], js::stringify(&body)).into_response()
}

/// The load screen reads the same cache of the paired machines, so it lives in
/// the registry. Put at install: a router is built again for every internal call.
pub(super) fn install(app: &Arc<App>) {
    let readouts = Arc::new(Readouts {
        app: app.clone(),
        state_dir: dirs::state_dir(&app.root),
        transport: HttpTransport::new().map_err(|e| eprintln!("[machine-readout] no HTTP client: {e}")).ok(),
        local: Arc::default(),
        remote: Mutex::default(),
    });
    app.services.put(readouts);
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let readouts = app.services.get::<Readouts>();
    Router::new().route(
        "/api/system/machine-readout",
        get(move |RawQuery(raw): RawQuery| {
            let readouts = readouts.clone();
            async move { plain_json(readouts.answer(query_of(raw).remove("machine")).await) }
        }),
    )
}
