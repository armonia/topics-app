//! Why a job an agent asked on is off, in words that agent can act on
//! (PERMPOL-14). Kept in `unsigned_start`: a record that names no policy lets
//! nothing start.

use serde_json::{json, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::Connection;

use super::caller::reaches_only_owner;
use super::{Caller, JobsService, Outcome, AGENT_JOBS_ON_LIMIT, UNJUDGED_START};

const AWAY: &str = "its outcome goes to somebody who is not the owner. To let it start on its own, deliver to the owner ({\"to\":\"owner\"}) or to nobody.";

/// What `unsigned_start` keeps of a job nobody let start.
pub(super) fn record(why: Option<&str>) -> String {
    why.map_or_else(|| UNJUDGED_START.to_string(), |why| stringify(&json!({ "waits": why })))
}

pub(super) fn reason(record: Option<&str>) -> Option<String> {
    let record: Value = serde_json::from_str(record?).ok()?;
    record["waits"].as_str().map(str::to_string)
}

impl JobsService {
    /// The answer to whoever asked: what the job is now and, when it was held, why.
    pub(super) fn held_view(&self, db: &Connection, id: &str, why: Option<String>) -> Outcome<Value> {
        let mut view = self.view_of(db, id)?;
        if let Some(why) = why {
            view["waitsBecause"] = json!(why);
        }
        Ok(view)
    }

    /// Why a job asked on without the signature stays off. Where the person switches
    /// on every job of an agent there is nothing it could change.
    pub(super) fn why_it_waits(&self, caller: &Caller, action: &Value, project_id: Option<&str>, deliver: &Value, over_limit: bool) -> Option<String> {
        if caller.signed || self.hooks.agent_job_mode() == "ask" {
            None
        } else if over_limit {
            Some(format!("{AGENT_JOBS_ON_LIMIT} jobs started by agents are on, and that is the limit. Switch off one that is no longer needed, then switch this one on again."))
        } else if !reaches_only_owner(deliver) {
            Some(AWAY.to_string())
        } else {
            caller.holds(action, project_id).map(str::to_string)
        }
    }
}
