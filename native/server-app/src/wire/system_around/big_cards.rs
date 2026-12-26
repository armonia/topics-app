//! Big cards over the Plan (`server/services/plan-big-card.ts`): milestones with
//! the same title in one project, one branch per area, plus one for the cards
//! with no area. Create and edit write areas, milestones and links only.

use std::collections::HashMap;

use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use topics_server_system_around::product::plan_store::{self, PlanError};
use topics_server_tasks::side::cards::task_id_prefix::{resolve_task_id_ref, TaskIdRef};

/// Two milestones are the same big card when their titles read the same.
pub(super) fn title_key(title: &str) -> String {
    title.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ").to_lowercase()
}

pub(super) struct Group {
    pub project_id: String,
    pub key: String,
    pub title: String,
    pub branches: Vec<Branch>,
}

pub(super) struct Branch {
    pub area_id: Option<String>,
    pub area: Option<String>,
    pub milestone_ids: Vec<String>,
    /// Cards placed here by hand; their sub-cards with no place follow them.
    pub task_ids: Vec<String>,
}

fn rows<const N: usize>(db: &Connection, sql: &str, args: &[&str]) -> Result<Vec<[String; N]>, PlanError> {
    let mut query = db.prepare(sql)?;
    let found = query
        .query_map(params_from_iter(args), |r| {
            let mut row: [String; N] = std::array::from_fn(|_| String::new());
            for (i, cell) in row.iter_mut().enumerate() {
                *cell = r.get::<_, Option<String>>(i)?.unwrap_or_default();
            }
            Ok(row)
        })?
        .collect::<Result<_, _>>()?;
    Ok(found)
}

/// Every big card (of one project, or of all), branches in the Plan's area order.
pub(super) fn groups(db: &Connection, project_id: Option<&str>) -> Result<Vec<Group>, PlanError> {
    let args: Vec<&str> = project_id.into_iter().collect();
    let only = |column: &str, word: &str| if project_id.is_some() { format!("{word} {column} = ?") } else { String::new() };
    let milestones: Vec<[String; 5]> = rows(
        db,
        &format!(
            "SELECT m.id, m.title, a.id, a.name, a.project_id FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id
             WHERE m.status != 'dropped' {} ORDER BY a.position, a.created_at, m.position, m.created_at",
            only("a.project_id", "AND")
        ),
        &args,
    )?;
    let links: Vec<[String; 2]> = rows(db, "SELECT task_id, milestone_id FROM plan_task_links", &[])?;
    let loose: Vec<[String; 3]> = rows(
        db,
        &format!("SELECT task_id, project_id, title FROM plan_loose_cards {} ORDER BY created_at", only("project_id", "WHERE")),
        &args,
    )?;

    let mut out: Vec<Group> = Vec::new();
    let group_of = |out: &mut Vec<Group>, project: &str, title: &str| {
        let key = title_key(title);
        out.iter().position(|g| g.project_id == project && g.key == key).unwrap_or_else(|| {
            out.push(Group { project_id: project.into(), key, title: title.trim().into(), branches: Vec::new() });
            out.len() - 1
        })
    };
    let branch_of = |g: &mut Group, area_id: Option<&str>, area: Option<&str>| {
        g.branches.iter().position(|b| b.area_id.as_deref() == area_id).unwrap_or_else(|| {
            let (area_id, area) = (area_id.map(String::from), area.map(String::from));
            g.branches.push(Branch { area_id, area, milestone_ids: Vec::new(), task_ids: Vec::new() });
            g.branches.len() - 1
        })
    };
    let mut of_milestone: HashMap<String, (usize, usize)> = HashMap::new();
    for [id, title, area_id, area, project] in milestones {
        let g = group_of(&mut out, &project, &title);
        let b = branch_of(&mut out[g], Some(&area_id), Some(&area));
        out[g].branches[b].milestone_ids.push(id.clone());
        of_milestone.insert(id, (g, b));
    }
    for [task, milestone] in links {
        if let Some(&(g, b)) = of_milestone.get(&milestone) {
            out[g].branches[b].task_ids.push(task);
        }
    }
    for [task, project, title] in loose {
        let g = group_of(&mut out, &project, &title);
        let b = branch_of(&mut out[g], None, None);
        out[g].branches[b].task_ids.push(task);
    }
    Ok(out)
}

fn find(db: &Connection, project_id: &str, key: &str) -> Result<Option<Group>, PlanError> {
    Ok(groups(db, Some(project_id))?.into_iter().find(|g| g.key == key))
}

