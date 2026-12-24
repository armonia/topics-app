//! Which conversation of the agent is behind a chat, remembered across restarts
//! in `provider_sessions`. The database stays with the host: here are the
//! statements it runs and the one rule that is not obvious.

#[derive(Clone, Debug, PartialEq)]
pub struct ProviderSession {
    pub provider_session_id: String,
    pub cwd: Option<String>,
}

/// Parameters: provider, session key. Columns: provider session id, cwd. No
/// table is no memory, not a fault.
pub const READ_SQL: &str = "SELECT provider_session_id, cwd FROM provider_sessions \
     WHERE provider = ? AND session_key = ? LIMIT 1";

/// Parameters: provider, session key, provider session id, cwd, now, now (ISO, UTC, milliseconds).
pub const WRITE_SQL: &str =
    "INSERT INTO provider_sessions (provider, session_key, provider_session_id, cwd, created_at, updated_at) \
     VALUES (?, ?, ?, ?, ?, ?) \
     ON CONFLICT(provider, session_key) DO UPDATE SET \
     provider_session_id = excluded.provider_session_id, cwd = excluded.cwd, updated_at = excluded.updated_at";

/// Parameters: provider, session key.
pub const FORGET_SQL: &str = "DELETE FROM provider_sessions WHERE provider = ? AND session_key = ?";

/// ACP fixes the folder in `session/new`: a session born elsewhere would make
/// the agent work in the wrong place. Unknown on either side is accepted.
pub fn session_matches_cwd(session: &ProviderSession, cwd: Option<&str>) -> bool {
    match (cwd.filter(|c| !c.is_empty()), session.cwd.as_deref().filter(|c| !c.is_empty())) {
        (Some(wanted), Some(born)) => wanted == born,
        _ => true,
    }
}
