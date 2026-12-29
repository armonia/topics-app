//! Writing a choice, accepting, correcting, rejecting and undoing it.

use std::collections::{BTreeMap, HashSet};

use serde_json::{json, Value};

use super::facts::{self, title_key, Place};
use super::{decision, decision_of, versions, Choice, Decision, Mode, SELECT_DECISIONS, TRIAGE_AUTHOR};
use crate::api::{AddCommentArgs, Result, TaskError, TaskService, UpdateArgs};
use crate::pure::plan_forecast::eta90_of;
use crate::service::core::*;
use crate::service::deps;
use crate::service::version_comments::{drop_empty_milestone, leaving_loose_versions};

fn invalid(message: &str) -> TaskError {
    TaskError::new("invalid_input", message)
}

fn conflict(message: &str) -> TaskError {
    TaskError::new("conflict", message)
}

/// The words written on the cards and in the reasons, Italian or English.
pub(super) struct Words(bool);

impl Words {
    pub fn of(svc: &TaskService, project: &str) -> Result<Self> {
        let found = one(svc.db, "SELECT language FROM board_settings WHERE project_id = ?", &[&project])?;
        let language = found.and_then(|r| truthy_text(&r, "language")).unwrap_or_default().to_lowercase();
        Ok(Words(language.is_empty() || language == "auto" || language == "inherit" || language == "it" || language.starts_with("ital")))
    }
    pub fn pick(&self, it: String, en: String) -> String {
        if self.0 {
            it
        } else {
            en
        }
    }
    fn what(&self, kind: &str, value: &Value) -> String {
        let at = |pointer: &str| value.pointer(pointer).and_then(Value::as_str).unwrap_or_default().to_string();
        match kind {
            "version" => self.pick(format!("versione «{}»", at("/version")), format!("version \"{}\"", at("/version"))), // allow-italian: card thread text
            "branch" => self.pick(format!("ramo «{}»", at("/area")), format!("branch \"{}\"", at("/area"))), // allow-italian: card thread text
            "dependency" => self.pick(format!("aspetta «{}»", at("/waitFor/0/text")), format!("waits for \"{}\"", at("/waitFor/0/text"))), // allow-italian: card thread text
            _ => self.pick(format!("doppione di «{}»", at("/of/text")), format!("duplicate of \"{}\"", at("/of/text"))), // allow-italian: card thread text
        }
    }
}

fn note(svc: &TaskService, task_id: &str, content: String) -> Result<()> {
    svc.add_comment(&AddCommentArgs { task_id: task_id.into(), author: TRIAGE_AUTHOR.into(), kind: Some("service".into()), content, ..Default::default() })?;
    Ok(())
}

/// What a decision is about: the same subject is never decided twice.
fn subject(kind: &str, task_id: &str, value: &Value) -> String {
    let at = |pointer: &str| value.pointer(pointer).and_then(Value::as_str).unwrap_or_default().to_string();
    match kind {
        "version" => format!("version:{task_id}:{}", title_key(&at("/version"))),
        "branch" => format!("branch:{task_id}:{}:{}", title_key(&at("/version")), at("/areaId")),
        "dependency" => format!("dependency:{task_id}:{}", at("/waitFor/0/id")),
        "duplicate" => format!("duplicate:{task_id}:{}", at("/of/id")),
        "new_version" => format!("new_version:{}", title_key(&at("/name"))),
        "close_version" => format!("close_version:{}", title_key(&at("/version"))),
        _ => format!("move_date:{}:{}", title_key(&at("/version")), at("/from")),
    }
}

/// The last decision on a subject, if any.
pub(super) fn last_of(svc: &TaskService, project: &str, subject: &str) -> Result<Option<Decision>> {
    let found = one(
        svc.db,
        &format!("{SELECT_DECISIONS} WHERE d.project_id = ? AND d.subject = ? ORDER BY d.rowid DESC LIMIT 1"),
        &[&project, &subject],
    )?;
    Ok(found.map(|r| decision_of(&r)))
}

