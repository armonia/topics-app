//! The ways a request to the daemon fails, and which are worth a second attempt
//! (`scripts/lib/bridge/ai-bridge-errors.ts`).

use std::fmt;

use serde_json::Value;
use tokio::sync::oneshot;

/// The reply still on its way for a request that hit the absolute cap. `None`
/// if the socket goes first.
pub type Late = oneshot::Receiver<Option<Value>>;

#[derive(Debug)]
pub enum BridgeError {
    /// The connection, not the daemon: the frame never left or its socket went.
    ConnectionLost(String),
    /// The daemon did not answer in time. `retryable` only when it was silent.
    AckStalled { message: String, retryable: bool, late: Option<Late> },
    /// The daemon is up and could not start the program: resending gets the same.
    SpawnRefused(String),
    /// An application error of the daemon, or of the client itself.
    Other(String),
}

impl BridgeError {
    pub fn message(&self) -> &str {
        match self {
            Self::ConnectionLost(m) | Self::SpawnRefused(m) | Self::Other(m) => m,
            Self::AckStalled { message, .. } => message,
        }
    }

    /// `isRetryableBridgeError`.
    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::ConnectionLost(_) | Self::AckStalled { retryable: true, .. })
    }
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for BridgeError {}

impl From<BridgeError> for crate::api::Error {
    fn from(e: BridgeError) -> Self {
        Self(e.message().to_owned())
    }
}

/// A late pong alone does not condemn the bridge: bytes of a long replay keep
/// it alive.
pub fn should_recycle_socket(now: i64, last_pong_at: i64, last_byte_at: i64, pong_timeout_ms: i64) -> bool {
    now.saturating_sub(last_pong_at) > pong_timeout_ms && now.saturating_sub(last_byte_at) > pong_timeout_ms
}
