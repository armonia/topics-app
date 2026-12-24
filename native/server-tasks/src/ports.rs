//! What this crate needs from parts of the server owned by other cards. The
//! director wires these; tests use fakes.

/// Clock and ids, injected as Bun's `ServiceOpts` injects them.
pub trait Ports: Sync {
    /// `new Date().toISOString()`.
    fn now(&self) -> String {
        topics_server_core::js::iso_time(topics_server_core::js::now_ms())
    }
    /// `crypto.randomUUID()`.
    fn uuid(&self) -> String;
}