/// Stores a proposal, or refreshes the pending one on the same subject.
pub(super) fn propose(svc: &TaskService, project: &str, task_id: Option<&str>, kind: &str, value: &Value, reason: &str) -> Result<String> {
    let subject = subject(kind, task_id.unwrap_or_default(), value);
    if let Some(prior) = last_of(svc, project, &subject)?.filter(|d| d.state == "proposed") {
        run(svc.db, "UPDATE triage_decisions SET value = ?, reason = ? WHERE id = ?", &[&value.to_string(), &reason, &prior.id])?;
        return Ok(prior.id);
    }
    let id = svc.ports.uuid();
    run(
        svc.db,
        "INSERT INTO triage_decisions (id, project_id, task_id, kind, subject, value, reason, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?)",
        &[&id, &project, &task_id, &kind, &subject, &value.to_string(), &reason, &svc.ports.now()],
    )?;
    Ok(id)
}

fn mark(svc: &TaskService, id: &str, state: &str, by: &str) -> Result<()> {
    run(svc.db, "UPDATE triage_decisions SET state = ?, decided_at = ?, decided_by = ? WHERE id = ?", &[&state, &svc.ports.now(), &by, &id])?;
    Ok(())
}

pub(super) fn set_applied(svc: &TaskService, id: &str, value: &Value, previous: &Value, by: &str) -> Result<()> {
    run(
        svc.db,
        "UPDATE triage_decisions SET value = ?, previous = ? WHERE id = ?",
        &[&value.to_string(), &previous.to_string(), &id],
    )?;
    mark(svc, id, "applied", by)
}

fn open_card(svc: &TaskService, project: &str, id: &str) -> Result<Row> {
    let row = get_task_row(svc, id)?.filter(|r| text(r, "project_id").as_deref() == Some(project));
    let row = row.ok_or_else(|| TaskError::new("not_found", "card not found"))?;
    if truthy(&row, "archived") || text(&row, "status").as_deref() == Some("done") {
        return Err(conflict("the card is closed"));
    }
    Ok(row)
}

/// The open milestone of a version in an area, created when there is none.
fn milestone_in(svc: &TaskService, project: &str, area_id: &str, title: &str) -> Result<(String, bool)> {
    let area = one(svc.db, "SELECT id FROM plan_areas WHERE id = ? AND project_id = ?", &[&area_id, &project])?;
    if area.is_none() {
        return Err(invalid("areaId is not an area of this board"));
    }
    let found = rows(svc.db, "SELECT id, title FROM plan_milestones WHERE area_id = ? AND status = 'open' ORDER BY position, created_at", &[&area_id])?;
    if let Some(m) = found.iter().find(|m| title_key(&text(m, "title").unwrap_or_default()) == title_key(title)) {
        return Ok((text(m, "id").unwrap_or_default(), false));
    }
    let (id, at) = (svc.ports.uuid(), svc.ports.now());
    run(
        svc.db,
        "INSERT INTO plan_milestones (id, area_id, title, position, created_at, updated_at) \
         SELECT ?1, ?2, ?3, COALESCE(MAX(position), -1) + 1, ?4, ?4 FROM plan_milestones WHERE area_id = ?2",
        &[&id, &area_id, &title, &at],
    )?;
    Ok((id, true))
}

/// Puts a card where `place` says, with nothing of where it was.
fn put(svc: &TaskService, project: &str, task_id: &str, place: &Place) -> Result<()> {
    leaving_loose_versions(svc.db, &[task_id], || write_place(svc, project, task_id, place))
}

