//! BIG CARDS over the Plan (`server/services/plan-big-card.ts`): milestones with
//! the same title in one project, one branch per area, plus one branch for the
//! cards with no area. Create and edit write areas, milestones and links.

use std::collections::HashMap;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::js;
use super::plan_comments::leaving_loose_versions;
use super::plan_store::{create_area, create_milestone, invalid, link_task, now, PlanError};
use super::ports::PlanRules;

/// Two milestones are the same big card when their titles read the same.
pub fn title_key(title: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in js::trim(title).chars() {
        if js::is_space(c) {
            gap = true;
            continue;
        }
        if std::mem::take(&mut gap) {
            out.push(' ');
        }
        out.push(c);
    }
    out.to_lowercase()
}

#[derive(Clone, Debug, PartialEq)]
pub struct BigCardGroup {
    pub project_id: String,
    pub key: String,
    pub title: String,
    pub branches: Vec<BigCardBranch>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct BigCardBranch {
    pub area_id: Option<String>,
    pub area: Option<String>,
    pub milestone_ids: Vec<String>,
    /// Cards placed here by hand; their sub-cards with no place of their own follow them.
    pub task_ids: Vec<String>,
}

#[derive(Default)]
struct Groups {
    list: Vec<BigCardGroup>,
    at: HashMap<(String, String), usize>,
}

impl Groups {
    /// The branch of a big card, both made when missing: `(group, branch)`.
    fn branch(&mut self, project_id: &str, title: &str, area: Option<(&str, &str)>) -> (usize, usize) {
        let key = title_key(title);
        let g = *self.at.entry((project_id.to_string(), key.clone())).or_insert_with(|| {
            self.list.push(BigCardGroup { project_id: project_id.into(), key, title: js::trim(title).into(), branches: Vec::new() });
            self.list.len() - 1
        });
        let branches = &mut self.list[g].branches;
        let area_id = area.map(|a| a.0);
        let b = branches.iter().position(|b| b.area_id.as_deref() == area_id).unwrap_or_else(|| {
            branches.push(BigCardBranch { area_id: area_id.map(Into::into), area: area.map(|a| a.1.into()), ..Default::default() });
            branches.len() - 1
        });
        (g, b)
    }
}

/// Every big card (of one project, or of all), branches in the Plan's area order.
pub fn big_card_groups(db: &Connection, project_id: Option<&str>) -> rusqlite::Result<Vec<BigCardGroup>> {
    let project = project_id.filter(|p| !p.is_empty());
    let mut groups = Groups::default();
    let mut branch_of: HashMap<String, (usize, usize)> = HashMap::new();
    let mut query = db.prepare(&format!(
        "SELECT m.id, m.title, a.id, a.name, a.project_id
           FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id
          WHERE m.status != 'dropped' {}
          ORDER BY a.position, a.created_at, m.position, m.created_at",
        if project.is_some() { "AND a.project_id = ?" } else { "" }
    ))?;
    let mut rows = query.query(rusqlite::params_from_iter(project))?;
    while let Some(r) = rows.next()? {
        let (id, title, area_id, area, of): (String, String, String, String, String) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?);
        let at = groups.branch(&of, &title, Some((&area_id, &area)));
        groups.list[at.0].branches[at.1].milestone_ids.push(id.clone());
        branch_of.insert(id, at);
    }
    let mut query = db.prepare("SELECT task_id, milestone_id FROM plan_task_links")?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        if let Some(at) = branch_of.get(&r.get::<_, String>(1)?) {
            groups.list[at.0].branches[at.1].task_ids.push(r.get(0)?);
        }
    }
    let filter = if project.is_some() { "WHERE project_id = ?" } else { "" };
    let mut query = db.prepare(&format!("SELECT task_id, project_id, title FROM plan_loose_cards {filter} ORDER BY created_at"))?;
    let mut rows = query.query(rusqlite::params_from_iter(project))?;
    while let Some(r) = rows.next()? {
        let (of, title): (String, String) = (r.get(1)?, r.get(2)?);
        let at = groups.branch(&of, &title, None);
        groups.list[at.0].branches[at.1].task_ids.push(r.get(0)?);
    }
    Ok(groups.list)
}

