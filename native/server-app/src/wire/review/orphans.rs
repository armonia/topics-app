//! The boot sweep of the preview servers a dead server left behind.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;
use topics_server_review::ports::preview::PreviewHost;
use topics_server_shared::api::Env;
use topics_server_shared::server::quiet_mode::quiet_skip;

use super::{claimed_pids, Previews, ReviewHost};
use crate::App;

/// How long a closed preview has to leave its port: past the grace of the kill.
const CLOSE_WAIT: Duration = Duration::from_secs(8);
const REREAD_EVERY: Duration = Duration::from_millis(100);

/// `None`: not armed. The task answers the ports it freed.
pub(super) fn arm(app: &Arc<App>, env: &Env, after: Duration) -> Option<tokio::task::JoinHandle<Vec<u16>>> {
    // The worktrees of a copied database are the real server's, and so are the previews serving them.
    if quiet_skip("preview orphan sweep (closes dev servers)", env) {
        return None;
    }
    if claimed_pids(&app.services).is_none() {
        eprintln!("[review] preview orphan sweep not armed: not wired: server-fleet::api::commands::Commands, a claimed server could not be told from an orphan");
        return None;
    }
    let previews = app.services.find::<Previews>()?;
    let host = app.services.find::<ReviewHost>()?;
    Some(tokio::spawn(async move {
        tokio::time::sleep(after).await;
        let closed = previews.sweep_orphans().await;
        let freed = freed_ports(&host, &closed, CLOSE_WAIT).await;
        if !freed.is_empty() {
            println!("[preview] boot sweep: freed the ports {}", listed(&freed));
        }
        let held: Vec<u16> = closed.into_iter().filter(|port| !freed.contains(port)).collect();
        if !held.is_empty() {
            eprintln!("[preview] boot sweep: still held after the close: {}", listed(&held));
        }
        freed
    }))
}

fn listed(ports: &[u16]) -> String {
    ports.iter().map(u16::to_string).collect::<Vec<_>>().join(", ")
}

/// Of the ports the sweep closed, those nobody holds any more. A kill that was
/// sent is not a port that is free: each one is read again until `wait` is over.
pub(super) async fn freed_ports(host: &ReviewHost, closed: &[u16], wait: Duration) -> Vec<u16> {
    let until = Instant::now() + wait;
    let mut freed = Vec::new();
    for &port in closed {
        loop {
            if matches!(host.listener_pid(port).await, Ok(None)) {
                freed.push(port);
                break;
            }
            if Instant::now() >= until {
                break;
            }
            tokio::time::sleep(REREAD_EVERY).await;
        }
    }
    freed
}