fn write_place(svc: &TaskService, project: &str, task_id: &str, place: &Place) -> Result<()> {
    run(svc.db, "DELETE FROM plan_task_links WHERE task_id = ?", &[&task_id])?;
    run(svc.db, "DELETE FROM plan_loose_cards WHERE task_id = ?", &[&task_id])?;
    match (&place.milestone, &place.version) {
        (Some(milestone), _) => {
            run(
                svc.db,
                "INSERT INTO plan_task_links (task_id, milestone_id, created_at) SELECT ?1, id, ?3 FROM plan_milestones WHERE id = ?2",
                &[&task_id, milestone, &svc.ports.now()],
            )?;
        }
        (None, Some(title)) => {
            run(
                svc.db,
                "INSERT INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES (?, ?, ?, ?)",
                &[&task_id, &project, title, &svc.ports.now()],
            )?;
        }
        (None, None) => {}
    }
    Ok(())
}

/// Places a card in a version (and a branch), answering what undoes it.
fn place(svc: &TaskService, project: &str, task_id: &str, title: &str, area_id: Option<&str>) -> Result<Value> {
    let before = facts::place_of(svc, task_id)?;
    // The title as the version already writes it.
    let title = facts::open_versions(svc, project)?.into_iter().find(|v| v.key == title_key(title)).map_or_else(|| title.trim().to_string(), |v| v.title);
    if title.is_empty() {
        return Err(invalid("version is required"));
    }
    let mut created = None;
    let mut next = Place { version: Some(title.clone()), ..Place::default() };
    if let Some(area) = area_id {
        let (milestone, new) = milestone_in(svc, project, area, &title)?;
        created = new.then(|| milestone.clone());
        next.milestone = Some(milestone);
    }
    put(svc, project, task_id, &next)?;
    Ok(json!({ "place": before.to_json(), "created": created }))
}

fn unplace(svc: &TaskService, project: &str, task_id: &str, previous: &Value) -> Result<()> {
    put(svc, project, task_id, &Place::from_json(&previous["place"]))?;
    drop_if_empty(svc, previous["created"].as_str())
}

fn drop_if_empty(svc: &TaskService, milestone: Option<&str>) -> Result<()> {
    milestone.map_or(Ok(()), |id| drop_empty_milestone(svc.db, id))
}

fn set_blockers(svc: &TaskService, project: &str, task_id: &str, blockers: &[String]) -> Result<()> {
    let args: UpdateArgs = serde_json::from_value(json!({
        "taskId": task_id, "actor": "agent", "by": TRIAGE_AUTHOR, "projectId": project,
        "patch": { "blockedByTaskIds": blockers },
    }))
    .map_err(|e| invalid(&e.to_string()))?;
    svc.update(&args).map(drop)
}

/// Does what one card decision says. Answers what undoes it.
pub(super) fn enact(svc: &TaskService, project: &str, task_id: &str, kind: &str, value: &Value, by: &str) -> Result<Value> {
    open_card(svc, project, task_id)?;
    let named = |pointer: &str, what: &str| value.pointer(pointer).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| invalid(what));
    match kind {
        "version" => place(svc, project, task_id, named("/version", "version is required")?, None),
        "branch" => {
            let version = named("/version", "version is required")?;
            place(svc, project, task_id, version, Some(named("/areaId", "areaId is required")?))
        }
        "dependency" => {
            let mut list = deps::blocker_ids(svc, task_id)?;
            let mut added = Vec::new();
            for wanted in value["waitFor"].as_array().into_iter().flatten() {
                let id = wanted["id"].as_str().ok_or_else(|| invalid("waitFor[].id is required"))?;
                if !list.iter().any(|b| b == id) {
                    list.push(id.to_string());
                    added.push(id.to_string());
                }
            }
            if added.is_empty() {
                return Err(conflict("the card already waits for it"));
            }
            set_blockers(svc, project, task_id, &list)?;
            Ok(json!({ "added": added }))
        }
        _ => {
            let original = named("/of/id", "of.id is required")?;
            if original == task_id {
                return Err(invalid("a card is not its own duplicate"));
            }
            open_card(svc, project, original)?;
            // KANBAN-OWNER-ARCHIVE-01: a duplicate the owner asked for is not archived by a triage decision.
            // A person who accepts it is exempt: the check runs only when the triage itself decides.
            if by == TRIAGE_AUTHOR {
                crate::service::owner_request::check_archive_owner_quote(svc.db, task_id, false, "")?;
            }
            svc.archive(task_id, Some(project), &[])?;
            Ok(json!({}))
        }
    }
}

