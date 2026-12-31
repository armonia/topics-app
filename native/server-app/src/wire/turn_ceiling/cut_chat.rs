//! Which chats were cut mid-work, and resume before new work (TURN-CEILING-10).

use topics_server_core::rusqlite::Connection;

/// A turn cut longer ago than this is not being resumed any more (the row's
/// time is the turn's start).
pub(super) const CUT_RESUME_MS: i64 = 6 * 60 * 60_000;

/// Did the chat's last turn end in error? A turn cut by a restart says so
/// otherwise, and stays in line.
pub(super) fn resumes_cut(db: &Connection, session_key: &str, since: &str) -> bool {
    let row = db.query_row(
        "SELECT end_reason = 'error' AND timestamp > ?2 FROM messages WHERE session_key = ?1 AND role = 'assistant' ORDER BY sort_order DESC, timestamp DESC LIMIT 1",
        [session_key, since],
        |r| r.get::<_, Option<bool>>(0),
    );
    // Unread, it waits its turn like the others.
    row.ok().flatten().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers TURN-CEILING-10
    #[test]
    fn only_a_recent_turn_ended_in_error_is_a_cut_chat() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (session_key TEXT, role TEXT, end_reason TEXT, timestamp TEXT, sort_order INTEGER);
             INSERT INTO messages VALUES ('cut', 'assistant', 'error', '2026-12-29T17:11:57Z', 1), ('cut', 'user', NULL, '2026-12-29T17:12:00Z', 2),
               ('mended', 'assistant', 'error', '2026-12-29T17:00:00Z', 1), ('mended', 'assistant', 'done', '2026-12-29T17:30:00Z', 2),
               ('restart', 'assistant', 'cut-by-restart', '2026-12-29T17:00:00Z', 1),
               ('open', 'assistant', NULL, '2026-12-29T17:00:00Z', 1),
               ('old', 'assistant', 'error', '2026-12-28T17:00:00Z', 1);",
        )
        .unwrap();
        let cut = |key: &str| resumes_cut(&db, key, "2026-12-29T12:00:00Z");
        assert!(cut("cut"));
        assert!(!["mended", "restart", "open", "old", "never"].into_iter().any(cut));
    }
}
