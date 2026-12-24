//! `server/lib/agent-auth.ts`: the hard gate of the agent routes. One
//! credential is accepted, the daemon token; anything unreadable refuses.

use topics_gate::Headers;

use crate::ports::DaemonTokenPort;
use crate::server::outbound_gate::constant_time_eq;
use crate::shared::relay_http::is_js_space;

/// The capture of `^Bearer\s+([0-9a-f]{64})$` with the `i` flag.
fn bearer(value: &str) -> Option<&str> {
    let (scheme, rest) = (value.get(..6)?, value.get(6..)?);
    let token = rest.trim_start_matches(is_js_space);
    let ok = scheme.eq_ignore_ascii_case("Bearer")
        && token.len() < rest.len()
        && token.len() == 64
        && token.bytes().all(|b| b.is_ascii_hexdigit());
    ok.then_some(token)
}

/// `agentAuthOk`.
pub fn agent_auth_ok(headers: &Headers, daemon: &impl DaemonTokenPort) -> bool {
    let Some(token) = daemon.daemon_token().filter(|t| !t.is_empty()) else { return false };
    let bearer = headers.get("authorization").and_then(bearer).unwrap_or("");
    let header = headers.get("x-daemon-token").unwrap_or("");
    constant_time_eq(bearer.as_bytes(), token.as_bytes()) || constant_time_eq(header.as_bytes(), token.as_bytes())
}