/// Applies a stored decision and writes its line on the card.
fn apply_card(svc: &TaskService, project: &str, id: &str, task_id: &str, kind: &str, value: &Value, reason: &str, by: &str) -> Result<()> {
    let previous = enact(svc, project, task_id, kind, value, by)?;
    set_applied(svc, id, value, &previous, by)?;
    let words = Words::of(svc, project)?;
    let line = format!("Triage: {}. {reason}", words.what(kind, value));
    if kind == "duplicate" {
        if let Some(original) = value.pointer("/of/id").and_then(Value::as_str) {
            let title = get_task_row(svc, task_id)?.and_then(|r| text(&r, "text")).unwrap_or_default();
            note(svc, original, words.pick(format!("Triage: archiviato il doppione «{title}». {reason}"), format!("Triage: archived the duplicate \"{title}\". {reason}")))?; // allow-italian: card thread text
        }
    }
    note(svc, task_id, line)
}

// ── New versions ──

struct Theme {
    name: String,
    /// `(card, area)`.
    cards: Vec<(String, Option<String>)>,
    reasons: Vec<String>,
    apply: bool,
    held: bool,
}

fn themes(choices: &[Choice]) -> BTreeMap<String, Theme> {
    let mut out: BTreeMap<String, Theme> = BTreeMap::new();
    for c in choices.iter().filter(|c| c.kind == "new_version") {
        let name = c.value["name"].as_str().unwrap_or_default();
        let theme = out.entry(title_key(name)).or_insert_with(|| Theme { name: name.to_string(), cards: Vec::new(), reasons: Vec::new(), apply: true, held: false });
        theme.apply &= c.apply;
        theme.held |= c.held;
        theme.cards.push((c.task_id.clone(), c.value["areaId"].as_str().map(str::to_string)));
        theme.reasons.push(c.reason.clone());
    }
    out
}

/// The value of one proposed version: its cards by branch, the date of the
/// forecast and the cards left out, each with why.
fn version_value(svc: &TaskService, project: &str, key: &str, theme: &Theme, all: &BTreeMap<String, Theme>, choices: &[Choice]) -> Result<Value> {
    let words = Words::of(svc, project)?;
    let open = facts::open_cards(svc, project)?;
    let title_of = |id: &str| open.iter().find(|r| text(r, "id").as_deref() == Some(id)).map(|r| raw(r, "text"));
    let areas = facts::areas(svc, project)?;
    let mut cards = theme.cards.clone();
    // The cards of the pending proposal stay in it.
    if let Some(prior) = last_of(svc, project, &format!("new_version:{key}"))?.filter(|d| d.state == "proposed") {
        for branch in prior.value["branches"].as_array().into_iter().flatten() {
            for card in branch["cards"].as_array().into_iter().flatten() {
                let id = card["id"].as_str().unwrap_or_default();
                if !cards.iter().any(|c| c.0 == id) && facts::place_of(svc, id)?.version.is_none() {
                    cards.push((id.to_string(), branch["areaId"].as_str().map(str::to_string)));
                }
            }
        }
    }
    cards.retain(|c| title_of(&c.0).is_some());
    let mut branches: Vec<(Option<String>, Vec<Value>)> = Vec::new();
    for (id, area) in &cards {
        let card = json!({ "id": id, "text": title_of(id) });
        match branches.iter_mut().find(|b| &b.0 == area) {
            Some(branch) => branch.1.push(card),
            None => branches.push((area.clone(), vec![card])),
        }
    }
    let name_of = |area: &Option<String>| area.as_ref().and_then(|id| areas.iter().find(|a| &a.0 == id)).map(|a| a.1.clone());
    let branches: Vec<Value> = branches.into_iter().map(|(area, list)| json!({ "areaId": area, "area": name_of(&area), "cards": list })).collect();

    let ids: Vec<String> = cards.iter().map(|c| c.0.clone()).collect();
    let done = rows(svc.db, "SELECT id FROM tasks WHERE project_id = ? AND status = 'done' AND archived = 0 AND parent_task_id IS NULL", &[&project])?;
    let done: Vec<String> = done.iter().filter_map(|r| text(r, "id")).collect();
    let now = ms_of(&svc.ports.now()).unwrap_or(0);
    let date = eta90_of(&facts::closures(svc, &done)?, ids.len(), now).map(|at| topics_server_core::js::iso_time(at)[..10].to_string());

    let mut excluded = Vec::new();
    for row in &open {
        let id = text(row, "id").unwrap_or_default();
        if ids.contains(&id) {
            continue;
        }
        let chosen = choices.iter().find(|c| c.task_id == id && c.kind == "version").and_then(|c| c.value["version"].as_str());
        let other = all.iter().find(|(k, t)| *k != key && t.cards.iter().any(|c| c.0 == id)).map(|(_, t)| t.name.clone());
        let why = if let Some(version) = chosen {
            words.pick(format!("sta nella versione «{version}»"), format!("belongs to the version \"{version}\"")) // allow-italian: proposal text
        } else if facts::place_of(svc, &id)?.version.is_some() {
            continue;
        } else if let Some(other) = other {
            words.pick(format!("altro tema: «{other}»"), format!("another theme: \"{other}\"")) // allow-italian: proposal text
        } else {
            words.pick("nessun tema in comune".into(), "no theme in common".into()) // allow-italian: proposal text
        };
        excluded.push(json!({ "id": id, "text": raw(row, "text"), "why": why }));
    }
    Ok(json!({ "name": theme.name, "branches": branches, "date": date, "excluded": excluded }))
}

