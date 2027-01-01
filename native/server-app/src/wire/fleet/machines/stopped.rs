//! A server that launched cards by itself and now takes another computer for the
//! primary launches nothing, and wakes nobody, without a word. When no person
//! ordered the move, the app says it.

use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db};
use topics_server_fleet::primary::markers::read_retired;

use super::services::Machines;

const RECENT_MS: i64 = 24 * 3_600_000;

/// Once seen it is kept until this server is the primary again: a day after the last
/// launch the silence is the same.
#[derive(Default)]
pub struct Stopped(AtomicBool);

fn launched_lately(db: &Db) -> bool {
    let since = js::iso_time(js::now_ms() - RECENT_MS);
    let asked = db.read_blocking(move |db| {
        db.query_row("SELECT EXISTS (SELECT 1 FROM tasks WHERE dispatch_attempts > 0 AND in_progress_at > ?1)", [since], |r| r.get::<_, bool>(0))
    });
    asked.unwrap_or(false)
}

/// The computer this server takes for the primary, `{id, name}`, when that stopped it.
/// A node of another primary, a move the person ordered and a lease are no surprise.
pub(super) fn by(m: &Machines) -> Option<Value> {
    let role = &m.role;
    let expected = role.is_primary()
        || role.lease_attached()
        || role.channel().is_some()
        || role.order().is_some()
        || m.fence.state().is_some()
        || read_retired(&m.app_data_dir).is_some();
    if expected || !(m.stopped.0.load(Ordering::SeqCst) || launched_lately(&m.db)) {
        m.stopped.0.store(false, Ordering::SeqCst);
        return None;
    }
    m.stopped.0.store(true, Ordering::SeqCst);
    let id = role.state().primary_machine_id?;
    let asked = id.clone();
    let name = m.db.read_blocking(move |db| db.query_row("SELECT name FROM machines WHERE id = ?1", [asked], |r| r.get::<_, String>(0)).optional());
    Some(json!({ "id": id, "name": name.ok().flatten().unwrap_or_default() }))
}
