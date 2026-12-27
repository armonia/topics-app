//! The screen over WebRTC: the sidecar of `server/webrtc-bridge.ts`, translated
//! by `server-system-around`. Unix only, as the original.

use serde_json::Value;
use topics_server_system_around::integrations::webrtc_bridge::PeerEvent;

pub type PeerHandler = std::sync::Arc<dyn Fn(PeerEvent) + Send + Sync>;

pub trait WebRtc: Send + Sync {
    /// The sidecar's binary exists and is not disabled.
    fn available(&self) -> bool;
    fn offer(&self, peer: &str, target: &str, sdp: &str, handler: PeerHandler);
    fn ice(&self, peer: &str, candidate: &str, sdp_mid: &Value, index: &Value);
    fn close(&self, peer: &str);
}

#[cfg(unix)]
impl WebRtc for topics_server_system_around::integrations::webrtc_bridge::Bridge {
    fn available(&self) -> bool {
        self.available()
    }
    fn offer(&self, peer: &str, target: &str, sdp: &str, handler: PeerHandler) {
        self.offer(peer, target, sdp, handler);
    }
    fn ice(&self, peer: &str, candidate: &str, sdp_mid: &Value, index: &Value) {
        self.ice(peer, candidate, sdp_mid, index);
    }
    fn close(&self, peer: &str) {
        self.close(peer);
    }
}

/// The sidecar of this machine; `None` where there can be none.
pub fn sidecar(root: &std::path::Path) -> Option<std::sync::Arc<dyn WebRtc>> {
    #[cfg(unix)]
    {
        use topics_server_system_around::integrations::webrtc_bridge::{resolve_bin, socket_path, Bridge};
        let env = std::env::vars().collect();
        let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
        let data_dir = std::env::var("DATA_DIR").ok();
        Some(std::sync::Arc::new(Bridge::new(resolve_bin(&env, root), socket_path(&env, &cwd, data_dir.as_deref()))))
    }
    #[cfg(not(unix))]
    {
        let _ = root;
        None
    }
}
