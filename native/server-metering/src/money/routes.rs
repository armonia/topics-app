//! The routes of the money area, with no transport: `routes/weekly-budgets.ts`
//! and `GET /api/usage/projects/quota` of `routes/usage.ts`.
//!
//! Neither asks who is calling: Bun has no owner check on them.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, Connection};

use super::budget::budget_folder_for_session;
use super::hub_budget::{allow_once, effective_budget_pct, leave_stopped, raise_until, suggested_raise_pct, HubBudget, HubProject};
use super::js::{self, column_text, num, opt_num};
use super::ports::Workspace;
use super::project_quota::Reading;

/// Every Topics project with the hub project it spends.
pub fn weekly_budget_rows(db: &Connection, hub: &HubBudget, now: f64) -> Vec<Value> {
    if hub.projects(now).is_none() {
        return Vec::new();
    }
    let projects = || -> rusqlite::Result<Vec<(Option<String>, Option<String>)>> {
        let mut statement = db.prepare("SELECT id, path FROM projects WHERE archived = 0")?;
        let rows = statement.query_map([], |r| Ok((column_text(r, 0)?, column_text(r, 1)?)))?;
        rows.collect()
    };
    let mut out = Vec::new();
    for (id, path) in projects().unwrap_or_default() {
        let Some(found) = hub.project_of_folder(path.as_deref(), now) else { continue };
        let (pct, raised_until) = effective_budget_pct(Some(db), &found, now);
        let source = if raised_until.is_some_and(|u| u != 0.0) { "raised".to_string() } else { found.budget_source.clone() };
        out.push(Value::Object(js::object([
            ("projectId", id.into()),
            ("path", path.into()),
            ("hubProject", found.name.clone().into()),
            ("usedPct", num(found.claude_pct)),
            ("capPct", num(pct)),
            ("baseCapPct", num(found.budget_pct)),
            ("capSource", source.into()),
            ("raisedUntil", opt_num(raised_until)),
            ("over", (found.claude_pct >= pct).into()),
            ("suggestedRaisePct", num(suggested_raise_pct(&HubProject { budget_pct: pct, ..found }))),
        ])));
    }
    out
}

/// The body of `GET /api/usage/weekly-budgets`, after the hub was refreshed.
pub fn weekly_budgets(db: &Connection, hub: &HubBudget, workspace: &dyn Workspace, session: Option<&str>, now: f64) -> Value {
    let mut body = Map::new();
    body.insert("projects".into(), weekly_budget_rows(db, hub, now).into());
    if let Some(session) = js::filled(session) {
        body.insert("sessionPath".into(), budget_folder_for_session(db, workspace, Some(session), None).into());
    }
    Value::Object(body)
}

/// One of the three answers to the brake.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Answer {
    Continue,
    /// `renew`: the raise about to expire is kept for the week after it.
    Raise { pct: f64, renew: bool },
    Leave,
}

impl Answer {
    /// `continue`, `raise` or `leave`; `raise` reads `pct` from the body as
    /// JavaScript does. `Err` is the status and text Bun answers.
    pub fn parse(verb: &str, body: &[u8]) -> Option<Result<Self, (u16, &'static str)>> {
        match verb {
            "continue" => Some(Ok(Self::Continue)),
            "leave" => Some(Ok(Self::Leave)),
            "raise" => {
                let parsed = js::parse_json(&String::from_utf8_lossy(body)).unwrap_or_else(|| json!({}));
                // `null.pct` throws in Bun.
                if parsed.is_null() {
                    return Some(Err((500, "Internal Server Error")));
                }
                let pct = parsed.get("pct").map_or(f64::NAN, js::to_number);
                Some(match pct.is_finite() && pct > 0.0 && pct <= 100.0 {
                    true => Ok(Self::Raise { pct, renew: parsed["renew"] == Value::Bool(true) }),
                    false => Err((400, "pct between 1 and 100")),
                })
            }
            _ => None,
        }
    }

    /// Writes the answer. `week_end` is read by the caller: it asks the hub.
    pub fn apply(self, db: &Connection, project: &str, week_end: f64, now: f64) -> rusqlite::Result<Value> {
        match self {
            Self::Continue => allow_once(db, project, now)?,
            Self::Leave => leave_stopped(db, project)?,
            Self::Raise { pct, .. } => {
                raise_until(db, project, pct, week_end)?;
                return Ok(Value::Object(js::object([("ok", true.into()), ("until", num(week_end))])));
            }
        }
        Ok(json!({ "ok": true }))
    }
}

/// `{ cachedAt, ...data }` of `GET /api/usage/projects/quota`.
pub fn project_quota_body(reading: Reading) -> Value {
    let mut body = Map::new();
    body.insert("cachedAt".into(), js::iso(reading.at).into());
    if let Value::Object(mut data) = reading.data {
        // Internal readings: the message rates and the per-chat points of the consumption tree.
        data.shift_remove("rates");
        data.shift_remove("chatPoints24h");
        body.extend(data);
    }
    Value::Object(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_raise_reads_pct_as_javascript_does() {
        let raise = |body: &str| Answer::parse("raise", body.as_bytes());
        assert_eq!(raise(r#"{"pct":"50"}"#), Some(Ok(Answer::Raise { pct: 50.0, renew: false })));
        assert_eq!(raise(r#"{"pct":true}"#), Some(Ok(Answer::Raise { pct: 1.0, renew: false })));
        assert_eq!(raise(r#"{"pct":20,"renew":true}"#), Some(Ok(Answer::Raise { pct: 20.0, renew: true })));
        assert_eq!(raise(r#"{"pct":101}"#), Some(Err((400, "pct between 1 and 100"))));
        assert_eq!(raise("not json"), Some(Err((400, "pct between 1 and 100"))));
        assert_eq!(raise("null"), Some(Err((500, "Internal Server Error"))));
        assert_eq!(Answer::parse("other", b""), None);
    }
}
