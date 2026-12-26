//! Mail waits, the mail that leaves and the decision digest. See the facade in
//! `crate::api`.

use serde_json::Value;

pub mod digest;
pub mod chat_door;
mod drive;
#[doc(hidden)]
pub mod fakes;
mod js;
pub mod ledger;
pub mod reconcile;
pub mod send;
#[cfg(test)]
mod tests;
pub mod waits;

pub use drive::drive;

/// The tables this area is the one writer of.
pub const OWNED_TABLES: &[&str] = &["mail_waits"];

pub(crate) fn list_visible_waits(db: &topics_server_core::rusqlite::Connection, now_ms: i64, owner: Option<(crate::api::WaitOwnerKind, &str)>) -> Result<Vec<Value>, String> {
    let waits = waits::store::list_visible_waits(db, now_ms, owner).map_err(|e| e.to_string())?;
    waits.into_iter().map(|w| serde_json::to_value(w).map_err(|e| e.to_string())).collect()
}

pub(crate) fn mail_wait_hold_sql(db: &topics_server_core::rusqlite::Connection) -> Result<&'static str, String> {
    waits::wake::mail_wait_hold_sql(db).map_err(|e| e.to_string())
}
