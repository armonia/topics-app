//! What the database says, whatever a model thinks: the versions of a board,
//! where a card sits, and why a card must not be moved.

use serde_json::{json, Value};

use crate::api::{Result, TaskService};
use crate::service::core::*;
use crate::service::deps;

/// Two milestones are the same version when their titles read the same
/// (`titleKey` of `plan-big-card.ts`).
pub(super) fn title_key(title: &str) -> String {
    title.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

#[derive(Debug, Clone)]
pub(super) struct Milestone {
    pub id: String,
    pub open: bool,
    pub target_date: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct Version {
    pub key: String,
    pub title: String,
    pub milestones: Vec<Milestone>,
    /// Cards placed in it, with a branch or without one.
    pub cards: Vec<String>,
    /// The date of a version with no milestone to hold it.
    pub loose_date: Option<String>,
}

/// The versions of a board that are not finished.
pub(super) fn open_versions(svc: &TaskService, project: &str) -> Result<Vec<Version>> {
    let mut list: Vec<Version> = Vec::new();
    let find = |title: &str, list: &mut Vec<Version>| {
        let key = title_key(title);
        match list.iter().position(|v| v.key == key) {
            Some(at) => at,
            None => {
                list.push(Version { key, title: title.trim().to_string(), milestones: Vec::new(), cards: Vec::new(), loose_date: None });
                list.len() - 1
            }
        }
    };
    let milestones = rows(
        svc.db,
        "SELECT m.id, m.title, m.status, m.target_date FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id \
          WHERE a.project_id = ? AND m.status != 'dropped' ORDER BY a.position, a.created_at, m.position, m.created_at",
        &[&project],
    )?;
    for m in &milestones {
        let at = find(&text(m, "title").unwrap_or_default(), &mut list);
        list[at].milestones.push(Milestone {
            id: text(m, "id").unwrap_or_default(),
            open: text(m, "status").as_deref() == Some("open"),
            target_date: truthy_text(m, "target_date"),
        });
    }
    let linked = rows(
        svc.db,
        "SELECT l.task_id, m.title FROM plan_task_links l JOIN plan_milestones m ON m.id = l.milestone_id \
           JOIN plan_areas a ON a.id = m.area_id JOIN tasks t ON t.id = l.task_id \
          WHERE a.project_id = ?1 AND t.project_id = ?1 AND m.status != 'dropped' AND t.archived = 0 \
          UNION ALL SELECT c.task_id, c.title FROM plan_loose_cards c JOIN tasks t ON t.id = c.task_id \
          WHERE c.project_id = ?1 AND t.project_id = ?1 AND t.archived = 0",
        &[&project],
    )?;
    for row in &linked {
        let at = find(&text(row, "title").unwrap_or_default(), &mut list);
        list[at].cards.extend(text(row, "task_id"));
    }
    let closed: Vec<String> = rows(svc.db, "SELECT title_key FROM plan_closed_versions WHERE project_id = ?", &[&project])?
        .iter()
        .filter_map(|r| text(r, "title_key"))
        .collect();
    // Milestones say it themselves: reopening one by hand reopens the version. The
    // closed list is only for a version made of cards with no area.
    list.retain(|v| if v.milestones.is_empty() { !closed.contains(&v.key) } else { v.milestones.iter().any(|m| m.open) });
    for row in rows(svc.db, "SELECT title_key, target_date FROM plan_version_dates WHERE project_id = ?", &[&project])? {
        if let Some(version) = list.iter_mut().find(|v| v.milestones.is_empty() && Some(&v.key) == text(&row, "title_key").as_ref()) {
            version.loose_date = truthy_text(&row, "target_date");
        }
    }
    Ok(list)
}

/// The areas of a board: `(id, name)`.
pub(super) fn areas(svc: &TaskService, project: &str) -> Result<Vec<(String, String)>> {
    let found = rows(svc.db, "SELECT id, name FROM plan_areas WHERE project_id = ? ORDER BY position, created_at", &[&project])?;
    Ok(found.iter().filter_map(|r| Some((text(r, "id")?, text(r, "name")?))).collect())
}

/// Where a card sits in the Plan.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Place {
    pub milestone: Option<String>,
    pub area: Option<String>,
    /// The version's title, `None` when the card has none.
    pub version: Option<String>,
}

impl Place {
    pub fn to_json(&self) -> Value {
        json!({ "milestone": self.milestone, "area": self.area, "version": self.version })
    }
    pub fn from_json(v: &Value) -> Self {
        let take = |key: &str| v[key].as_str().map(str::to_string);
        Place { milestone: take("milestone"), area: take("area"), version: take("version") }
    }
}

pub(super) fn place_of(svc: &TaskService, task_id: &str) -> Result<Place> {
    let linked = one(
        svc.db,
        "SELECT l.milestone_id, m.area_id, m.title FROM plan_task_links l JOIN plan_milestones m ON m.id = l.milestone_id \
           JOIN plan_areas a ON a.id = m.area_id JOIN tasks t ON t.id = l.task_id \
          WHERE l.task_id = ? AND a.project_id = t.project_id AND m.status != 'dropped'",
        &[&task_id],
    )?;
    if let Some(row) = linked {
        return Ok(Place { milestone: text(&row, "milestone_id"), area: text(&row, "area_id"), version: text(&row, "title") });
    }
    let loose = one(
        svc.db,
        "SELECT c.title FROM plan_loose_cards c JOIN tasks t ON t.id = c.task_id WHERE c.task_id = ? AND c.project_id = t.project_id",
        &[&task_id],
    )?;
    Ok(Place { version: loose.and_then(|r| text(&r, "title")), ..Place::default() })
}

fn future(row: &Row, key: &str, now_ms: i64) -> bool {
    truthy_text(row, key).and_then(|at| ms_of(&at)).is_some_and(|at| at > now_ms)
}

/// The card was moved to the backlog by a person, or by an agent for one, and
/// nothing it waited for has finished since.
fn parked_by_hand(svc: &TaskService, task_id: &str) -> Result<bool> {
    let found = one(
        svc.db,
        "SELECT 1 AS yes FROM tasks t JOIN ( \
           SELECT m.author, m.created_at FROM task_comments m \
            WHERE m.task_id = ?1 AND m.kind = 'status' AND substr(m.content, instr(m.content, '→') + 1, 7) = 'backlog' \
            ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) last \
          WHERE t.id = ?1 AND (last.author = 'user' OR last.author LIKE 'agent:%') \
            AND NOT EXISTS (SELECT 1 FROM tasks d WHERE d.id = t.blocked_by_task_id AND d.status = 'done' AND d.completed_at > last.created_at)",
        &[&task_id],
    )?;
    Ok(found.is_some())
}

/// Why this card must not be moved: a written reason, or an agent on it.
pub(super) fn stopped(svc: &TaskService, task_id: &str) -> Result<Option<&'static str>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let now_ms = ms_of(&svc.ports.now()).unwrap_or(0);
    let status = text(&row, "status").unwrap_or_default();
    let chip = text(&row, "dispatch_state");
    let chip = chip.as_deref();
    if ["wake_at", "dispatch_deferred_until", "scheduled_at"].iter().any(|k| future(&row, k, now_ms))
        || truthy(&row, "scheduled_by")
        || (chip == Some("waiting") && truthy(&row, "wait_reason"))
    {
        return Ok(Some("time"));
    }
    let landing = truthy(&row, "land_intent") && text(&row, "landing_state").as_deref() != Some("landed");
    if landing
        || (status != "done" && (truthy(&row, "delivery_commit") || truthy(&row, "delivery_branch")))
        || deps::delivery_wait(&row, now_ms).is_some()
        || deps::Look::new(svc).pull_request_wait(&row).is_some()
    {
        return Ok(Some("proposal"));
    }
    if status == "review"
        || truthy(&row, "human_ask")
        || matches!(chip, Some("needs_input" | "failed" | "blocked"))
        || truthy(&row, "channel_topic_id")
        || deps::is_person(text(&row, "assigned_to").as_deref())
        || (status == "backlog" && parked_by_hand(svc, task_id)?)
    {
        return Ok(Some("person"));
    }
    if deps::chip_is_working(&row) || (status == "in_progress" && truthy(&row, "assigned_topic_id")) {
        return Ok(Some("working"));
    }
    Ok(None)
}

/// An open card the triage places: its steps follow it.
pub(super) fn open_cards(svc: &TaskService, project: &str) -> Result<Vec<Row>> {
    Ok(rows(
        svc.db,
        "SELECT id, text, description, status, created_at FROM tasks \
          WHERE project_id = ? AND archived = 0 AND status != 'done' AND parent_task_id IS NULL ORDER BY created_at, id",
        &[&project],
    )?)
}

/// When the cards of a list were closed, for the pace of the forecast.
pub(super) fn closures(svc: &TaskService, ids: &[String]) -> Result<Vec<i64>> {
    let found = rows(
        svc.db,
        "SELECT completed_at FROM tasks WHERE status = 'done' AND archived = 0 AND id IN (SELECT value FROM json_each(?1))",
        &[&id_param(ids)],
    )?;
    Ok(found.iter().filter_map(|r| text(r, "completed_at").and_then(|at| ms_of(&at))).collect())
}
