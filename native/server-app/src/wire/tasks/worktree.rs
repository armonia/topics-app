//! `WorktreePorts` for the board.

use topics_server_core::rusqlite::Connection;
use topics_server_tasks::ports::{Clock, WorktreePorts};

use super::Board;

impl Board {
    /// `markSystemChat`: a database without the table has nothing to mark.
    pub(super) fn mark_chat(&self, db: &Connection, topic_id: &str, kind: &str) {
        let _ = db.execute("INSERT OR IGNORE INTO system_chats (topic_id, kind, created_at) VALUES (?, ?, ?)", [topic_id, kind, self.now().as_str()]);
    }
}

impl WorktreePorts for Board {
    fn mark_system_chat(&self, db: &Connection, topic_id: &str, origin: &str) {
        self.mark_chat(db, topic_id, origin);
    }
}
