//! `/api/project-links` (`server/routes/project-links.ts` with
//! `services/project-links.ts`): the scheduled jobs and the chat channels that
//! sit under no project yet, each with the project its own name or folder says,
//! and the writes a person's yes, no or undo makes. Reading never links.
//!
//! A one-time job is a card to come, not an automation, and a card job already
//! has its board: neither is listed. Private chats stay out as well.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use topics_server_metering::schedule::jobs::{JobsError, JobsService};
use topics_server_shared::services::project_store::{self, ProjectPatch};
use topics_server_shared::shared::project_links::{ProjectLinkKind, ProjectLinkRef, ProjectLinkSubject, ProjectLinksOutcome};
use topics_server_shared::shared::project_suggest::{command_paths, suggest_project, ProjectSuggestion, SuggestProject};

use crate::{js, quota, rows, visibility, Reply};

const CACHE: Duration = Duration::from_secs(60);
const MAX_REFS: usize = 1000;

/// What this route asks of the scheduled jobs.
pub trait LinkJobs {
    fn list(&self, db: &Connection) -> Result<Value, JobsError>;
    fn get(&self, db: &Connection, id: &str) -> Result<Value, JobsError>;
    fn place(&self, db: &Connection, id: &str, project_id: Option<&str>) -> Result<(), JobsError>;
}

impl LinkJobs for JobsService {
    fn list(&self, db: &Connection) -> Result<Value, JobsError> {
        JobsService::list(self, db, None)
    }
    fn get(&self, db: &Connection, id: &str) -> Result<Value, JobsError> {
        JobsService::get(self, db, id)
    }
    fn place(&self, db: &Connection, id: &str, project_id: Option<&str>) -> Result<(), JobsError> {
        let input = Map::from_iter([("projectId".to_owned(), json!(project_id))]);
        self.update(db, id, &input).map(drop)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct GroupChat {
    pub chat: String,
    pub title: String,
    pub service: String,
}

/// The group chats the channel service answers in, by their own last title
/// (never a thread's). No database: none.
pub fn read_group_chats(path: &Path) -> Vec<GroupChat> {
    if !path.exists() {
        return Vec::new();
    }
    let read = || -> rusqlite::Result<Vec<GroupChat>> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut statement = db.prepare(
            "SELECT chat, channel, json_extract(meta, '$.chat_title') AS title FROM turns WHERE id IN (
               SELECT max(id) FROM turns WHERE chat_type = 'group' AND (thread IS NULL OR thread = '') AND json_extract(meta, '$.chat_title') <> '' GROUP BY chat)
             ORDER BY title",
        )?;
        let found = statement
            .query_map([], |r| {
                let text = |i: usize| -> rusqlite::Result<String> {
                    let value = js::value(r.get_ref(i)?);
                    Ok(value.as_str().map(str::to_owned).unwrap_or_else(|| if value.is_null() { String::new() } else { value.to_string() }))
                };
                // «discord:second» is the second account of the same service.
                let service = text(1)?.split(':').next().unwrap_or("").to_owned();
                Ok(GroupChat { chat: text(0)?, title: text(2)?, service })
            })?
            .collect();
        found
    };
    read().unwrap_or_else(|error| {
        eprintln!("[project-links] channel service not readable: {error}");
        Vec::new()
    })
}

/// The group chats, read at most once a minute. An empty list is not kept: a
/// service connected a moment ago shows up at once.
#[derive(Default)]
pub struct GroupChatsCache(Mutex<Option<(Instant, PathBuf, Vec<GroupChat>)>>);

impl GroupChatsCache {
    pub fn read(&self, path: &Path) -> Vec<GroupChat> {
        let mut kept = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        match kept.as_ref() {
            Some((at, from, list)) if !list.is_empty() && from == path && at.elapsed() <= CACHE => list.clone(),
            _ => {
                let list = read_group_chats(path);
                *kept = Some((Instant::now(), path.to_path_buf(), list.clone()));
                list
            }
        }
    }
}

