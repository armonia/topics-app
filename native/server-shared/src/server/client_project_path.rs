//! `server/lib/client-project-path.ts`: who may write into the project allowlist.

use topics_gate::Headers;

use crate::ports::ClientPathGate;
use crate::server::agent_auth::agent_auth_ok;

/// The message every refusal carries.
pub const CLIENT_PROJECT_PATH_ERROR: &str = "path must be inside a known project";

/// True when the write must be refused.
pub fn client_project_path_refused(gate: &dyn ClientPathGate, headers: &Headers, home: &str, path: &str) -> bool {
    gate.is_from_device() && !agent_auth_ok(headers, home) && !gate.is_client_project_path_accepted(path)
}