/// Opens a version: milestones on its branches, its cards in them. A card that
/// took a version meanwhile keeps it.
fn open_version(svc: &TaskService, project: &str, value: &Value) -> Result<Value> {
    let name = value["name"].as_str().map(str::trim).filter(|n| !n.is_empty()).ok_or_else(|| invalid("name is required"))?;
    let date = value["date"].as_str();
    let mut placed = Vec::new();
    let mut created = Vec::new();
    for branch in value["branches"].as_array().into_iter().flatten() {
        let area = branch["areaId"].as_str();
        for card in branch["cards"].as_array().into_iter().flatten() {
            let id = card["id"].as_str().ok_or_else(|| invalid("cards[].id is required"))?;
            if open_card(svc, project, id).is_err() || facts::place_of(svc, id)?.version.is_some() {
                continue;
            }
            let previous = place(svc, project, id, name, area)?;
            created.extend(previous["created"].as_str().map(str::to_string));
            placed.push(json!({ "task": id, "previous": previous }));
        }
    }
    if placed.is_empty() {
        return Err(conflict("no card of the proposal is still without a version"));
    }
    run(svc.db, "DELETE FROM plan_closed_versions WHERE project_id = ? AND title_key = ?", &[&project, &title_key(name)])?;
    versions::set_loose_date(svc, project, &title_key(name), None)?;
    if let Some(date) = date {
        // Cards with no area only: no milestone to hold the date.
        if created.is_empty() {
            versions::set_loose_date(svc, project, &title_key(name), Some(date))?;
        }
        for id in &created {
            run(svc.db, "UPDATE plan_milestones SET target_date = ? WHERE id = ?", &[&date, id])?;
        }
    }
    Ok(json!({ "placed": placed, "created": created, "key": title_key(name) }))
}

// ── Execute ──