/// The big cards of a project with their cards: what an agent reads before it edits.
pub fn list_big_cards(db: &Connection, project_id: &str, title: Option<&str>) -> rusqlite::Result<Vec<Value>> {
    let key = title.filter(|t| !t.is_empty()).map(title_key);
    let mut card = db.prepare("SELECT id, text, status FROM tasks WHERE id = ? AND project_id = ? AND archived = 0")?;
    let mut out = Vec::new();
    for group in big_card_groups(db, Some(project_id))? {
        if key.as_ref().is_some_and(|k| *k != group.key) {
            continue;
        }
        let mut branches = Vec::new();
        for branch in group.branches {
            let mut cards = Vec::new();
            for id in &branch.task_ids {
                let found = card
                    .query_row([id.as_str(), project_id], |r| Ok(json!({ "id": r.get::<_, String>(0)?, "text": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)? })))
                    .optional()?;
                cards.extend(found);
            }
            branches.push(json!({ "areaId": branch.area_id, "area": branch.area, "cards": cards }));
        }
        let mut shown = json!({ "title": group.title, "branches": branches });
        let of = [project_id, group.key.as_str()];
        if db.query_row("SELECT 1 FROM plan_closed_versions WHERE project_id = ? AND title_key = ?", of, |_| Ok(())).optional()?.is_some() {
            shown["closed"] = true.into();
        }
        let date = db.query_row("SELECT target_date FROM plan_version_dates WHERE project_id = ? AND title_key = ?", of, |r| r.get::<_, String>(0)).optional()?;
        if let Some(date) = date {
            shown["targetDate"] = date.into();
        }
        out.push(shown);
    }
    Ok(out)
}

struct BranchInput {
    area: Option<String>,
    cards: Option<Vec<String>>,
    remove: bool,
}

fn parse_branches(raw: Option<&Value>) -> Result<Vec<BranchInput>, PlanError> {
    let raw = match raw {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(raw)) => raw,
        Some(_) => return invalid("branches must be an array"),
    };
    raw.iter()
        .map(|branch| {
            // An array is an object to JavaScript: a branch with no field.
            let empty = Map::new();
            let branch = match branch {
                Value::Object(fields) => fields,
                Value::Array(_) => &empty,
                _ => return invalid("each branch must be an object"),
            };
            let area = match branch.get("area") {
                None | Some(Value::Null) => None,
                Some(Value::String(area)) => Some(js::trim(area).to_string()).filter(|a| !a.is_empty()),
                Some(_) => return invalid("area must be a string or null"),
            };
            let cards = match branch.get("cards") {
                None => None,
                Some(cards) => {
                    let ids: Option<Vec<String>> = cards.as_array().and_then(|c| c.iter().map(|id| id.as_str().map(str::to_string)).collect());
                    let Some(ids) = ids else { return invalid("cards must be an array of card ids") };
                    Some(ids)
                }
            };
            Ok(BranchInput { area, cards, remove: branch.get("remove") == Some(&Value::Bool(true)) })
        })
        .collect()
}

fn card_id(db: &Connection, rules: &dyn PlanRules, project_id: &str, reference: &str) -> Result<String, PlanError> {
    let id = rules.resolve_card(reference, project_id).map_err(PlanError::Conflict)?;
    let here = db.query_row("SELECT 1 FROM tasks WHERE id = ? AND project_id = ?", [id.as_str(), project_id], |_| Ok(())).optional()?;
    match here {
        Some(()) => Ok(id),
        None => Err(PlanError::NotFound(format!("card {reference} is not on this board"))),
    }
}

fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    js::trim(input.get(key).and_then(Value::as_str).unwrap_or(""))
}

fn id_of(row: &Value) -> String {
    row["id"].as_str().unwrap_or_default().to_string()
}

