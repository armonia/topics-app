//! The bell, push and waiting items.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub fn install(_app: &Arc<App>) {}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(_app: &Arc<App>) {}

/// The owner's alert, for the mail round and its rules: `"quiet"` keeps the
/// action pending, anything else is what became of it.
pub async fn owner_alert(_app: &Arc<App>, _subject: &str, _scope: &str, _title: &str, _body: &str) -> String {
    eprintln!("[attention] not wired: server-attention::owner_alert");
    "quiet".into()
}

/// What waits on the person, as `GET /api/needs-you` answers it: the digest's rows.
pub fn needs_you(_app: &Arc<App>) -> Result<Vec<serde_json::Value>, String> {
    Err("not wired: server-attention::needs_you".into())
}