pub(super) fn execute(svc: &TaskService, project: &str, choices: &[Choice]) -> Result<Vec<Decision>> {
    let mut touched = Vec::new();
    for choice in choices.iter().filter(|c| c.kind != "new_version") {
        let subject = subject(choice.kind, &choice.task_id, &choice.value);
        let prior = last_of(svc, project, &subject)?;
        // Decided once: a refusal, an undo or a hand-made change after it stands.
        if prior.as_ref().is_some_and(|d| d.state != "proposed" && d.state != "stale") {
            continue;
        }
        // What a person was asked on the first pass is not decided over their head.
        let held = choice.held
            || one(
                svc.db,
                "SELECT 1 FROM triage_decisions WHERE task_id = ? AND kind = ? AND state = 'proposed' AND held = 1",
                &[&choice.task_id, &choice.kind],
            )?
            .is_some();
        if matches!(choice.kind, "version" | "branch" | "duplicate") {
            run(
                svc.db,
                "UPDATE triage_decisions SET state = 'stale' WHERE task_id = ? AND kind = ? AND state = 'proposed' AND subject != ?",
                &[&choice.task_id, &choice.kind, &subject],
            )?;
        }
        let id = propose(svc, project, Some(&choice.task_id), choice.kind, &choice.value, &choice.reason)?;
        if held {
            run(svc.db, "UPDATE triage_decisions SET held = 1 WHERE id = ?", &[&id])?;
        } else if choice.apply {
            // A refusal of the board (a ring, a live dependent) leaves the proposal.
            svc.db.execute_batch("SAVEPOINT triage_apply")?;
            match apply_card(svc, project, &id, &choice.task_id, choice.kind, &choice.value, &choice.reason, TRIAGE_AUTHOR) {
                Ok(()) => svc.db.execute_batch("RELEASE triage_apply")?,
                Err(error) => {
                    svc.db.execute_batch("ROLLBACK TO triage_apply; RELEASE triage_apply")?;
                    if error.code == "database" {
                        return Err(error);
                    }
                    eprintln!("[triage] {} not applied on {}: {error}", choice.kind, choice.task_id);
                }
            }
        }
        touched.push(id);
    }
    let all = themes(choices);
    for (key, theme) in &all {
        let subject = format!("new_version:{key}");
        if last_of(svc, project, &subject)?.is_some_and(|d| d.state == "rejected" || d.state == "undone") {
            continue;
        }
        let value = version_value(svc, project, key, theme, &all, choices)?;
        if value["branches"].as_array().is_none_or(Vec::is_empty) {
            continue;
        }
        let reason = theme.reasons.first().cloned().unwrap_or_default();
        let id = propose(svc, project, None, "new_version", &value, &reason)?;
        if theme.held {
            run(svc.db, "UPDATE triage_decisions SET held = 1 WHERE id = ?", &[&id])?;
        }
        let held = one(svc.db, "SELECT 1 FROM triage_decisions WHERE id = ? AND held = 1", &[&id])?.is_some();
        if theme.apply && !held {
            // Every card placed meanwhile: the proposal stays for a person to read.
            match open_version(svc, project, &value) {
                Ok(previous) => set_applied(svc, &id, &value, &previous, TRIAGE_AUTHOR)?,
                Err(error) if error.code == "conflict" => eprintln!("[triage] version not opened: {error}"),
                Err(error) => return Err(error),
            }
        }
        touched.push(id);
    }
    touched.iter().map(|id| decision(svc, project, id)).collect()
}

// ── Dry run ──

pub(super) fn unplaced_without_proposal(svc: &TaskService, project: &str, choices: &[Choice]) -> Result<usize> {
    let mut covered: HashSet<String> =
        choices.iter().filter(|c| matches!(c.kind, "version" | "new_version" | "duplicate")).map(|c| c.task_id.clone()).collect();
    for row in rows(svc.db, "SELECT task_id, value FROM triage_decisions WHERE project_id = ? AND state = 'proposed' AND kind IN ('version', 'new_version', 'duplicate')", &[&project])? {
        covered.extend(text(&row, "task_id"));
        let value: Value = serde_json::from_str(&text(&row, "value").unwrap_or_default()).unwrap_or_default();
        for branch in value["branches"].as_array().into_iter().flatten() {
            covered.extend(branch["cards"].as_array().into_iter().flatten().filter_map(|c| c["id"].as_str().map(str::to_string)));
        }
    }
    let mut count = 0;
    for row in facts::open_cards(svc, project)? {
        let id = text(&row, "id").unwrap_or_default();
        if !covered.contains(&id) && facts::place_of(svc, &id)?.version.is_none() {
            count += 1;
        }
    }
    Ok(count)
}