/// What the host reads for this route.
pub struct Sources<'a> {
    pub jobs: &'a dyn LinkJobs,
    pub group_chats: &'a dyn Fn() -> Vec<GroupChat>,
    /// The agents of this installation: their names say who, not where.
    pub agent_names: Vec<String>,
}

pub struct Asked<'a> {
    pub method: &'a str,
    pub device_id: Option<&'a str>,
    pub body: &'a [u8],
    /// The interface's mark and no agent credential (`resolveRequestSigner`).
    pub is_person: &'a dyn Fn() -> bool,
}

pub struct Answered {
    pub reply: Reply,
    /// The project rows that changed, for `project:updated`.
    pub updated: Vec<Value>,
}

type Failure = String;

fn said(error: impl std::fmt::Display) -> Failure {
    error.to_string()
}

fn only(reply: Reply) -> Answered {
    Answered { reply, updated: Vec::new() }
}

/// `None`: not a method of this route.
pub fn handle(db: &Connection, sources: &Sources, asked: &Asked) -> Option<Answered> {
    let answer = match asked.method {
        "GET" => list(db, sources, asked.device_id),
        "POST" => answer(db, sources, asked),
        _ => return None,
    };
    Some(answer.unwrap_or_else(|error| {
        eprintln!("[project-links] {}: {error}", asked.method);
        only(Reply::error(500, "Internal Server Error"))
    }))
}

fn active_projects(db: &Connection) -> Result<Vec<Value>, Failure> {
    rows::projects(db, "SELECT * FROM projects WHERE archived = 0 ORDER BY updated_at DESC", &[]).map_err(said)
}

