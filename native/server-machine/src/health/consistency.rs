//! `server/system/consistency.ts` and `consistency-read.ts`: what disagrees
//! between projects, sidebar pins, notifications and the rework notes.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use topics_server_shared::services::red_bounce::RED_BOUNCE_NOTE;
use topics_server_shared::services::rework_notes::{
    DELIVERY_STOPPED_NOTE, HEAVY_FOUND_LATE_NOTE, MERGED_GATE_RED_NOTE, REALIGN_FAILED_NOTE, SERVER_RESTART_NOTE,
};

use crate::time;

const REWORK_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
/// Sent-back notes in the window above which the rework is a problem.
pub const REWORK_ALERT_THRESHOLD: i64 = 15;

/// `(id, the words the note opens with, label)`.
const REWORK_CAUSES: [(&str, &str, &str); 6] = [
    ("server-restart", SERVER_RESTART_NOTE, "a server restart"),
    ("realign-failed", REALIGN_FAILED_NOTE, "a failed merge of main"),
    ("gate-red-after-merge", MERGED_GATE_RED_NOTE, "a red gate after merging main"),
    ("heavy-found-late", HEAVY_FOUND_LATE_NOTE, "a heavy task found after it started"),
    ("checks-red", RED_BOUNCE_NOTE, "red checks"),
    ("delivery-stopped", DELIVERY_STOPPED_NOTE, "a delivery stopped by the automatic checks"),
];

pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub archived: bool,
}

#[derive(Debug, PartialEq)]
pub struct ProjectIssue {
    /// `duplicate-path`, `duplicate-name`, `pin-orphan` or `pin-archived`.
    pub kind: &'static str,
    pub label: String,
    pub reference: String,
}

pub struct Rework {
    pub total: i64,
    pub threshold: i64,
    pub top_id: &'static str,
    pub top_label: &'static str,
}

#[derive(Default)]
pub struct Consistency {
    pub project_issues: Vec<ProjectIssue>,
    pub ghost_topics: Vec<String>,
    pub stale_reviews: Vec<String>,
    pub rework: Option<Rework>,
}

fn trim_slashes(path: &str) -> &str {
    path.trim_end_matches('/')
}

pub fn project_issues(projects: &[Project], pins: &[String]) -> Vec<ProjectIssue> {
    let mut issues = Vec::new();
    let (mut paths, mut names) = (HashSet::new(), HashSet::new());
    for p in projects.iter().filter(|p| !p.archived) {
        let issue = |kind| ProjectIssue { kind, label: p.name.clone(), reference: p.id.clone() };
        if !paths.insert(trim_slashes(&p.path).to_lowercase()) {
            issues.push(issue("duplicate-path"));
        }
        if !names.insert(p.name.to_lowercase()) {
            issues.push(issue("duplicate-name"));
        }
    }
    for pin in pins {
        let Some(path) = pin.strip_prefix("project:").map(trim_slashes) else { continue };
        // A project made again on the path of an archived one: the pin is the live one's.
        let mut same = projects.iter().filter(|p| trim_slashes(&p.path) == path);
        let project = same.clone().find(|p| !p.archived).or_else(|| same.next_back());
        match project {
            None => issues.push(ProjectIssue { kind: "pin-orphan", label: path.to_string(), reference: pin.clone() }),
            Some(p) if p.archived => issues.push(ProjectIssue { kind: "pin-archived", label: p.name.clone(), reference: pin.clone() }),
            Some(_) => {}
        }
    }
    issues
}

/// `None` while the total stays within the threshold. `counts` in the order of the causes.
pub fn rework_summary(counts: [i64; 6], threshold: i64) -> Option<Rework> {
    let total: i64 = counts.iter().sum();
    if total <= threshold {
        return None;
    }
    let mut top = 0;
    for (at, count) in counts.iter().enumerate() {
        if *count > counts[top] {
            top = at;
        }
    }
    let (top_id, _, top_label) = REWORK_CAUSES[top];
    Some(Rework { total, threshold, top_id, top_label })
}

