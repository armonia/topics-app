//! The end of a version and its date. A version is finished when what it holds
//! is published, not when it is merged.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::apply::{self, Words};
use super::facts::{self, title_key, Version};
use super::{decision, Decision, Mode, TRIAGE_AUTHOR};
use crate::api::{Result, TaskError, TaskService};
use crate::pure::plan_forecast::eta90_of;
use crate::service::core::*;

fn find(svc: &TaskService, project: &str, title: &str) -> Result<Version> {
    let key = title_key(title);
    facts::open_versions(svc, project)?.into_iter().find(|v| v.key == key).ok_or_else(|| TaskError::new("not_found", "no open version has that name"))
}

/// `(total, done, open ids)` of the cards of a version.
fn progress(svc: &TaskService, version: &Version) -> Result<(usize, Vec<String>, usize)> {
    let done = rows(
        svc.db,
        "SELECT id FROM tasks WHERE status = 'done' AND id IN (SELECT value FROM json_each(?1))",
        &[&id_param(&version.cards)],
    )?;
    let done: Vec<String> = done.iter().filter_map(|r| text(r, "id")).collect();
    let open = version.cards.len() - done.len();
    Ok((version.cards.len(), done, open))
}

pub(super) fn finished_cards(svc: &TaskService, project: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for version in facts::open_versions(svc, project)? {
        out.extend(progress(svc, &version)?.1);
    }
    Ok(out)
}

pub(super) fn boards(svc: &TaskService) -> Result<Vec<String>> {
    let found = rows(
        svc.db,
        "SELECT a.project_id FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id WHERE m.status = 'open' \
         UNION SELECT project_id FROM plan_loose_cards",
        &[],
    )?;
    Ok(found.iter().filter_map(|r| text(r, "project_id")).collect())
}

fn every_card_published(svc: &TaskService, version: &Version, published: &HashSet<String>) -> Result<bool> {
    let (total, done, open) = progress(svc, version)?;
    Ok(total > 0 && open == 0 && done.iter().all(|id| published.contains(id)))
}

/// Closes a version, answering what reopens it.
pub(super) fn close(svc: &TaskService, project: &str, title: &str, published: &HashSet<String>) -> Result<Value> {
    let version = find(svc, project, title)?;
    if !every_card_published(svc, &version, published)? {
        return Err(TaskError::new("conflict", "the version holds a card that is not published"));
    }
    let open: Vec<&str> = version.milestones.iter().filter(|m| m.open).map(|m| m.id.as_str()).collect();
    for id in &open {
        run(svc.db, "UPDATE plan_milestones SET status = 'done', updated_at = ? WHERE id = ?", &[&svc.ports.now(), id])?;
    }
    run(
        svc.db,
        "INSERT OR REPLACE INTO plan_closed_versions (project_id, title_key, closed_at) VALUES (?, ?, ?)",
        &[&project, &version.key, &svc.ports.now()],
    )?;
    Ok(json!({ "key": version.key, "milestones": open }))
}

pub(super) fn reopen(svc: &TaskService, project: &str, previous: &Value) -> Result<()> {
    for id in previous["milestones"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        run(svc.db, "UPDATE plan_milestones SET status = 'open', updated_at = ? WHERE id = ?", &[&svc.ports.now(), &id])?;
    }
    let key = previous["key"].as_str().unwrap_or_default();
    run(svc.db, "DELETE FROM plan_closed_versions WHERE project_id = ? AND title_key = ?", &[&project, &key])?;
    Ok(())
}

/// Moves the date of a version on its open milestones, answering the old ones.
pub(super) fn move_date(svc: &TaskService, project: &str, title: &str, to: &str) -> Result<Value> {
    let shaped = to.len() == 10 && to.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    if !shaped {
        return Err(TaskError::new("invalid_input", "to must be a date, YYYY-MM-DD"));
    }
    let version = find(svc, project, title)?;
    if version.milestones.is_empty() {
        set_loose_date(svc, project, &version.key, Some(to))?;
        return Ok(json!({ "loose": { "project": project, "key": version.key, "date": version.loose_date } }));
    }
    let mut before = Vec::new();
    for m in version.milestones.iter().filter(|m| m.open) {
        before.push(json!({ "id": m.id, "date": m.target_date }));
        run(svc.db, "UPDATE plan_milestones SET target_date = ?, updated_at = ? WHERE id = ?", &[&to, &svc.ports.now(), &m.id])?;
    }
    Ok(json!({ "dates": before }))
}

