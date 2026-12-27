//! `server/db/session-context.ts`: the current context size of a session, one
//! row overwritten at every measure.

use rusqlite::types::Value;
use rusqlite::{params, Connection, OptionalExtension};

use crate::js;
use crate::{Env, Result};

#[derive(Debug, Clone, PartialEq)]
pub struct SessionContext {
    pub session_key: String,
    pub used_tokens: f64,
    pub window_tokens: f64,
    pub estimated: bool,
    pub model: Option<String>,
    pub measured_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct Measure {
    pub session_key: String,
    pub used_tokens: f64,
    pub window_tokens: f64,
    pub estimated: bool,
    pub model: Option<String>,
}

/// `Math.round`: halves go up.
fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// Records the latest measure. Best-effort: a session with no topic must not
/// fail the turn.
pub fn record_session_context(
    db: &Connection,
    env: &dyn Env,
    input: &Measure,
) -> Option<SessionContext> {
    if !input.used_tokens.is_finite() || input.used_tokens <= 0.0 {
        return None;
    }
    let row = SessionContext {
        session_key: input.session_key.clone(),
        used_tokens: round(input.used_tokens),
        window_tokens: round(input.window_tokens),
        estimated: input.estimated,
        model: input.model.clone(),
        measured_at: js::iso_from_millis(env.now_ms())?,
    };
    let written = db.execute(
        "INSERT INTO session_context (session_key, used_tokens, window_tokens, estimated, model, measured_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(session_key) DO UPDATE SET
         used_tokens = ?2, window_tokens = ?3, estimated = ?4,
         model = ?5, measured_at = ?6",
        params![
            row.session_key,
            row.used_tokens,
            row.window_tokens,
            i64::from(row.estimated),
            row.model,
            row.measured_at,
        ],
    );
    match written {
        Ok(_) => Some(row),
        Err(e) => {
            env.warn(&format!(
                "[context] could not record the measure of {}: {}",
                input.session_key,
                crate::Error::from(e)
            ));
            None
        }
    }
}

/// The last known measure of the session.
pub fn get_session_context(db: &Connection, session_key: &str) -> Result<Option<SessionContext>> {
    let zero_if_nan = |v: Value| {
        let n = js::to_number(&v);
        if n.is_nan() {
            0.0
        } else {
            n
        }
    };
    Ok(db
        .query_row(
            "SELECT * FROM session_context WHERE session_key = ?",
            [session_key],
            |r| {
                let model: Value = r.get("model")?;
                Ok(SessionContext {
                    session_key: js::to_string(&r.get("session_key")?),
                    used_tokens: zero_if_nan(r.get("used_tokens")?),
                    window_tokens: zero_if_nan(r.get("window_tokens")?),
                    estimated: js::to_number(&r.get("estimated")?) == 1.0,
                    model: (model != Value::Null).then(|| js::to_string(&model)),
                    measured_at: js::to_string(&r.get("measured_at")?),
                })
            },
        )
        .optional()?)
}