/// The big cards of a project with their cards: what an agent reads before it edits.
pub(super) fn list(db: &Connection, project_id: &str, title: Option<&str>) -> Result<Vec<Value>, PlanError> {
    let mut card = db.prepare("SELECT id, text, status FROM tasks WHERE id = ? AND project_id = ? AND archived = 0")?;
    let wanted = title.filter(|t| !t.is_empty()).map(title_key);
    let mut out = Vec::new();
    for group in groups(db, Some(project_id))?.into_iter().filter(|g| wanted.as_ref().is_none_or(|k| *k == g.key)) {
        let mut branches = Vec::new();
        for branch in group.branches {
            let mut cards = Vec::new();
            for id in &branch.task_ids {
                let found = card
                    .query_row([id.as_str(), project_id], |r| {
                        Ok(json!({ "id": r.get::<_, String>(0)?, "text": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)? }))
                    })
                    .optional()?;
                cards.extend(found);
            }
            branches.push(json!({ "areaId": branch.area_id, "area": branch.area, "cards": cards }));
        }
        out.push(json!({ "title": group.title, "branches": branches }));
    }
    Ok(out)
}

struct BranchInput {
    area: Option<String>,
    cards: Option<Vec<String>>,
    remove: bool,
}

fn invalid<T>(message: &str) -> Result<T, PlanError> {
    Err(PlanError::Invalid(message.into()))
}

fn parse_branches(raw: &Value) -> Result<Vec<BranchInput>, PlanError> {
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let Some(list) = raw.as_array() else { return invalid("branches must be an array") };
    list.iter()
        .map(|b| {
            if !b.is_object() && !b.is_array() {
                return invalid("each branch must be an object");
            }
            let area = match b.get("area") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
                Some(_) => return invalid("area must be a string or null"),
            };
            let cards = match b.get("cards") {
                None => None,
                Some(v) => match v.as_array().and_then(|a| a.iter().map(|c| c.as_str().map(String::from)).collect()) {
                    Some(ids) => Some(ids),
                    None => return invalid("cards must be an array of card ids"),
                },
            };
            Ok(BranchInput { area, cards, remove: b["remove"] == true })
        })
        .collect()
}

fn card_id(db: &Connection, project_id: &str, reference: &str) -> Result<String, PlanError> {
    let id = match resolve_task_id_ref(db, reference, Some(project_id)).map_err(|e| PlanError::Internal(format!("{e:?}")))? {
        TaskIdRef::Id(id) => id,
        TaskIdRef::Conflict(conflict) => return Err(PlanError::Conflict(conflict.error)),
    };
    let on_board = db.query_row("SELECT 1 FROM tasks WHERE id = ? AND project_id = ?", [id.as_str(), project_id], |_| Ok(())).optional()?;
    match on_board {
        Some(()) => Ok(id),
        None => Err(PlanError::NotFound(format!("card {reference} is not on this board"))),
    }
}

/// Creates or edits one big card, all or nothing. A branch that is named gets
/// exactly the cards given (no `cards`: leave them), one not named is left
/// alone, `remove` drops the branch and unlinks its cards.
pub(super) fn save(db: &Connection, project_id: &str, input: &Value) -> Result<Value, PlanError> {
    let text = |key: &str| input[key].as_str().map_or("", str::trim).to_string();
    let (title, new_title) = (text("title"), text("newTitle"));
    if title.is_empty() {
        return invalid("title is required");
    }
    let branches = parse_branches(&input["branches"])?;
    let key = title_key(&title);
    let tx = db.unchecked_transaction()?;
    let opens = branches.iter().any(|b| !b.remove && (b.area.is_some() || b.cards.as_ref().is_some_and(|c| !c.is_empty())));
    if find(&tx, project_id, &key)?.is_none() && !opens {
        return invalid("a new big card needs at least one branch with an area, or one card");
    }
    for branch in &branches {
        apply(&tx, project_id, &title, branch)?;
    }
    if !new_title.is_empty() {
        rename(&tx, project_id, &key, &new_title)?;
    }
    tx.commit()?;
    let shown = if new_title.is_empty() { &title } else { &new_title };
    Ok(list(db, project_id, Some(shown))?.into_iter().next().unwrap_or(Value::Null))
}

