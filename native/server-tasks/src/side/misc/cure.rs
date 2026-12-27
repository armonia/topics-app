//! `services/card-cure-project.ts`: a fault card is born on the project that can
//! cure it, one per fault. Cards about a broken CI job were opened on whatever
//! board the reporter stood on, one per runner, with neither code nor access.
//! Here, for a card opened by automation: the board is the project whose repo
//! holds the cure; the same fault on another runner is one cause, so one card;
//! an open card of that cause on another board is moved.
//!
//! The cause is stored in `fingerprint` as `ci-fault:<board>:<signature>`, with
//! `?` as board when nothing said where the cure lives. Each runner that reported
//! is kept in `task_fault_reporters`, so one recovery does not close it for all.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{params, OptionalExtension};

use super::dedupe::{is_automation_creator, reopen_recurring, repeated_request_note, AutomationCardRequest, GateEnv};
use crate::api::*;
use crate::pure::board_base::project_id_for_path;

const PREFIX: &str = "ci-fault";
const UNKNOWN_BOARD: &str = "?";
const ORPHAN_JOB: &str = "orphan-job";
const ORPHAN_KEY_SQL: &str = "%-maint-ci-orfano-%";
const OPEN: &str = "t.archived = 0 AND t.status != 'done' AND t.parent_task_id IS NULL";

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("static pattern")
}

/// The maintainer loop keys this fault once per runner, these two prefixes only.
static ORPHAN_KEY: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(guasto|fault)-maint-ci-orfano-."));
/// A machine name ends in a number ("box-2"); `runner <name>` covers the others.
static RUNNER_NAMES: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?-u:\b)runner\s+(?:#?[A-Za-z0-9_-]*[0-9][A-Za-z0-9_-]*|[a-z0-9]+(?:-[a-z0-9]+)+)|(?-u:\b)[a-z]+(?:-[a-z0-9]+)*-[0-9]+(?-u:\b)"));
static RUNNER_OR_CI: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(ci|runners?)(?-u:\b)"));
static FAILURE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"orfan|orphan|stuck|appes|blocc|fail|fall|rott|ross|(?-u:\b)red(?-u:\b)|broken|hang|timeout|crash|pien|full|offline"));
static STOP_WORDS: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(runners?|sul|sulla|su|nel|on|in|the|il|la)(?-u:\b)"));
static NOT_WORD: LazyLock<Regex> = LazyLock::new(|| pattern(r"[^\p{L}\p{N}]+"));
static JOBS: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)jobs?(?-u:\b)"));
static ALIVE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(vivo|alive|worker)(?-u:\b)"));
static CLOSED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(chiuso|closed)(?-u:\b)"));
static WORKFLOW: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.github/workflows/[A-Za-z0-9_.-]+\.ya?ml"));

/// A job nobody owns any more, also when worded as "alive here, closed on GitHub".
fn is_orphaned_job(t: &str) -> bool {
    JOBS.is_match(t) && (t.contains("orfan") || t.contains("orphan") || (ALIVE.is_match(t) && CLOSED.is_match(t)))
}

/// The part of a CI fault that does not depend on which runner hit it; `None`
/// when neither the title nor the cause key says it is such a fault.
pub fn ci_fault_signature(title: &str, fingerprint: Option<&str>) -> Option<String> {
    let t = title.to_lowercase();
    let key = fingerprint.unwrap_or("").trim();
    if ORPHAN_KEY.is_match(key) {
        return Some(ORPHAN_JOB.into());
    }
    if !RUNNER_OR_CI.is_match(&t) {
        return None;
    }
    // A card with a key of its own that talks about orphaned jobs is the work on the cure.
    if is_orphaned_job(&t) {
        return key.is_empty().then(|| ORPHAN_JOB.into());
    }
    if !FAILURE.is_match(&t) || (!t.contains("runner") && !RUNNER_NAMES.is_match(&t)) {
        return None;
    }
    let words = RUNNER_NAMES.replace_all(&t, " ");
    let words = STOP_WORDS.replace_all(&words, " ");
    let words = NOT_WORD.replace_all(&words, " ");
    let words = words.trim();
    (!words.is_empty()).then(|| words.split_whitespace().collect::<Vec<_>>().join("-").chars().take(80).collect())
}

struct CureProject {
    board_id: String,
    path: String,
}