pub(super) fn preview(svc: &TaskService, project: &str, choices: &[Choice]) -> Result<(Vec<Decision>, usize, usize)> {
    let at = svc.ports.now();
    let made = |task_id: Option<String>, kind: &str, value: Value, reason: String, apply: bool| -> Result<Decision> {
        let task_text = match &task_id {
            Some(id) => get_task_row(svc, id)?.and_then(|r| text(&r, "text")),
            None => None,
        };
        Ok(Decision {
            id: String::new(),
            project_id: project.into(),
            task_id,
            task_text,
            kind: kind.into(),
            value,
            reason,
            state: if apply { "applied" } else { "proposed" }.into(),
            created_at: at.clone(),
            decided_at: None,
            decided_by: None,
        })
    };
    let mut out = Vec::new();
    let mut moved = 0;
    for c in choices.iter().filter(|c| c.kind != "new_version") {
        if c.apply && matches!(c.kind, "dependency" | "duplicate") && facts::stopped(svc, &c.task_id)?.is_some_and(|why| why != "working") {
            moved += 1;
        }
        out.push(made(Some(c.task_id.clone()), c.kind, c.value.clone(), c.reason.clone(), c.apply)?);
    }
    let all = themes(choices);
    for (key, theme) in &all {
        let value = version_value(svc, project, key, theme, &all, choices)?;
        out.push(made(None, "new_version", value, theme.reasons.first().cloned().unwrap_or_default(), theme.apply)?);
    }
    Ok((out, unplaced_without_proposal(svc, project, choices)?, moved))
}

// ── Decisions ──

fn pending(svc: &TaskService, project: &str, id: &str) -> Result<Decision> {
    let found = decision(svc, project, id)?;
    if found.state != "proposed" {
        return Err(conflict("this proposal is already decided"));
    }
    Ok(found)
}

pub(super) fn accept(svc: &TaskService, project: &str, id: &str, value: Option<&Value>, by: &str, published: &HashSet<String>) -> Result<Decision> {
    let found = pending(svc, project, id)?;
    let corrected = value.filter(|v| !v.is_null());
    let mut value = corrected.cloned().unwrap_or_else(|| found.value.clone());
    match found.kind.as_str() {
        "new_version" => {
            let previous = open_version(svc, project, &value)?;
            set_applied(svc, id, &value, &previous, by)?;
        }
        "close_version" => {
            let version = value["version"].as_str().unwrap_or_default().to_string();
            let previous = versions::close(svc, project, &version, published)?;
            set_applied(svc, id, &value, &previous, by)?;
        }
        "move_date" => {
            let version = value["version"].as_str().unwrap_or_default().to_string();
            let to = value["to"].as_str().ok_or_else(|| invalid("to is required"))?.to_string();
            let previous = versions::move_date(svc, project, &version, &to)?;
            set_applied(svc, id, &value, &previous, by)?;
        }
        kind => {
            let task_id = found.task_id.clone().ok_or_else(|| invalid("decision without a card"))?;
            // A corrected card reference may come as an id alone: its title is read here.
            for pointer in ["/waitFor/0", "/of"] {
                if let Some(card) = value.pointer_mut(pointer) {
                    let title = card["id"].as_str().and_then(|id| get_task_row(svc, id).ok().flatten()).map(|r| raw(&r, "text"));
                    if let Some(title) = title {
                        card["text"] = title;
                    }
                }
            }
            if kind == "branch" {
                let area = value["areaId"].as_str().unwrap_or_default();
                if let Some(name) = facts::areas(svc, project)?.into_iter().find(|a| a.0 == area).map(|a| a.1) {
                    value["area"] = name.into();
                }
            }
            apply_card(svc, project, id, &task_id, kind, &value, &found.reason, by)?;
            // A branch proposed with the version follows it where the board applies branches.
            if kind == "version" && svc.triage_modes(project)?.branch == Mode::Apply {
                let waiting = rows(
                    svc.db,
                    "SELECT id, value, reason FROM triage_decisions WHERE task_id = ? AND kind = 'branch' AND state = 'proposed'",
                    &[&task_id],
                )?;
                for row in waiting {
                    let branch: Value = serde_json::from_str(&text(&row, "value").unwrap_or_default()).unwrap_or_default();
                    if title_key(branch["version"].as_str().unwrap_or_default()) == title_key(value["version"].as_str().unwrap_or_default()) {
                        let (branch_id, reason) = (text(&row, "id").unwrap_or_default(), text(&row, "reason").unwrap_or_default());
                        apply_card(svc, project, &branch_id, &task_id, "branch", &branch, &reason, TRIAGE_AUTHOR)?;
                    }
                }
            }
        }
    }
    decision(svc, project, id)
}

