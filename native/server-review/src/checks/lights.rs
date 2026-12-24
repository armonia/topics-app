//! `server/services/checks-lights.ts`: the `running` light of the checks, and who
//! is allowed to believe it. The live registry answers, never the row.

use topics_server_core::rusqlite::{Connection, OptionalExtension};

use crate::ports::checks::ChecksLights;

/// The card in progress this session works on. The key holds a prefix of the
/// topic id, which is why it is matched with LIKE.
fn checks_hold_task_id(db: &Connection, session_key: &str) -> Option<String> {
    let topic = session_key.strip_prefix("topic:").unwrap_or(session_key);
    if topic.is_empty() {
        return None;
    }
    db.query_row("SELECT id FROM tasks WHERE status = 'in_progress' AND assigned_topic_id LIKE ? LIMIT 1", [format!("{topic}%")], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
}

/// Is this session silent because it waits for our checks?
pub fn is_checks_hold(db: &Connection, is_running: Option<&dyn Fn(&str) -> bool>, session_key: &str) -> bool {
    checks_hold_task_id(db, session_key).is_some_and(|id| is_running.is_some_and(|live| live(&id)))
}

/// Switches off the lights of rounds the gate no longer has, and asks again for
/// their deliveries. `is_running` is `None` until the route is built.
pub fn sweep_stale_checks_lights(desk: &dyn ChecksLights, is_running: Option<&dyn Fn(&str) -> bool>) -> Vec<String> {
    let Some(live) = is_running else { return Vec::new() };
    let orphaned = match desk.clear_stale(live) {
        Ok(ids) => ids,
        Err(error) => {
            desk.warn(&format!("[checks] passata sulle spie 'running' fallita: {error}"));
            return Vec::new();
        }
    };
    if orphaned.is_empty() {
        return orphaned;
    }
    desk.warn(&format!("[checks] {} spie 'running' spente: il gate non ha piu' quella corsa, e nessuno ne scrivera' il verdetto", orphaned.len()));
    for id in &orphaned {
        desk.announce(id);
        desk.resume(id);
    }
    orphaned
}
