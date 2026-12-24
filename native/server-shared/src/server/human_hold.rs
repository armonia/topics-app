//! `server/lib/human-hold.ts`: «this turn waits for a person», the one door.

use super::ask_user_bridge::AskUserBridge;
use crate::ports::PermissionBridge;

/// A question or a permission is on screen for this session.
pub fn is_human_hold(asks: &AskUserBridge, permissions: &dyn PermissionBridge, session_key: &str, now: i64) -> bool {
    asks.has_pending_ask(session_key) || live_permission_age(permissions, session_key, now).is_some()
}

fn live_permission_age(permissions: &dyn PermissionBridge, session_key: &str, now: i64) -> Option<i64> {
    permissions.pending_permission_age_ms(session_key, now).filter(|age| *age < permissions.permission_ttl_ms())
}

/// How long the person has been waited for, from the oldest open thing.
pub fn human_hold_age_ms(asks: &AskUserBridge, permissions: &dyn PermissionBridge, session_key: &str, now: i64) -> Option<i64> {
    // `Option`'s order puts `None` below every age.
    asks.pending_ask_age_ms(session_key, Some(now)).max(live_permission_age(permissions, session_key, now))
}

/// Unblocks everything that waits for a person on this session.
pub fn release_human_hold(asks: &AskUserBridge, permissions: &dyn PermissionBridge, session_key: &str, reason: &str) {
    asks.cancel_ask(session_key, Some(reason));
    permissions.cancel_permissions_for_session(session_key, reason);
}
