//! What this crate needs from other slices. The server connects these; tests
//! use fakes.

// --- machine -----------------------------------------------------------------

/// The `agentBinPaths` app setting (slice of the settings, its only writer).
pub trait AgentBinSettings: Sync {
    fn agent_bin_paths(&self) -> Option<String>;
    fn set_agent_bin_paths(&self, value: Option<String>);
}

/// The binary resolvers other slices own: `claude-bin`, `codex-bin`, `kimi-bin`.
pub trait ForeignBins {
    fn claude_bin(&self) -> Option<String>;
    fn codex_bin(&self) -> Option<String>;
    fn kimi_bin(&self) -> Option<String>;
    fn reset_bin_caches(&self);
}

pub struct VisionReply {
    pub status: u16,
    pub body: String,
}

/// The HTTPS call to the vision provider. `Err` is the network error message.
pub trait VisionTransport {
    fn post(&self, url: &str, headers: &[(&str, &str)], body: &str, timeout_ms: u64) -> Result<VisionReply, String>;
}