/// The projects the asker sees: nothing else is offered or accepted.
fn visible_projects(db: &Connection, device: Option<&str>) -> Result<Vec<Value>, Failure> {
    let viewer = visibility::viewer(db, device).map_err(said)?;
    let mut projects = active_projects(db)?;
    projects.retain(|p| viewer.sees(p));
    Ok(projects)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn chats_of(project: &Value) -> Vec<String> {
    project["channelChats"].as_array().into_iter().flatten().filter_map(|c| c.as_str().map(str::to_owned)).collect()
}

fn is_placeable(job: &Value) -> bool {
    !js::truthy(&job["projectId"]) && !js::truthy(&job["shadow"]) && job["schedule"]["kind"] != "at" && job["action"]["kind"] != "card"
}

fn who_names(db: &Connection, agents: &[String]) -> Result<Vec<String>, Failure> {
    let mut statement = db.prepare("SELECT display_name FROM people WHERE revoked_at IS NULL").map_err(said)?;
    let people = statement
        .query_map([], |r| Ok(r.get::<_, Option<String>>(0)?.unwrap_or_default()))
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(said)?;
    let firsts: Vec<String> = people.iter().map(|name| name.split(' ').next().unwrap_or("").to_owned()).collect();
    Ok([agents.to_vec(), people, firsts].concat())
}

fn subjects(db: &Connection, sources: &Sources, projects: &[Value]) -> Result<Vec<ProjectLinkSubject>, Failure> {
    let who = who_names(db, &sources.agent_names)?;
    let mut statement = db.prepare("SELECT kind, subject_id, project_id FROM project_link_refusals").map_err(said)?;
    let refused: HashSet<(String, String, String)> = statement
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .and_then(|rows| rows.collect())
        .map_err(said)?;
    let candidates: Vec<SuggestProject> = projects
        .iter()
        .map(|p| SuggestProject { id: text(p, "id").into(), name: text(p, "name").into(), path: text(p, "path").into() })
        .collect();
    let propose = |kind: ProjectLinkKind, id: &str, name: &str, paths: &[String]| -> Option<ProjectSuggestion> {
        suggest_project(name, paths, &candidates, &who)
            .filter(|found| !refused.contains(&(kind.as_str().to_owned(), id.to_owned(), found.project_id.clone())))
    };
    let linked: HashSet<String> = active_projects(db)?.iter().flat_map(|p| chats_of(p)).collect();
    let jobs = sources.jobs.list(db).map_err(|e| e.message)?;
    let mut out = Vec::new();
    for job in jobs.as_array().into_iter().flatten().filter(|job| is_placeable(job)) {
        let action = &job["action"];
        let paths = if action["kind"] == "command" {
            let argv: Vec<String> = action["argv"].as_array().into_iter().flatten().filter_map(|w| w.as_str().map(str::to_owned)).collect();
            command_paths(&argv, action["cwd"].as_str())
        } else {
            Vec::new()
        };
        let (id, name) = (text(job, "id"), text(job, "name"));
        out.push(ProjectLinkSubject {
            kind: ProjectLinkKind::Job,
            id: id.into(),
            name: name.into(),
            service: None,
            enabled: js::truthy(&job["enabled"]),
            // An agent's chat with no agent of its own runs in the project's folder: the person is told before saying yes.
            moves_run: action["kind"] == "agent" && !js::truthy(&action["agentId"]),
            suggestion: propose(ProjectLinkKind::Job, id, name, &paths),
        });
    }
    for chat in (sources.group_chats)().into_iter().filter(|c| !linked.contains(&c.chat)) {
        let suggestion = propose(ProjectLinkKind::Channel, &chat.chat, &chat.title, &[]);
        out.push(ProjectLinkSubject {
            kind: ProjectLinkKind::Channel,
            id: chat.chat,
            name: chat.title,
            service: Some(chat.service),
            enabled: true,
            moves_run: false,
            suggestion,
        });
    }
    Ok(out)
}

fn list(db: &Connection, sources: &Sources, device: Option<&str>) -> Result<Answered, Failure> {
    let projects = visible_projects(db, device)?;
    let subjects = subjects(db, sources, &projects)?;
    let names: Vec<Value> = projects.iter().map(|p| json!({ "id": p["id"], "name": p["name"] })).collect();
    Ok(only(Reply::ok(json!({ "projects": names, "subjects": subjects }))))
}

fn refs_of(value: Option<&Value>) -> Option<Vec<ProjectLinkRef>> {
    let Some(value) = value else { return Some(Vec::new()) };
    let list = value.as_array().filter(|l| l.len() <= MAX_REFS)?;
    list.iter()
        .map(|entry| {
            let field = |key: &str| entry.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
            Some(ProjectLinkRef { kind: ProjectLinkKind::parse(entry.get("kind")?.as_str()?)?, id: field("id")?, project_id: field("projectId")? })
        })
        .collect()
}

fn live_job(db: &Connection, jobs: &dyn LinkJobs, id: &str) -> Result<Option<Value>, Failure> {
    match jobs.get(db, id) {
        Ok(job) => Ok(Some(job)),
        // A refusal is a job that is gone; anything else threw.
        Err(error) if error.status != 500 => Ok(None),
        Err(error) => Err(error.message),
    }
}

fn channels_of(db: &Connection, project_id: &str) -> Result<Vec<String>, Failure> {
    Ok(project_store::get(db, project_id).map_err(said)?.map(|p| p.channel_chats).unwrap_or_default())
}

fn set_channels(db: &Connection, project_id: &str, chats: Vec<String>) -> Result<(), Failure> {
    let patch = ProjectPatch { channel_chats: Some(chats), ..Default::default() };
    project_store::update(db, project_id, &patch).map(drop).map_err(said)
}

/// `false` when there is nothing to link any more: the subject is gone or somebody placed it meanwhile.
fn link(db: &Connection, sources: &Sources, wanted: &ProjectLinkRef, project: &Value) -> Result<bool, Failure> {
    if wanted.kind == ProjectLinkKind::Job {
        let Some(_) = live_job(db, sources.jobs, &wanted.id)?.filter(is_placeable) else { return Ok(false) };
        sources.jobs.place(db, &wanted.id, Some(&quota::project_id(text(project, "path")))).map_err(|e| e.message)?;
        return Ok(true);
    }
    let mut chats = channels_of(db, text(project, "id"))?;
    if !(sources.group_chats)().iter().any(|c| c.chat == wanted.id) || chats.contains(&wanted.id) {
        return Ok(false);
    }
    chats.push(wanted.id.clone());
    set_channels(db, text(project, "id"), chats)?;
    Ok(true)
}

/// Takes back a yes. A job moved elsewhere since then stays where it is, and an
/// earlier no on the same pair stays a no.
fn undo(db: &Connection, sources: &Sources, wanted: &ProjectLinkRef, project: &Value) -> Result<(), Failure> {
    if wanted.kind == ProjectLinkKind::Job {
        let here = quota::project_id(text(project, "path"));
        if live_job(db, sources.jobs, &wanted.id)?.is_some_and(|job| job["projectId"] == here.as_str()) {
            sources.jobs.place(db, &wanted.id, None).map_err(|e| e.message)?;
        }
        return Ok(());
    }
    let chats = channels_of(db, text(project, "id"))?;
    if chats.contains(&wanted.id) {
        set_channels(db, text(project, "id"), chats.into_iter().filter(|c| *c != wanted.id).collect())?;
    }
    Ok(())
}

fn answer(db: &Connection, sources: &Sources, asked: &Asked) -> Result<Answered, Failure> {
    let projects = visible_projects(db, asked.device_id)?;
    // Anything that is not a plain object reads as `{}` (`readJsonObject`).
    let body: Value = serde_json::from_slice(asked.body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(asked.body)).unwrap_or(Value::Null);
    // The interface's mark and no agent credential, as for the approval of a card. It is a header, not a proof of the
    // person: no signature is asked, because the choice can be taken back.
    if !(asked.is_person)() {
        return Ok(only(Reply::json(403, json!({ "error": "Only the person places a job or a channel, from the app." }))));
    }
    let of = |key: &str| refs_of(body.as_object().and_then(|b| b.get(key)));
    let (Some(links), Some(refuse), Some(undone), Some(reconsider)) = (of("link"), of("refuse"), of("undo"), of("reconsider")) else {
        return Ok(only(Reply::json(400, json!({ "error": "link, refuse, undo and reconsider are lists of { kind, id, projectId }." }))));
    };
    let by_id = |id: &str| projects.iter().find(|p| p["id"] == id);
    let mut outcome = ProjectLinksOutcome::default();
    let mut touched: Vec<String> = Vec::new();
    let mut touch = |id: &str| {
        if !touched.iter().any(|t| t == id) {
            touched.push(id.to_owned());
        }
    };
    let transaction = db.unchecked_transaction().map_err(said)?;
    for wanted in links {
        match by_id(&wanted.project_id) {
            Some(project) if link(db, sources, &wanted, project)? => {
                if wanted.kind == ProjectLinkKind::Channel {
                    touch(&wanted.project_id);
                }
                outcome.linked.push(wanted);
            }
            _ => outcome.skipped.push(wanted),
        }
    }
    for wanted in refuse.iter().filter(|r| by_id(&r.project_id).is_some()) {
        db.execute(
            "INSERT OR IGNORE INTO project_link_refusals (kind, subject_id, project_id, created_at) VALUES (?, ?, ?, ?)",
            params![wanted.kind.as_str(), wanted.id, wanted.project_id, js::now_iso()],
        )
        .map_err(said)?;
    }
    for wanted in reconsider.iter().filter(|r| by_id(&r.project_id).is_some()) {
        db.execute(
            "DELETE FROM project_link_refusals WHERE kind = ? AND subject_id = ? AND project_id = ?",
            params![wanted.kind.as_str(), wanted.id, wanted.project_id],
        )
        .map_err(said)?;
    }
    for wanted in &undone {
        let Some(project) = by_id(&wanted.project_id) else { continue };
        undo(db, sources, wanted, project)?;
        if wanted.kind == ProjectLinkKind::Channel {
            touch(&wanted.project_id);
        }
    }
    transaction.commit().map_err(said)?;
    let mut updated = Vec::new();
    for id in touched {
        updated.extend(rows::projects(db, "SELECT * FROM projects WHERE id = ?", &[&id]).map_err(said)?);
    }
    Ok(Answered { reply: Reply::ok(json!(outcome)), updated })
}

#[cfg(test)]
#[path = "project_links_tests.rs"]
mod tests;
