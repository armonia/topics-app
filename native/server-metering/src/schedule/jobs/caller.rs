//! What a request without the person's signature may start, switch on or
//! rewrite (`jobs-service.ts`, PERMPOL-08).

use serde_json::{Map, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::Connection;

use super::{deliver_of, live, project_of, schedule_text, JobsService, Outcome, AGENT_CREATOR_PREFIX, PERSON_AUTHOR};
use crate::schedule::store::{one, parse_job, Fail};

/// What a request without the person's signature would start.
#[derive(Debug, Clone, PartialEq)]
pub struct StartSubject {
    pub action: Value,
    pub project_id: Option<String>,
    /// The directory of that project.
    pub project_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    /// The reviewer flagged it or gave no answer: it starts, and the person is told.
    Flag,
    /// A rule leaves the switch-on to the person.
    Ask,
    Deny,
}

/// The judgement of a start (PERMPOL-08), made before the request is served.
#[derive(Debug, Clone)]
pub struct StartVerdict {
    pub verdict: Verdict,
    pub reason: String,
    pub subject: StartSubject,
    /// What `unsigned_start` keeps: the policy and the digest of the action.
    pub record: String,
}

/// Who is asking, as the route knows it: never read from the body.
#[derive(Debug, Clone)]
pub struct Caller {
    /// The request carried the person's signature, or the person's own click.
    pub signed: bool,
    pub author: Option<String>,
    /// Absent, or about another action: nothing starts without the person.
    pub start: Option<StartVerdict>,
    /// The change takes back an approval the person gave.
    pub revoke: bool,
}

impl Default for Caller {
    fn default() -> Self {
        Self { signed: true, author: None, start: None, revoke: false }
    }
}

impl Caller {
    pub(super) fn author_of(&self) -> String {
        self.author.clone().unwrap_or_else(|| if self.signed { PERSON_AUTHOR.into() } else { format!("{AGENT_CREATOR_PREFIX}unknown") })
    }

    /// The judgement that lets exactly this start.
    pub(super) fn allows(&self, action: &Value, project_id: Option<&str>) -> Option<&StartVerdict> {
        self.start.as_ref().filter(|v| !self.signed && matches!(v.verdict, Verdict::Allow | Verdict::Flag) && v.subject.action == *action && v.subject.project_id.as_deref() == project_id)
    }
}

impl StartVerdict {
    /// What `unsigned_start` keeps of a start by `author`: a flagged one names who asked.
    pub(super) fn record_by(&self, author: &str) -> String {
        match serde_json::from_str::<Value>(&self.record) {
            Ok(mut record) if self.verdict == Verdict::Flag => {
                record["by"] = Value::String(author.into());
                stringify(&record)
            }
            _ => self.record.clone(),
        }
    }
}

/// What the reviewer flagged in a start that went ahead, and who asked for it.
pub(super) fn flag_of(record: Option<&str>) -> Option<(String, String)> {
    let record: Value = serde_json::from_str(record?).ok()?;
    Some((record["by"].as_str()?.to_string(), record["flagged"].as_str()?.to_string()))
}

/// True when a run's outcome goes nowhere or to the owner's own destination.
pub(super) fn reaches_only_owner(deliver: &Value) -> bool {
    deliver.is_null() || deliver["to"] == "owner"
}

fn stored_deliver(text: Option<&str>) -> Value {
    // What cannot be read is somewhere else.
    text.filter(|t| !t.is_empty()).map_or(Value::Null, |t| serde_json::from_str(t).unwrap_or(Value::Bool(false)))
}

/// Jobs on now that started without the person, not counting `but`.
pub(super) fn started_by_agents(db: &Connection, but: &str) -> Result<i64, Fail> {
    let sql = "SELECT COUNT(*) FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND unsigned_start IS NOT NULL AND id != ?";
    Ok(one(db, sql, [but], |r| r.get::<_, i64>(0))?.unwrap_or(0))
}

/// `unsigned_start` and `switched_off_by`.
pub(super) fn provenance_of(db: &Connection, id: &str) -> Result<(Option<String>, Option<String>), Fail> {
    let sql = "SELECT unsigned_start, switched_off_by FROM scheduled_jobs WHERE id = ?";
    Ok(one(db, sql, [id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))?.unwrap_or_default())
}

impl JobsService {
    fn placed(&self, db: &Connection, action: Value, project_id: Option<String>) -> StartSubject {
        let project_path = project_id.as_deref().and_then(|p| self.hooks.project_path(db, p));
        StartSubject { action, project_id, project_path }
    }

    /// Would the job, after this change, send its outcome somewhere else than to the owner?
    pub fn sends_elsewhere(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<bool> {
        let row = live(db, id)?;
        Ok(!reaches_only_owner(&input.get("deliver").cloned().unwrap_or_else(|| stored_deliver(row.deliver_json.as_deref()))))
    }

    /// Does this change turn the job on: `enabled: true`, or taking a job that is
    /// on out of shadow mode, where it only recorded?
    pub fn switches_on(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<bool> {
        let current = parse_job(&live(db, id)?)?;
        let asked = input.get("enabled").filter(|v| !v.is_null());
        Ok(asked == Some(&Value::Bool(true))
            || (current.shadow && input.get("shadow") == Some(&Value::Bool(false)) && asked.map_or(current.enabled, |v| *v == Value::Bool(true))))
    }

    /// The person switched it off and it is still off: only they switch it back on.
    pub fn switched_off_by_person(&self, db: &Connection, id: &str) -> Outcome<bool> {
        let row = live(db, id)?;
        Ok(row.enabled == 0 && provenance_of(db, id)?.1.as_deref() == Some(PERSON_AUTHOR))
    }

    /// What a request without the signature would start, or `None` when it
    /// starts nothing new: a create without an id, a change with one.
    pub fn start_subject(&self, db: &Connection, input: &Map<String, Value>, id: Option<&str>) -> Outcome<Option<StartSubject>> {
        let row = id.map(|id| live(db, id)).transpose()?;
        let current = row.as_ref().map(parse_job).transpose()?;
        let enabled = match input.get("enabled").filter(|v| !v.is_null()) {
            Some(value) => *value == Value::Bool(true),
            None => current.as_ref().is_none_or(|c| c.enabled),
        };
        if !enabled || current.as_ref().is_some_and(|c| c.action["kind"] == "card") {
            return Ok(None);
        }
        let action = match (&current, input.get("action")) {
            (Some(c), None) => c.action.clone(),
            (_, value) => self.parse_action(value)?,
        };
        let project_id = match (&current, input.get("projectId")) {
            (Some(c), None) => c.project_id.clone(),
            (_, value) => project_of(value)?,
        };
        if let Some(c) = &current {
            let before = stringify(&c.schedule_value);
            let schedule = match input.get("schedule") {
                Some(value) => schedule_text(&self.parse_schedule(Some(value), false)?),
                None => before.clone(),
            };
            // Running at another time, or for real after a trial, is a start too.
            let leaves_shadow = c.shadow && input.get("shadow") == Some(&Value::Bool(false));
            if c.enabled && !leaves_shadow && action == c.action && project_id == c.project_id && schedule == before {
                return Ok(None);
            }
        }
        Ok(Some(self.placed(db, action, project_id)))
    }

    /// True when the change rewrites what an approved job runs, when, or where its result goes.
    pub fn changes_approved(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<bool> {
        let row = live(db, id)?;
        if row.awaiting_owner != 0 {
            return Ok(false);
        }
        let current = parse_job(&row)?;
        if let Some(value) = input.get("schedule") {
            if schedule_text(&self.parse_schedule(Some(value), false)?) != stringify(&current.schedule_value) {
                return Ok(true);
            }
        }
        if let Some(value) = input.get("action") {
            if self.parse_action(Some(value))? != current.action {
                return Ok(true);
            }
        }
        if input.contains_key("projectId") && project_of(input.get("projectId"))? != current.project_id {
            return Ok(true);
        }
        Ok(input.contains_key("deliver") && deliver_of(input.get("deliver"))? != row.deliver_json)
    }
}