pub(super) fn set_loose_date(svc: &TaskService, project: &str, key: &str, date: Option<&str>) -> Result<()> {
    run(svc.db, "DELETE FROM plan_version_dates WHERE project_id = ? AND title_key = ?", &[&project, &key])?;
    if let Some(date) = date {
        run(svc.db, "INSERT INTO plan_version_dates (project_id, title_key, target_date) VALUES (?, ?, ?)", &[&project, &key, &date])?;
    }
    Ok(())
}

pub(super) fn restore_dates(svc: &TaskService, previous: &Value) -> Result<()> {
    if let Some(project) = previous["loose"]["project"].as_str() {
        return set_loose_date(svc, project, previous["loose"]["key"].as_str().unwrap_or_default(), previous["loose"]["date"].as_str());
    }
    for m in previous["dates"].as_array().into_iter().flatten() {
        run(svc.db, "UPDATE plan_milestones SET target_date = ? WHERE id = ?", &[&m["date"].as_str(), &m["id"].as_str()])?;
    }
    Ok(())
}

/// Proposes (or applies) one decision about a version, once per subject.
fn offer(svc: &TaskService, project: &str, kind: &str, value: Value, reason: String, apply: bool, published: &HashSet<String>) -> Result<Option<Decision>> {
    let subject = match kind {
        "close_version" => format!("close_version:{}", title_key(value["version"].as_str().unwrap_or_default())),
        _ => format!("move_date:{}:{}", title_key(value["version"].as_str().unwrap_or_default()), value["from"].as_str().unwrap_or_default()),
    };
    let prior = apply::last_of(svc, project, &subject)?;
    if prior.as_ref().is_some_and(|d| d.state != "proposed" && d.state != "stale") {
        return Ok(None);
    }
    // Already waiting for a decision, unchanged: not news.
    if !apply && prior.is_some_and(|d| d.state == "proposed" && d.value == value) {
        return Ok(None);
    }
    let id = apply::propose(svc, project, None, kind, &value, &reason)?;
    if apply {
        return apply::accept(svc, project, &id, None, TRIAGE_AUTHOR, published).map(Some);
    }
    decision(svc, project, &id).map(Some)
}

pub(super) fn settle(svc: &TaskService, project: &str, published: &HashSet<String>) -> Result<Vec<Decision>> {
    let modes = svc.triage_modes(project)?;
    let words = Words::of(svc, project)?;
    let now = ms_of(&svc.ports.now()).unwrap_or(0);
    let mut out = Vec::new();
    for version in facts::open_versions(svc, project)? {
        let (total, done, open) = progress(svc, &version)?;
        let name = version.title.clone();
        let finished = every_card_published(svc, &version, published)?;
        if !finished {
            // A card was added or reopened: the version is not finished after all.
            run(
                svc.db,
                "UPDATE triage_decisions SET state = 'stale' WHERE project_id = ? AND subject = ? AND state = 'proposed'",
                &[&project, &format!("close_version:{}", version.key)],
            )?;
        }
        if finished && modes.close_version != Mode::Off {
            let reason = words.pick(format!("Tutte le {total} card sono pubblicate."), format!("All {total} cards are published.")); // allow-italian: proposal text
            let value = json!({ "version": name, "cards": total });
            out.extend(offer(svc, project, "close_version", value, reason, modes.close_version == Mode::Apply, published)?);
            continue;
        }
        // The date: only one already given, and only when the forecast says later.
        let dated = version.milestones.iter().filter(|m| m.open).filter_map(|m| m.target_date.clone()).max();
        let Some(from) = dated.or_else(|| version.loose_date.clone()) else { continue };
        if open == 0 || modes.move_date == Mode::Off {
            continue;
        }
        let Some(eta) = eta90_of(&facts::closures(svc, &done)?, open, now) else { continue };
        let to = topics_server_core::js::iso_time(eta)[..10].to_string();
        if to <= from.chars().take(10).collect::<String>() {
            continue;
        }
        let reason = words.pick(
            format!("Al passo di questi giorni le {open} card aperte chiudono entro il {to}."), // allow-italian: proposal text
            format!("At the pace of these days the {open} open cards are closed by {to}."),
        );
        let value = json!({ "version": name, "from": from, "to": to });
        out.extend(offer(svc, project, "move_date", value, reason, modes.move_date == Mode::Apply, published)?);
    }
    Ok(out)
}
