//! The `card` action and the recurring report rule (`card-action.ts`,
//! `recurring-report.ts`, `agent-job-topic.ts`).

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::engine::{Executor, StartResult};
use crate::schedule::ports::{Board, NewCard};
use crate::schedule::store::{exists, one, Fail, Job, RunRow};
use crate::schedule::time::{iso, js_trim};

/// The closed set of `shared/task-labels.ts`; the first three are the closers.
pub const TASK_LABELS: [&str; 7] = ["visibile", "decisione", "invisibile", "bugfix", "feature", "chore", "misura"];
const CLOSERS: usize = 3;

/// `normalizeLabels`: known labels once, in the order given; the last closer wins.
pub fn normalize_labels(input: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in input.as_array().into_iter().flatten().filter_map(Value::as_str) {
        let Some(at) = TASK_LABELS.iter().position(|l| *l == item) else { continue };
        if at < CLOSERS {
            out.retain(|l| !TASK_LABELS[..CLOSERS].contains(&l.as_str()));
        } else if out.iter().any(|l| l == item) {
            continue;
        }
        out.push(item.to_string());
    }
    out
}

pub struct CardAction {
    pub board: Arc<dyn Board>,
}

impl Executor for CardAction {
    fn atomic(&self) -> bool {
        true
    }

    // The previous card is still on the board (R6).
    fn is_busy(&self, db: &Connection, job: &Job) -> Result<bool, Fail> {
        exists(db, "SELECT 1 FROM scheduled_job_runs r JOIN tasks t ON t.id = r.task_id WHERE r.job_id = ? AND t.status != 'done' AND t.archived = 0 LIMIT 1", [&job.id])
    }

    fn start(&self, db: &Connection, job: &Job, _run: &RunRow, now: i64) -> Result<StartResult, Fail> {
        let action = &job.action;
        let project = job.project_id.as_ref().filter(|p| !p.is_empty());
        let (true, Some(project)) = (action["kind"] == "card", project) else { return Err("Card action without a board.".into()) };
        let text_of = |key: &str| action[key].as_str().map(str::to_string);
        let card = NewCard {
            project_id: project.clone(),
            text: text_of("text").unwrap_or_default(),
            status: text_of("status").unwrap_or_default(),
            description: text_of("prompt").filter(|p| !js_trim(p).is_empty()),
            model: text_of("model"),
            agent_id: text_of("agentId"),
            created_by: "cron:scheduled-card",
            labels: normalize_labels(&action["labels"]),
            label_created_at: iso(now)?,
        };
        let task_id = self.board.create_scheduled_card(db, &card)?;
        Ok(StartResult { ok: true, task_id: Some(task_id), process_ref: None })
    }
}

/// The card was made by an occurrence of a `card` job that carries a prompt.
fn born_from_agent_recurrence(db: &Connection, task_id: &str) -> Result<bool, Fail> {
    if !exists(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_job_runs'", [])? {
        return Ok(false);
    }
    let action: Option<String> = one(db, "SELECT j.action_json FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id WHERE r.task_id = ? LIMIT 1", [task_id], |r| r.get(0))?;
    let Some(action) = action.and_then(|a| serde_json::from_str::<Value>(&a).ok()) else { return Ok(false) };
    Ok(action["kind"] == "card" && action["prompt"].as_str().is_some_and(|p| !js_trim(p).is_empty()))
}

/// SCHED-11: a recurring agent card that only reports closes itself.
pub fn report_closes_itself(db: &Connection, task_id: &str, has_real_question: bool, summary: Option<&str>) -> Result<bool, Fail> {
    let code: Option<(Option<String>, Option<String>)> =
        one(db, "SELECT delivery_commit, delivery_branch FROM tasks WHERE id = ?", [task_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let has_code = code.is_some_and(|(commit, branch)| [commit, branch].iter().any(|v| v.as_deref().is_some_and(|v| !v.is_empty())));
    Ok(born_from_agent_recurrence(db, task_id)? && !has_real_question && !has_code && summary.is_some_and(|s| !js_trim(s).is_empty()))
}

pub struct JobTopicInput<'a> {
    pub name: &'a str,
    pub project_id: Option<&'a str>,
    pub agent_id: Option<&'a str>,
}

/// `buildAgentJobTopic`. `agents`: `(id, workspace)`; `slug` is `slugify(name)`
/// and `project_path` the path of the job's project, both of other cards.
pub fn build_agent_job_topic(input: &JobTopicInput, agents: &[(String, String)], project_path: Option<&str>, slug: &str, id: &str, at: &str) -> Result<Value, Fail> {
    let workspace = match input.agent_id.filter(|a| !a.is_empty()) {
        Some(agent) => {
            let found = agents.iter().find(|(i, _)| i == agent).map(|(_, w)| w.as_str()).filter(|w| !w.is_empty());
            Some(found.ok_or_else(|| format!("Agent \"{agent}\" is not in the registry."))?)
        }
        None => None,
    };
    let path = workspace.or_else(|| input.project_id.filter(|p| !p.is_empty()).and(project_path));
    let session: String = id.chars().take(8).collect();
    let mut topic = json!({
        "id": id, "name": input.name, "slug": slug, "parentId": null, "links": [], "sessionKey": format!("topic:{session}"),
        "color": "#5865f2", "icon": "MessageSquare", "createdAt": at, "updatedAt": at, "archived": false, "systemPrompt": "",
        "contextFiles": [], "pinnedMessages": [], "sortOrder": 0, "provider": null,
    });
    if let Some(path) = path.filter(|p| !p.is_empty()) {
        topic["projectPath"] = json!(path);
    }
    Ok(topic)
}
