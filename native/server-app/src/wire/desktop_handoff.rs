//! `POST /api/tabs/open-in-app` (`server/lib/desktop-handoff.ts`): a Topics link
//! clicked in the browser of the machine where the desktop app runs opens in the
//! app (OSLINK-02). The server is the one that knows both facts: the app's socket
//! is connected here, and the request comes from this machine.

use std::net::{IpAddr, TcpListener};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply};
use topics_server_hub::local::LocalHub;
use topics_server_shared::shared::tab_link::{build_tab_path, parse_tab_ref};

use super::shared::SharedPorts;
use crate::App;

const BUNDLE_ID: &str = "io.armonia.topics.tauri";
/// Shorter than the page's own wait (2.5 s): past it the page has already booted in the browser.
const ACTIVATE_TIMEOUT: Duration = Duration::from_secs(2);

/// Loopback, or an address one of this machine's interfaces holds: only its own
/// can be bound.
fn is_this_machine(address: IpAddr) -> bool {
    let address = address.to_canonical();
    address.is_loopback() || (!address.is_unspecified() && !address.is_multicast() && TcpListener::bind((address, 0)).is_ok())
}

/// Brings the running app to the front. `false` where there is no app to bring.
async fn activate() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let run = tokio::process::Command::new("open").args(["-b", BUNDLE_ID]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).status();
    matches!(tokio::time::timeout(ACTIVATE_TIMEOUT, run).await, Ok(Ok(status)) if status.success())
}

/// The permalink to hand over, in its one spelling.
fn permalink(body: &[u8]) -> Option<String> {
    let body: Value = serde_json::from_slice(body).ok()?;
    build_tab_path(&parse_tab_ref(&SharedPorts, body["path"].as_str()?)?)
}

/// `{ opened: false }`: the browser keeps the page.
async fn open_in_app(app: Arc<App>, ctx: Ctx, body: Bytes) -> Response {
    let Some(path) = permalink(&body) else { return Reply::error(400, "path must be a Topics permalink") };
    let hub = app.services.find::<LocalHub>().filter(|hub| hub.has_desktop_shell());
    let here = !ctx.caller.via_tunnel && is_this_machine(ctx.caller.address);
    let opened = match hub {
        Some(hub) if here && activate().await => hub.send_to_desktop_shells(&json!({ "type": "open-tab", "path": path })) > 0,
        _ => false,
    };
    Reply::json(json!({ "opened": opened }))
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    Router::new().route("/api/tabs/open-in-app", post(move |ctx: Ctx, body: Bytes| open_in_app(app.clone(), ctx, body)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_topics_permalink_is_forwarded() {
        assert_eq!(permalink(br#"{"path":"/task/abc"}"#).as_deref(), Some("/tab/task/abc"));
        for refused in [&br#"{"path":"/api/topics"}"#[..], br#"{"path":7}"#, b"null", b"not json"] {
            assert_eq!(permalink(refused), None);
        }
    }

    #[test]
    fn this_machine_is_loopback_or_one_of_its_own_addresses() {
        for own in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            assert!(is_this_machine(own.parse().unwrap()), "{own}");
        }
        // Documentation ranges: nobody holds them.
        for other in ["192.0.2.7", "::ffff:192.0.2.7", "0.0.0.0"] {
            assert!(!is_this_machine(other.parse().unwrap()), "{other}");
        }
    }
}