/// No registry: the card stays where it was opened.
fn registered_projects(svc: &TaskService) -> Vec<CureProject> {
    let paths = svc.db.prepare("SELECT path FROM projects WHERE archived = 0").and_then(|mut q| q.query_map([], |r| r.get::<_, String>(0))?.collect::<std::result::Result<Vec<_>, _>>());
    paths
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            let path = p.trim_end_matches('/').to_string();
            CureProject { board_id: project_id_for_path(&path), path }
        })
        .collect()
}

/// The only board of a list: two answers are no answer.
fn single<'a>(projects: impl Iterator<Item = &'a CureProject>) -> Option<String> {
    let ids: BTreeSet<&str> = projects.map(|p| p.board_id.as_str()).collect();
    (ids.len() == 1).then(|| ids.into_iter().next().map(str::to_string)).flatten()
}

fn folder_name(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// `owner/name`, a repo URL or a bare project folder name, to its board.
fn board_of_repo(projects: &[CureProject], repo: &str) -> Option<String> {
    let repo = repo.trim().trim_end_matches('/');
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    let name = repo.rsplit(['/', ':']).next()?.to_lowercase();
    if name.is_empty() {
        return None;
    }
    single(projects.iter().filter(|p| folder_name(&p.path) == name))
}

/// What the report itself says about where the cure is: a project name, else a
/// workflow file only one project has.
fn board_named_by_report(projects: &[CureProject], report: &str) -> Option<String> {
    // Runner names go first: "casa-ci-2" must not read as a project called "casa".
    let text = report.to_lowercase();
    let prose = RUNNER_NAMES.replace_all(&text, " ");
    let named: Vec<&CureProject> = projects
        .iter()
        .filter(|p| {
            let name = folder_name(&p.path);
            name.len() >= 3 && Regex::new(&format!("(^|[^a-z0-9-]){}($|[^a-z0-9-])", regex::escape(&name))).is_ok_and(|r| r.is_match(&prose))
        })
        .collect();
    if !named.is_empty() {
        return single(named.into_iter());
    }
    let workflow = WORKFLOW.find(report)?.as_str();
    single(projects.iter().filter(|p| Path::new(&p.path).join(workflow).exists()))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CureRequest {
    /// The board the card would be born on without this rule.
    pub project_id: String,
    pub text: String,
    pub description: Option<String>,
    pub cure_repo: Option<String>,
    pub created_by: String,
    pub fingerprint: Option<String>,
    pub allow_duplicate: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CurePlacement {
    /// `answer_id` is the id this reporter already holds for the card.
    #[serde(rename_all = "camelCase")]
    Merged {
        task: Box<Task>,
        answer_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        moved_from: Option<String>,
    },
    /// `pending`: a fault whose cure is not named yet, settled when the description arrives.
    #[serde(rename_all = "camelCase")]
    Place {
        project_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
        pending: bool,
    },
}

fn reporter_key(fingerprint: Option<&str>) -> Option<String> {
    let key = fingerprint.unwrap_or("").trim();
    ORPHAN_KEY.is_match(key).then(|| key.chars().take(200).collect())
}

/// Remembers that this runner reported the card; one that fails again is no longer recovered.
pub fn record_reporter(svc: &TaskService, task_id: &str, born_id: &str, fingerprint: Option<&str>) -> Result<()> {
    let Some(key) = reporter_key(fingerprint) else { return Ok(()) };
    svc.db.execute(
        "INSERT INTO task_fault_reporters (task_id, born_id, reporter_key) VALUES (?1, ?2, ?3) ON CONFLICT(task_id, reporter_key) DO UPDATE SET recovered = 0",
        params![task_id, born_id, key],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
struct OpenCard {
    id: String,
    project_id: String,
    fingerprint: String,
    text: String,
    description: Option<String>,
}

/// The open card that already says this fault, if any.
fn find_home(svc: &TaskService, projects: &[CureProject], signature: &str, cure: Option<&str>, project_id: &str, exclude: Option<&str>) -> Result<Option<OpenCard>> {
    // Cards opened before this rule still carry the per-runner key: they join too.
    let per_runner = (signature == ORPHAN_JOB).then_some(ORPHAN_KEY_SQL);
    let sql = format!(
        "SELECT t.id, t.project_id, t.fingerprint, t.text, t.description FROM tasks t WHERE (t.fingerprint LIKE ?1 OR t.fingerprint LIKE ?2) AND {OPEN} ORDER BY t.created_at ASC"
    );
    let rows = svc
        .db
        .prepare(&sql)?
        .query_map(params![format!("{PREFIX}:%:{signature}"), per_runner], |r| {
            Ok(OpenCard { id: r.get(0)?, project_id: r.get(1)?, fingerprint: r.get(2)?, text: r.get(3)?, description: r.get(4)? })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let open: Vec<(OpenCard, String)> = rows
        .into_iter()
        .filter(|row| exclude != Some(row.id.as_str()))
        .filter_map(|row| {
            if let Some(rest) = row.fingerprint.strip_prefix(&format!("{PREFIX}:")) {
                let theirs = rest.strip_suffix(&format!(":{signature}")).unwrap_or(rest).to_string();
                return Some((row, theirs));
            }
            // A per-runner card with no description is still waiting for it.
            let described = row.description.as_deref().is_some_and(|d| !d.trim().is_empty());
            if !ORPHAN_KEY.is_match(&row.fingerprint) || !described {
                return None;
            }
            let report = format!("{}\n{}", row.text, row.description.as_deref().unwrap_or(""));
            let theirs = board_named_by_report(projects, &report).unwrap_or_else(|| UNKNOWN_BOARD.into());
            Some((row, theirs))
        })
        .collect();
    // The same words about two repos are two faults: a card joins only if its
    // cure is this one or unknown. A report that names no cure also joins the
    // only card there is.
    let twin = open.iter().find(|(row, theirs)| theirs == UNKNOWN_BOARD || cure.map_or(row.project_id == project_id, |cure| theirs == cure));
    if let Some((row, _)) = twin {
        return Ok(Some(row.clone()));
    }
    let boards: BTreeSet<&str> = open.iter().map(|(row, _)| row.project_id.as_str()).collect();
    Ok((cure.is_none() && boards.len() == 1).then(|| open.first().map(|(row, _)| row.clone())).flatten())
}

fn card(svc: &TaskService, id: &str) -> Result<Task> {
    svc.get(id, None)?.map(|d| d.task).ok_or_else(|| TaskError::new("not_found", "task not found"))
}

/// Stamps the cause on a card and takes it to the cure's board, unless an agent holds it there.
fn move_to_cure(svc: &TaskService, id: &str, project_id: &str, cure: &str, signature: &str) -> Result<(Task, Option<String>)> {
    svc.db.execute("UPDATE tasks SET fingerprint = ?1 WHERE id = ?2", params![format!("{PREFIX}:{cure}:{signature}"), id])?;
    if project_id != cure {
        match svc.move_to_project(id, cure, None) {
            Ok(task) => return Ok((task, Some(project_id.to_string()))),
            // A live agent holds it: the report still joins it, the next one moves it.
            Err(error) => eprintln!("[cure-project] {id} not moved to {cure}: {}", error.message),
        }
    }
    Ok((card(svc, id)?, None))
}

fn note_report(svc: &TaskService, task: &Task, text: &str, description: Option<&str>, by: &str) -> Result<()> {
    svc.add_comment(&AddCommentArgs {
        task_id: task.id.clone(),
        author: "system".into(),
        kind: Some("service".into()),
        quiet: Some(true),
        project_id: Some(task.project_id.clone()),
        content: repeated_request_note(text, description, by),
        ..Default::default()
    })?;
    Ok(())
}

/// Where an automated card goes.
pub fn place_cure_card(svc: &TaskService, req: &CureRequest, env: &GateEnv) -> Result<CurePlacement> {
    let place = |project_id: String, fingerprint: Option<String>, pending| CurePlacement::Place { project_id, fingerprint, pending };
    let stay = || place(req.project_id.clone(), None, false);
    if !is_automation_creator(Some(&req.created_by)) || env.gate_off() {
        return Ok(stay());
    }
    let report = |task: &Task| note_report(svc, task, &req.text, req.description.as_deref(), &req.created_by);

    // The same runner again: it already has its card, whatever that card is keyed by now.
    let key = reporter_key(req.fingerprint.as_deref());
    if let Some(key) = key.as_deref().filter(|_| !req.allow_duplicate) {
        let sql = format!("SELECT r.task_id, r.born_id FROM task_fault_reporters r JOIN tasks t ON t.id = r.task_id WHERE r.reporter_key = ?1 AND {OPEN}");
        let known: Option<(String, String)> = svc.db.query_row(&sql, [key], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        if let Some((task_id, born_id)) = known {
            record_reporter(svc, &task_id, &born_id, Some(key))?;
            let task = card(svc, &task_id)?;
            report(&task)?;
            return Ok(CurePlacement::Merged { task: Box::new(task), answer_id: born_id, moved_from: None });
        }
    }

    let projects = registered_projects(svc);
    let declared = req.cure_repo.as_deref().and_then(|repo| board_of_repo(&projects, repo));
    let signature = ci_fault_signature(&req.text, req.fingerprint.as_deref());
    // A monitored cause already knows its board and its twin. Not the orphaned
    // job: its key names the runner, so one fault is many keys.
    let monitored = req.created_by.starts_with("cron:") && !req.fingerprint.as_deref().unwrap_or("").trim().is_empty();
    let Some(signature) = signature.filter(|s| !monitored || s == ORPHAN_JOB) else {
        return Ok(declared.map_or_else(stay, |board| place(board, None, false)));
    };

    let report_text = format!("{}\n{}", req.text, req.description.as_deref().unwrap_or(""));
    let cure = declared.or_else(|| board_named_by_report(&projects, &report_text));
    // Nothing tells this fault from the same one on another repo: no merge, no new key.
    if cure.is_none() && req.description.as_deref().is_none_or(|d| d.trim().is_empty()) {
        return Ok(place(req.project_id.clone(), None, true));
    }
    let target = cure.clone().unwrap_or_else(|| req.project_id.clone());
    let fingerprint = format!("{PREFIX}:{}:{signature}", cure.as_deref().unwrap_or(UNKNOWN_BOARD));
    if req.allow_duplicate {
        return Ok(place(target, Some(fingerprint), false));
    }
    let Some(home) = find_home(svc, &projects, &signature, cure.as_deref(), &req.project_id, None)? else {
        return Ok(place(target, Some(fingerprint), false));
    };

    // A card still under its runner key keeps that runner before the key is replaced.
    record_reporter(svc, &home.id, &home.id, Some(&home.fingerprint))?;
    let (task, moved_from) = match &cure {
        Some(cure) => move_to_cure(svc, &home.id, &home.project_id, cure, &signature)?,
        None => (card(svc, &home.id)?, None),
    };
    record_reporter(svc, &home.id, &home.id, req.fingerprint.as_deref())?;
    report(&task)?;
    Ok(CurePlacement::Merged { task: Box::new(task), answer_id: home.id, moved_from })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Absorbed {
    pub id: String,
    pub project_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettledCard {
    pub task: Task,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<String>,
    /// The newborn card that went into `task` and left the board.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub absorbed: Option<Absorbed>,
}

/// The description of a fault card has arrived: if it names the cure, the card
/// goes there, or into the card that already says this fault.
pub fn settle_cure_card(svc: &TaskService, task_id: &str, env: &GateEnv, now_ms: i64) -> Result<Option<SettledCard>> {
    if env.gate_off() {
        return Ok(None);
    }
    let sql = format!("SELECT t.id, t.project_id, t.fingerprint, t.text, t.description, t.created_by, t.assigned_topic_id FROM tasks t WHERE t.id = ?1 AND {OPEN}");
    type Row = (String, String, Option<String>, String, Option<String>, Option<String>, Option<String>);
    let row: Option<Row> = svc.db.query_row(&sql, [task_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))).optional()?;
    let Some((id, project_id, fingerprint, text, description, created_by, assigned)) = row else { return Ok(None) };
    let description = description.filter(|d| !d.trim().is_empty());
    let (Some(description), Some(by)) = (description, created_by.filter(|c| is_automation_creator(Some(c)))) else { return Ok(None) };
    // Only a card nobody has placed yet: its runner key, or no key at all.
    let fingerprint = fingerprint.filter(|f| !f.is_empty());
    if fingerprint.as_deref().is_some_and(|f| !ORPHAN_KEY.is_match(f)) {
        return Ok(None);
    }
    let Some(signature) = ci_fault_signature(&text, fingerprint.as_deref()) else { return Ok(None) };
    let projects = registered_projects(svc);
    let Some(cure) = board_named_by_report(&projects, &format!("{text}\n{description}")) else { return Ok(None) };

    let cause = format!("{PREFIX}:{cure}:{signature}");
    // A card somebody is working on stays: it is never folded away.
    let assigned = assigned.is_some_and(|a| !a.is_empty());
    let open = if assigned { None } else { find_home(svc, &projects, &signature, Some(&cure), &project_id, Some(&id))? };
    let window_days = env.recurrence_window_days();
    let closed = if open.is_some() || assigned || window_days <= 0.0 {
        None
    } else {
        svc.find_closed_twin(&cure, &cause, now_ms - (window_days * 86_400_000.0) as i64, true)?
    };
    if open.is_none() && closed.is_none() {
        record_reporter(svc, &id, &id, fingerprint.as_deref())?;
        let (task, moved_from) = move_to_cure(svc, &id, &project_id, &cure, &signature)?;
        return Ok(Some(SettledCard { task, moved_from, absorbed: None }));
    }

    let (task, moved_from) = match (open, closed) {
        (Some(open), _) => {
            record_reporter(svc, &open.id, &open.id, Some(&open.fingerprint))?;
            let settled = move_to_cure(svc, &open.id, &open.project_id, &cure, &signature)?;
            note_report(svc, &settled.0, &text, Some(&description), &by)?;
            settled
        }
        (None, Some(closed)) => {
            // The fault came back after its card closed: that card reopens, with a new round of reporters.
            svc.db.execute("DELETE FROM task_fault_reporters WHERE task_id = ?1", [&closed.id])?;
            let request = AutomationCardRequest { project_id: cure.clone(), created_by: by.clone(), description: Some(description.clone()), ..Default::default() };
            (reopen_recurring(svc, &closed, &request, &text)?, None)
        }
        (None, None) => return Ok(None),
    };
    record_reporter(svc, &task.id, &id, fingerprint.as_deref())?;
    svc.archive(&id, Some(&project_id), &[])?;
    Ok(Some(SettledCard { task, moved_from, absorbed: Some(Absorbed { id, project_id }) }))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultTarget {
    pub task_id: String,
    pub project_id: String,
}

/// The card an automated caller means by `task_id`: the one that absorbed it, on
/// the board it is on now.
pub fn fault_card_target(svc: &TaskService, task_id: &str) -> Result<Option<FaultTarget>> {
    let sql = format!(
        "SELECT t.id, t.project_id FROM tasks t WHERE t.id = COALESCE(
           (SELECT task_id FROM task_fault_reporters WHERE born_id = ?1 AND task_id != born_id), ?1)
         AND (t.fingerprint LIKE '{PREFIX}:%' OR EXISTS (SELECT 1 FROM task_fault_reporters r WHERE r.task_id = t.id))"
    );
    Ok(svc.db.query_row(&sql, [task_id], |r| Ok(FaultTarget { task_id: r.get(0)?, project_id: r.get(1)? })).optional()?)
}

/// Other runners still report this card: one's facts must not replace the card's.
pub fn has_several_reporters(svc: &TaskService, task_id: &str) -> Result<bool> {
    let n: i64 = svc.db.query_row("SELECT COUNT(*) FROM task_fault_reporters WHERE task_id = ?1", [task_id], |r| r.get(0))?;
    Ok(n > 1)
}

/// An automated `done` on a fault card is one runner recovering: true while
/// another still fails, so the card stays open.
pub fn hold_automated_close(svc: &TaskService, task_id: &str, project_id: &str, born_id: &str) -> Result<bool> {
    svc.db.execute(
        "UPDATE task_fault_reporters SET recovered = 1 WHERE rowid = (SELECT rowid FROM task_fault_reporters WHERE task_id = ?1 AND born_id = ?2 AND recovered = 0 LIMIT 1)",
        params![task_id, born_id],
    )?;
    let failing = svc
        .db
        .prepare("SELECT reporter_key FROM task_fault_reporters WHERE task_id = ?1 AND recovered = 0")?
        .query_map([task_id], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if failing.is_empty() {
        return Ok(false);
    }
    svc.add_comment(&AddCommentArgs {
        task_id: task_id.into(),
        author: "system".into(),
        kind: Some("service".into()),
        quiet: Some(true),
        once: Some(true),
        project_id: Some(project_id.into()),
        content: format!("La card resta aperta: un segnalatore è rientrato, mancano ancora {}.", failing.join(", ")), // allow-italian: note on the card
        ..Default::default()
    })?;
    Ok(true)
}

#[cfg(test)]
mod tests;
