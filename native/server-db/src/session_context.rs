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
/// fail the turn, and a chat deleted while it worked has no measure to keep.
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
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM topics WHERE session_key = ?1)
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
        Ok(0) => None,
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

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[derive(Default)]
    struct Said(RefCell<Vec<String>>);

    impl Env for Said {
        fn warn(&self, line: &str) {
            self.0.borrow_mut().push(line.to_string());
        }
    }

    /// CHAT-DELETE-01: the last measures of a turn whose chat is gone.
    #[test]
    fn a_chat_that_is_gone_has_no_measure_and_no_error() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT UNIQUE);
             INSERT INTO topics VALUES ('t', 'topic:t');",
        )
        .unwrap();
        db.execute_batch(include_str!("../../../runtime/db/migrations/060-session-context.sql")).unwrap();
        let env = Said::default();
        let measure = |used: f64| Measure { session_key: "topic:t".into(), used_tokens: used, window_tokens: 200.0, ..Default::default() };
        assert_eq!(record_session_context(&db, &env, &measure(10.0)).map(|row| row.used_tokens), Some(10.0));
        assert_eq!(record_session_context(&db, &env, &measure(20.0)).map(|row| row.used_tokens), Some(20.0));
        assert_eq!(get_session_context(&db, "topic:t").unwrap().map(|row| row.used_tokens), Some(20.0));

        db.execute("DELETE FROM topics", []).unwrap();
        assert_eq!(record_session_context(&db, &env, &measure(30.0)), None);
        assert_eq!(get_session_context(&db, "topic:t").unwrap(), None);
        assert!(env.0.borrow().is_empty(), "{:?}", env.0.borrow());
    }
}