/// Creates or edits one big card, all or nothing. A branch that is named gets
/// exactly the cards given (no `cards` = leave them); a branch not named is left
/// alone; `remove` drops the branch and unlinks its cards, never deletes them.
pub fn save_big_card(db: &Connection, rules: &dyn PlanRules, project_id: &str, input: &Value) -> Result<Value, PlanError> {
    let title = text(input, "title");
    if title.is_empty() {
        return invalid("title is required");
    }
    let new_title = text(input, "newTitle");
    let branches = parse_branches(input.get("branches"))?;
    let closed = input.get("closed").and_then(Value::as_bool);
    let target_date = parse_date(input.get("targetDate"))?;
    let change = db.unchecked_transaction()?;
    let find = || -> Result<Option<BigCardGroup>, PlanError> {
        let key = title_key(title);
        Ok(big_card_groups(db, Some(project_id))?.into_iter().find(|g| g.key == key))
    };
    let title_now = || -> Result<String, PlanError> { Ok(find()?.map_or_else(|| title.to_string(), |g| g.title)) };
    let gives = |b: &BranchInput| !b.remove && (b.area.is_some() || b.cards.as_ref().is_some_and(|c| !c.is_empty()));
    if find()?.is_none() && !branches.iter().any(gives) {
        return invalid("a new big card needs at least one branch with an area, or one card");
    }
    for branch in &branches {
        save_branch(db, rules, project_id, branch, &find, &title_now)?;
    }
    if !new_title.is_empty() {
        rename(db, project_id, title, new_title)?;
    }
    let shown = if new_title.is_empty() { title } else { new_title };
    save_version_state(db, project_id, shown, closed, target_date)?;
    change.commit()?;
    Ok(list_big_cards(db, project_id, Some(shown))?.into_iter().next().unwrap_or(Value::Null))
}

/// `None`: left as it is. `Some(None)`: the date is taken away.
fn parse_date(raw: Option<&Value>) -> Result<Option<Option<String>>, PlanError> {
    let shaped = |d: &str| d.len() == 10 && d.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    match raw {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(date)) if shaped(date) => Ok(Some(Some(date.clone()))),
        Some(_) => invalid("targetDate must be a date, YYYY-MM-DD, or null"),
    }
}

/// The date and the end of a big card, kept beside it for one with no milestone
/// to hold them. A big card that is gone leaves neither.
fn save_version_state(db: &Connection, project_id: &str, title: &str, closed: Option<bool>, target_date: Option<Option<String>>) -> Result<(), PlanError> {
    let key = title_key(title);
    let of = [project_id, key.as_str()];
    let gone = !big_card_groups(db, Some(project_id))?.iter().any(|g| g.key == key);
    if gone || closed == Some(false) {
        db.execute("DELETE FROM plan_closed_versions WHERE project_id = ? AND title_key = ?", of)?;
    }
    if gone || target_date == Some(None) {
        db.execute("DELETE FROM plan_version_dates WHERE project_id = ? AND title_key = ?", of)?;
    }
    if gone {
        db.execute("DELETE FROM plan_version_comments WHERE project_id = ? AND title_key = ?", of)?;
        return Ok(());
    }
    if closed == Some(true) {
        db.execute("INSERT OR REPLACE INTO plan_closed_versions (project_id, title_key, closed_at) VALUES (?,?,?)", params![project_id, key, now()])?;
    }
    if let Some(Some(date)) = target_date {
        db.execute("INSERT OR REPLACE INTO plan_version_dates (project_id, title_key, target_date) VALUES (?,?,?)", params![project_id, key, date])?;
    }
    Ok(())
}