fn strings(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([], |r| r.get(0))?;
    rows.collect()
}

fn pinned_items(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let row: Option<Option<String>> = db.query_row("SELECT value FROM ui_state WHERE key = 'sidebar-state'", [], |r| r.get(0)).optional()?;
    let state: Option<Value> = row.flatten().and_then(|text| serde_json::from_str(&text).ok());
    let pins = state.as_ref().and_then(|s| s.get("pinnedItems")).and_then(Value::as_array);
    Ok(pins.into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect())
}

pub fn read(db: &Connection, now_ms: i64) -> rusqlite::Result<Consistency> {
    let projects = {
        let mut statement = db.prepare("SELECT id, name, path, archived FROM projects")?;
        let rows = statement.query_map([], |r| {
            Ok(Project { id: r.get(0)?, name: r.get(1)?, path: r.get(2)?, archived: r.get::<_, Option<i64>>(3)? != Some(0) })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let review_targets = strings(db, "SELECT target_id FROM notification_log WHERE seen_at IS NULL AND kind = 'task-review' AND target_id IS NOT NULL")?;
    let project_issues = project_issues(&projects, &pinned_items(db)?);
    // `unseenSnapshot` catches its own failure and answers no key at all.
    let unseen = strings(db, "SELECT DISTINCT COALESCE(group_key, id) AS k FROM notification_log WHERE seen_at IS NULL").unwrap_or_else(|error| {
        eprintln!("[notification-log] unseen snapshot failed: {error}");
        Vec::new()
    });
    let topics: HashSet<String> = strings(db, "SELECT id FROM topics")?.into_iter().collect();
    let in_review: HashSet<String> = strings(db, "SELECT id FROM tasks WHERE status = 'review' AND archived = 0")?.into_iter().collect();
    let since = time::iso(now_ms - REWORK_WINDOW_MS).unwrap_or_default();
    let mut counts = [0i64; 6];
    for (count, (_, prefix, _)) in counts.iter_mut().zip(REWORK_CAUSES) {
        // `substr` and not LIKE: exact and case-sensitive.
        *count = db.query_row(
            "SELECT COUNT(*) FROM task_comments WHERE created_at > ? AND substr(content, 1, ?) = ?",
            rusqlite::params![since, prefix.chars().count() as i64, prefix],
            |r| r.get(0),
        )?;
    }
    Ok(Consistency {
        project_issues,
        ghost_topics: unseen.into_iter().filter(|k| k.strip_prefix("topic:").is_some_and(|id| !topics.contains(id))).collect(),
        stale_reviews: review_targets.into_iter().filter(|id| !in_review.contains(id)).collect(),
        rework: rework_summary(counts, REWORK_ALERT_THRESHOLD),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(id: &str, name: &str, path: &str, archived: bool) -> Project {
        Project { id: id.into(), name: name.into(), path: path.into(), archived }
    }

    #[test]
    fn duplicates_and_pins() {
        let projects = [project("1", "One", "/w/a", false), project("2", "one", "/w/A/", false), project("3", "Old", "/w/old", true), project("4", "Older", "/w/a", true)];
        let pins = ["project:/w/a/".to_string(), "project:/w/old".into(), "project:/w/none".into(), "topic:x".into()];
        let found: Vec<(&str, String)> = project_issues(&projects, &pins).into_iter().map(|i| (i.kind, i.reference)).collect();
        assert_eq!(
            found,
            [("duplicate-path", "2".to_string()), ("duplicate-name", "2".into()), ("pin-archived", "project:/w/old".into()), ("pin-orphan", "project:/w/none".into())]
        );
    }

    #[test]
    fn rework_above_the_threshold_names_the_first_largest_cause() {
        assert!(rework_summary([15, 0, 0, 0, 0, 0], 15).is_none());
        let found = rework_summary([0, 8, 0, 0, 8, 0], 15).map(|r| (r.total, r.top_id));
        assert_eq!(found, Some((16, "realign-failed")));
    }
}
