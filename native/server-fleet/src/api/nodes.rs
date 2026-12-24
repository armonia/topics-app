//! The other computers (node client), memory and disk, boot sweeps.

/// `NODE_SESSION_COOKIE` and the errors of the node client are filled in with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemSample {
    pub at_ms: i64,
    pub swap_used_mb: Option<u64>,
}