fn apply(db: &Connection, project_id: &str, title: &str, input: &BranchInput) -> Result<(), PlanError> {
    let key = title_key(title);
    // `None`: an area that does not exist yet; `Some(None)`: the branch with no area.
    let mut area_id: Option<Option<String>> = match &input.area {
        None => Some(None),
        Some(name) => {
            let areas: Vec<[String; 2]> = rows(db, "SELECT id, name FROM plan_areas WHERE project_id = ?", &[project_id])?;
            areas.into_iter().find(|[_, n]| title_key(n) == title_key(name)).map(|[id, _]| Some(id))
        }
    };
    let group = find(db, project_id, &key)?;
    let current = area_id.as_ref().and_then(|id| group.as_ref()?.branches.iter().find(|b| b.area_id == *id));
    if input.remove {
        for id in current.iter().flat_map(|b| &b.milestone_ids) {
            db.execute("DELETE FROM plan_milestones WHERE id = ?", [id])?;
        }
        if area_id == Some(None) {
            for id in current.iter().flat_map(|b| &b.task_ids) {
                db.execute("DELETE FROM plan_loose_cards WHERE task_id = ?", [id])?;
            }
        }
        return Ok(());
    }
    let mut milestone_id = current.and_then(|b| b.milestone_ids.first().cloned());
    let held: Vec<String> = current.map(|b| b.task_ids.clone()).unwrap_or_default();
    let known_title = |group: Option<Group>| group.map_or_else(|| title.to_string(), |g| g.title);
    if area_id.is_none() {
        let area = plan_store::create_area(db, &json!({ "projectId": project_id, "name": input.area }))?;
        area_id = Some(area["id"].as_str().map(String::from));
    }
    let area_id = area_id.flatten();
    if let (Some(area), None) = (&area_id, &milestone_id) {
        let named = known_title(find(db, project_id, &key)?);
        let made = plan_store::create_milestone(db, &json!({ "areaId": area, "title": named }))?;
        milestone_id = made["id"].as_str().map(String::from);
    }
    let Some(cards) = &input.cards else { return Ok(()) };
    let wanted = cards.iter().map(|r| card_id(db, project_id, r)).collect::<Result<Vec<_>, _>>()?;
    for id in held.iter().filter(|id| !wanted.contains(id)) {
        db.execute("DELETE FROM plan_task_links WHERE task_id = ?", [id])?;
        db.execute("DELETE FROM plan_loose_cards WHERE task_id = ?", [id])?;
    }
    for id in wanted.iter().filter(|id| !held.contains(id)) {
        if let Some(milestone) = &milestone_id {
            plan_store::link_task(db, id, Some(&json!(milestone)))?;
            continue;
        }
        db.execute("DELETE FROM plan_task_links WHERE task_id = ?", [id])?;
        let named = known_title(find(db, project_id, &key)?);
        db.execute(
            "INSERT OR REPLACE INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES (?,?,?,?)",
            params![id, project_id, named, iso_time(now_ms())],
        )?;
    }
    Ok(())
}

/// A new name on every milestone of the big card; its first estimate follows it.
fn rename(db: &Connection, project_id: &str, old_key: &str, new_title: &str) -> Result<(), PlanError> {
    let all = groups(db, Some(project_id))?;
    let Some(group) = all.iter().find(|g| g.key == old_key) else { return Err(PlanError::NotFound("big card not found".into())) };
    let key = title_key(new_title);
    if key != group.key && all.iter().any(|g| g.key == key) {
        return Err(PlanError::Conflict("another big card of this project has that title".into()));
    }
    let at = iso_time(now_ms());
    for branch in &group.branches {
        for id in &branch.milestone_ids {
            db.execute("UPDATE plan_milestones SET title = ?, updated_at = ? WHERE id = ?", params![new_title, at, id])?;
        }
        if branch.area_id.is_none() {
            for id in &branch.task_ids {
                db.execute("UPDATE plan_loose_cards SET title = ?, created_at = ? WHERE task_id = ?", params![new_title, at, id])?;
            }
        }
    }
    if key != group.key {
        db.execute("DELETE FROM plan_forecasts WHERE project_id = ? AND title_key = ?", [project_id, key.as_str()])?;
        db.execute("UPDATE plan_forecasts SET title_key = ? WHERE project_id = ? AND title_key = ?", [key.as_str(), project_id, group.key.as_str()])?;
    }
    Ok(())
}

/// A plan refusal as the routes answer it.
pub(super) fn refusal(error: PlanError) -> (u16, Value) {
    let (status, code, message) = match error {
        PlanError::NotFound(m) => (404, "not_found", m),
        PlanError::Conflict(m) => (409, "conflict", m),
        PlanError::Invalid(m) => (400, "invalid_input", m),
        PlanError::Internal(m) => return (500, json!({ "error": m })),
    };
    (status, json!({ "error": message, "code": code }))
}

/// `GET` reads and `PUT` writes the big cards of one board.
pub(crate) fn answer(db: &Connection, project_id: &str, method: &str, title: Option<&str>, body: &Value) -> (u16, Value) {
    let done = match method {
        "GET" => list(db, project_id, title).map(|cards| json!({ "bigCards": cards })),
        _ => save(db, project_id, body).map(|card| json!({ "bigCard": card })),
    };
    done.map_or_else(refusal, |body| (200, body))
}