fn save_branch(
    db: &Connection,
    rules: &dyn PlanRules,
    project_id: &str,
    input: &BranchInput,
    find: &dyn Fn() -> Result<Option<BigCardGroup>, PlanError>,
    title_now: &dyn Fn() -> Result<String, PlanError>,
) -> Result<(), PlanError> {
    // `None`: an area nobody made yet. `Some(None)`: the branch with no area.
    let area_id: Option<Option<String>> = match &input.area {
        None => Some(None),
        Some(name) => {
            let mut query = db.prepare("SELECT id, name FROM plan_areas WHERE project_id = ?")?;
            let areas = query.query_map([project_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            let key = title_key(name);
            areas.into_iter().find(|(_, name)| title_key(name) == key).map(|(id, _)| Some(id))
        }
    };
    let current = match &area_id {
        Some(area) => find()?.and_then(|g| g.branches.into_iter().find(|b| b.area_id == *area)),
        None => None,
    }
    .unwrap_or_default();
    let unlink = |id: &str| -> Result<(), PlanError> {
        db.execute("DELETE FROM plan_task_links WHERE task_id = ?", [id])?;
        Ok(())
    };
    let loosen = |id: &str| -> Result<(), PlanError> {
        db.execute("DELETE FROM plan_loose_cards WHERE task_id = ?", [id])?;
        Ok(())
    };
    if input.remove {
        for id in &current.milestone_ids {
            db.execute("DELETE FROM plan_milestones WHERE id = ?", [id])?;
        }
        if area_id == Some(None) {
            current.task_ids.iter().try_for_each(|id| loosen(id))?;
        }
        return Ok(());
    }
    let area_id = match area_id {
        Some(area) => area,
        None => Some(id_of(&create_area(db, &json!({ "projectId": project_id, "name": input.area }))?)),
    };
    let mut milestone = current.milestone_ids.first().cloned();
    if let (Some(area), None) = (&area_id, &milestone) {
        milestone = Some(id_of(&create_milestone(db, &json!({ "areaId": area, "title": title_now()? }))?));
    }
    let Some(cards) = &input.cards else { return Ok(()) };
    let wanted = cards.iter().map(|reference| card_id(db, rules, project_id, reference)).collect::<Result<Vec<_>, _>>()?;
    for id in current.task_ids.iter().filter(|id| !wanted.contains(id)) {
        unlink(id)?;
        loosen(id)?;
    }
    for id in wanted.iter().filter(|id| !current.task_ids.contains(id)) {
        match &milestone {
            // The place of a card is one: `link_task` drops the row of the branch with no area.
            Some(milestone) => link_task(db, id, Some(&json!(milestone)))?,
            None => leaving_loose_versions(db, id, || {
                unlink(id)?;
                db.execute(
                    "INSERT OR REPLACE INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES (?,?,?,?)",
                    params![id, project_id, title_now()?, now()],
                )?;
                Ok(())
            })?,
        }
    }
    Ok(())
}

/// A new name on every milestone of the big card; its first estimate follows it.
fn rename(db: &Connection, project_id: &str, title: &str, new_title: &str) -> Result<(), PlanError> {
    let groups = big_card_groups(db, Some(project_id))?;
    let old = title_key(title);
    let Some(group) = groups.iter().find(|g| g.key == old) else { return Err(PlanError::NotFound("big card not found".into())) };
    let key = title_key(new_title);
    if key != group.key && groups.iter().any(|g| g.key == key) {
        return Err(PlanError::Conflict("another big card of this project has that title".into()));
    }
    let at = now();
    for branch in &group.branches {
        for id in &branch.milestone_ids {
            db.execute("UPDATE plan_milestones SET title = ?, updated_at = ? WHERE id = ?", [new_title, &at, id])?;
        }
        if branch.area_id.is_none() {
            for id in &branch.task_ids {
                db.execute("UPDATE plan_loose_cards SET title = ?, created_at = ? WHERE task_id = ?", [new_title, &at, id])?;
            }
        }
    }
    if key != group.key {
        db.execute("DELETE FROM plan_forecasts WHERE project_id = ? AND title_key = ?", [project_id, &key])?;
        db.execute("UPDATE plan_forecasts SET title_key = ? WHERE project_id = ? AND title_key = ?", [&key, project_id, &group.key])?;
        for table in ["plan_closed_versions", "plan_version_dates"] {
            db.execute(&format!("DELETE FROM {table} WHERE project_id = ? AND title_key = ?"), [project_id, &key])?;
            db.execute(&format!("UPDATE {table} SET title_key = ? WHERE project_id = ? AND title_key = ?"), [&key, project_id, &group.key])?;
        }
        // Whatever was left under the new title is not this version's.
        db.execute("DELETE FROM plan_version_comments WHERE project_id = ? AND title_key = ?", [project_id, &key])?;
        db.execute("UPDATE plan_version_comments SET title_key = ? WHERE project_id = ? AND title_key = ?", [&key, project_id, &group.key])?;
    }
    Ok(())
}

/// `sessionBigCards`: `None` for a method it does not serve; `Err` is a 500.
pub fn big_cards_route(db: &Connection, rules: &dyn PlanRules, project_id: &str, method: &str, title: Option<&str>, body: &Value) -> Option<Result<(u16, Value), String>> {
    let answer = match method {
        "GET" => list_big_cards(db, project_id, title).map(|cards| json!({ "bigCards": cards })).map_err(PlanError::from),
        "PUT" => save_big_card(db, rules, project_id, body).map(|card| json!({ "bigCard": card })),
        _ => return None,
    };
    Some(match answer {
        Ok(body) => Ok((200, body)),
        Err(error) => super::plan_store::refusal(error),
    })
}
