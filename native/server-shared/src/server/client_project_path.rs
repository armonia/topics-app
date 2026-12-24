//! `server/lib/client-project-path.ts`: who may write into the project allowlist.

use crate::ports::ClientPathGate;

/// The message every refusal carries.
pub const CLIENT_PROJECT_PATH_ERROR: &str = "path must be inside a known project";

/// True when the write must be refused.
pub fn client_project_path_refused(gate: &dyn ClientPathGate, path: &str) -> bool {
    gate.from_device() && !gate.agent_auth_ok() && !gate.is_client_project_path_accepted(path)
}
