use topics_server_core::rusqlite::Connection;

use crate::ports::WorktreePorts;

use super::FakePorts;

impl WorktreePorts for FakePorts {
    fn mark_system_chat(&self, _db: &Connection, topic_id: &str, origin: &str) {
        self.record(serde_json::json!(["markSystemChat", topic_id, origin]));
    }
}