pub(super) fn reject(svc: &TaskService, project: &str, id: &str, why: Option<&str>, by: &str) -> Result<Decision> {
    let found = pending(svc, project, id)?;
    mark(svc, id, "rejected", by)?;
    if let (Some(task), Some(why)) = (&found.task_id, why.map(str::trim).filter(|w| !w.is_empty())) {
        let words = Words::of(svc, project)?;
        note(svc, task, words.pick(format!("Triage rifiutato: {why}"), format!("Triage rejected: {why}")))?; // allow-italian: card thread text
    }
    decision(svc, project, id)
}

pub(super) fn undo(svc: &TaskService, project: &str, id: &str, by: &str) -> Result<Decision> {
    let found = decision(svc, project, id)?;
    if found.state != "applied" {
        return Err(conflict("only an applied choice can be undone"));
    }
    let stored = one(svc.db, "SELECT previous FROM triage_decisions WHERE id = ?", &[&id])?;
    let previous: Value = stored.and_then(|r| text(&r, "previous")).and_then(|p| serde_json::from_str(&p).ok()).unwrap_or_default();
    let task = found.task_id.as_deref().unwrap_or_default();
    match found.kind.as_str() {
        "version" => {
            unplace(svc, project, task, &previous)?;
            // Its branch goes with it.
            let branches = rows(svc.db, "SELECT id, previous FROM triage_decisions WHERE task_id = ? AND kind = 'branch' AND state IN ('applied', 'proposed')", &[&task])?;
            for row in branches {
                let created: Value = text(&row, "previous").and_then(|p| serde_json::from_str(&p).ok()).unwrap_or_default();
                drop_if_empty(svc, created["created"].as_str())?;
                mark(svc, &text(&row, "id").unwrap_or_default(), "undone", by)?;
            }
        }
        "branch" => unplace(svc, project, task, &previous)?,
        "dependency" => {
            let added: Vec<&str> = previous["added"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            let mut list = deps::blocker_ids(svc, task)?;
            list.retain(|b| !added.contains(&b.as_str()));
            set_blockers(svc, project, task, &list)?;
        }
        "duplicate" => {
            svc.restore(task, Some(project))?;
        }
        "new_version" => {
            for placed in previous["placed"].as_array().into_iter().flatten() {
                unplace(svc, project, placed["task"].as_str().unwrap_or_default(), &placed["previous"])?;
            }
            for milestone in previous["created"].as_array().into_iter().flatten() {
                drop_if_empty(svc, milestone.as_str())?;
            }
            versions::set_loose_date(svc, project, previous["key"].as_str().unwrap_or_default(), None)?;
        }
        "close_version" => versions::reopen(svc, project, &previous)?,
        _ => versions::restore_dates(svc, &previous)?,
    }
    mark(svc, id, "undone", by)?;
    decision(svc, project, id)
}
