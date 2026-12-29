//! `server/lib/desktop-handoff.ts`, its route (`front-door.ts`): a Topics link
//! clicked in the browser of the machine where the desktop app is running opens
//! in the app (OSLINK-02). The server is the one that knows both facts: the
//! shell's socket is connected here, and the request comes from this machine.
//! The stamp and the framing rule of the app shell are `server-rs/src/assets.rs`.
//!
//! Mounted only by this router, which is the server without Bun: behind Bun the
//! windows are Bun's.

use std::future::Future;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply};
use topics_server_hub::local::LocalHub;
use topics_server_shared::ports::TaskSlug;
use topics_server_shared::shared::tab_link::{build_tab_path, parse_tab_ref};

use super::shared::SharedPorts;
use crate::App;

const BUNDLE_ID: &str = "io.armonia.topics.tauri";
/// Shorter than the page's own wait (2.5 s, `askDesktopApp`): past it the page
/// has already booted in the browser.
const ACTIVATE_TIMEOUT: Duration = Duration::from_secs(2);

/// The addresses of this machine's interfaces.
#[cfg(unix)]
fn own_addresses() -> Vec<IpAddr> {
    let mut out = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // Safety: the list is read until its null end and freed once.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return out;
        }
        let mut next = list;
        while let Some(entry) = next.as_ref() {
            if let Some(address) = entry.ifa_addr.as_ref() {
                match i32::from(address.sa_family) {
                    libc::AF_INET => {
                        let v4 = &*entry.ifa_addr.cast::<libc::sockaddr_in>();
                        out.push(IpAddr::from(v4.sin_addr.s_addr.to_ne_bytes()));
                    }
                    libc::AF_INET6 => {
                        let v6 = &*entry.ifa_addr.cast::<libc::sockaddr_in6>();
                        out.push(IpAddr::from(v6.sin6_addr.s6_addr));
                    }
                    _ => {}
                }
            }
            next = entry.ifa_next;
        }
        libc::freeifaddrs(list);
    }
    out
}

/// The desktop app is activated on macOS only: elsewhere loopback is enough.
#[cfg(not(unix))]
fn own_addresses() -> Vec<IpAddr> {
    Vec::new()
}

/// Loopback, or an address one of this machine's interfaces holds (a LAN or
/// tailnet name of itself).
fn is_this_machine(address: IpAddr, own: impl FnOnce() -> Vec<IpAddr>) -> bool {
    let bare = address.to_canonical();
    bare.is_loopback() || own().iter().any(|a| a.to_canonical() == bare)
}

/// Brings the running app to the front. `false` where there is no app to bring.
async fn activate_desktop_app() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let opened = tokio::task::spawn_blocking(|| topics_server_files::exec::run(&["open", "-b", BUNDLE_ID], Default::default(), ACTIVATE_TIMEOUT));
    matches!(opened.await, Ok(Ok(out)) if out.ok())
}

/// The windows of the desktop app of this computer.
trait Shells: Sync {
    fn connected(&self) -> usize;
    fn send(&self, frame: &Value);
}

impl Shells for LocalHub {
    fn connected(&self) -> usize {
        self.desktop_shells()
    }
    fn send(&self, frame: &Value) {
        self.send_to_desktop_shells(frame);
    }
}

/// Answers `{ opened }`: `false` means the browser keeps the page.
async fn open_in_desktop_app(body: &[u8], from_this_machine: bool, shells: &dyn Shells, slugs: &(dyn TaskSlug + Sync), activate: impl Future<Output = bool> + Send) -> Response {
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let path = body["path"].as_str().and_then(|p| parse_tab_ref(slugs, p)).and_then(|target| build_tab_path(&target));
    let Some(path) = path else { return Reply::error(400, "path must be a Topics permalink") };
    if !from_this_machine || shells.connected() == 0 || !activate.await {
        return Reply::json(json!({ "opened": false }));
    }
    shells.send(&json!({ "type": "open-tab", "path": path }));
    Reply::json(json!({ "opened": true }))
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    Router::new().route(
        "/api/tabs/open-in-app",
        post(move |ctx: Ctx, body: Bytes| {
            let app = app.clone();
            async move {
                let (Some(hub), Some(slugs)) = (app.services.find::<LocalHub>(), app.services.find::<SharedPorts>()) else {
                    return Reply::json(json!({ "opened": false }));
                };
                let here = !ctx.caller.via_tunnel && is_this_machine(ctx.caller.address, own_addresses);
                open_in_desktop_app(&body, here, &*hub, &*slugs, activate_desktop_app()).await
            }
        }),
    )
}

#[cfg(test)]
#[path = "desktop_handoff_tests.rs"]
mod tests;
