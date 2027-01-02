//! The commands the native runtime is running right now, so the swap freezer can
//! find them (`server/lib/native-command-registry.ts`).

use std::sync::Arc;

use topics_server_shared::server::freeze_cause::FreezeCause;

#[derive(Clone)]
pub struct NativeCommandEntry {
    pub session_key: String,
    /// The root of the command's process tree.
    pub pid: i64,
    pub command: String,
    pub started_at: f64,
    /// Stops the command's own deadline while it is frozen.
    pub on_freeze: Arc<dyn Fn() + Send + Sync>,
    /// Re-arms the deadline with the time that was left, and tells the agent.
    pub on_thaw: Arc<dyn Fn(f64, FreezeCause) + Send + Sync>,
}

/// Keyed by pid, listed in registration order.
#[derive(Default)]
pub struct NativeCommands {
    entries: Vec<NativeCommandEntry>,
}

impl NativeCommands {
    /// The caller must `deregister(pid)` when the command ends.
    pub fn register(&mut self, entry: NativeCommandEntry) {
        match self.entries.iter_mut().find(|e| e.pid == entry.pid) {
            Some(slot) => *slot = entry,
            None => self.entries.push(entry),
        }
    }

    pub fn deregister(&mut self, pid: i64) {
        self.entries.retain(|e| e.pid != pid);
    }

    pub fn list(&self) -> Vec<NativeCommandEntry> {
        self.entries.clone()
    }

    pub fn by_pid(&self, pid: i64) -> Option<&NativeCommandEntry> {
        self.entries.iter().find(|e| e.pid == pid)
    }
}
