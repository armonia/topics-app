//! `server/lib/boot-native-turns.ts`: what the boot does with the native turns
//! the broker still holds, and which provider owns a surviving turn.

/// One provider's answer about a session.
#[derive(Debug, Clone)]
pub struct TurnOwnerClaim {
    pub name: String,
    pub claims: bool,
    pub alive: bool,
}

/// A live process wins; a dead claim is taken only when nobody runs one.
pub fn pick_turn_owner(claims: &[TurnOwnerClaim]) -> Option<&str> {
    let claimed = || claims.iter().filter(|c| c.claims);
    claimed().find(|c| c.alive).or_else(|| claimed().next()).map(|c| c.name.as_str())
}

#[derive(Debug, Clone)]
pub struct NativeBrokerSession {
    pub id: String,
    pub session_key: String,
    pub alive: bool,
    pub end_offset: f64,
    pub created_at: Option<f64>,
}

/// Whether a dead native store is the turn of the session's open row.
pub fn dead_store_is_open_rows_turn(end_offset: f64, created_at: Option<f64>, row_since: Option<f64>) -> bool {
    match row_since {
        Some(since) if end_offset > 0.0 => created_at.is_none_or(|at| at >= since),
        _ => false,
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct NativeBoot {
    pub alive: Vec<String>,
    pub ended_while_down: Vec<String>,
    pub kill: Vec<String>,
}

pub fn classify_native_boot_sessions(sessions: &[NativeBrokerSession], detached_on: bool, open_row_since: impl Fn(&str) -> Option<f64>) -> NativeBoot {
    let mut out = NativeBoot::default();
    for s in sessions {
        if !detached_on {
            out.kill.push(s.id.clone());
        } else if s.alive && s.end_offset == 0.0 {
            // The host never got its spec (`start` is its first line): the resume sends the message again.
            out.kill.push(s.id.clone());
        } else if s.alive {
            out.alive.push(s.session_key.clone());
        } else if dead_store_is_open_rows_turn(s.end_offset, s.created_at, open_row_since(&s.session_key)) {
            out.ended_while_down.push(s.session_key.clone());
        } else {
            out.kill.push(s.id.clone());
        }
    }
    out
}
