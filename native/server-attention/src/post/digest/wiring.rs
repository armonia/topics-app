//! `server/boot/digest-wiring.ts`: the digest on the app's own pieces.

use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;

use super::service::DigestService;
use crate::ports::{DigestPorts, Project};

pub const TICK_MS: u64 = 5 * 60_000;

/// The project as a person reads it: its name, never its id or slug.
pub fn project_label(projects: &[Project], by_id: Option<&Project>, project_id: &str) -> String {
    static SUFFIX: OnceLock<Option<Regex>> = OnceLock::new();
    let suffix = SUFFIX.get_or_init(|| Regex::new(r"-[a-z0-9]{5,7}$").ok());
    let bare = suffix.as_ref().map_or_else(|| project_id.into(), |re| re.replace(project_id, ""));
    let hit = by_id.or_else(|| projects.iter().find(|p| p.slug == project_id || p.slug == bare || p.name == bare));
    hit.map(|p| p.name.clone()).unwrap_or_default()
}

/// The boot timer; only the primary sends. The caller spawns it.
pub async fn run_digest<P: DigestPorts>(digest: &DigestService<P>) {
    loop {
        tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
        if !digest.ports.is_primary() {
            continue;
        }
        if let Err(error) = digest.tick().await {
            eprintln!("[digest] tick failed: {error}");
        }
    }
}
