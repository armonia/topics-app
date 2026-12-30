//! `server/services/machine-agents.ts`: what runs on each machine, the `agents`
//! of every row of `GET /api/machines/overview`.
//!
//! Nothing is stored: every state is derived from the board rows plus the open
//! chat turns. A card with no machine, or on a row of `machines` with no
//! `base_url`, is this computer's. The states of a card (first match wins):
//! stuck (plan limit), waiting (a person is asked), review, working, idle
//! (counted, never listed), queued. A chat is counted while its turn is open,
//! or as waiting while it is parked on a question; the session of a card is the
//! card, never a chat.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{self, params_from_iter, Connection};
use topics_server_fleet::machine::agent_title::short_title;
use topics_server_prompt::service::PromptService;
use topics_server_shared::ports::{BoardQuestions, QuestionBlocks};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::services::agent_census::topic_session_key;
use topics_server_shared::services::app_settings::{read_app_settings, resolve_owner_names};
use topics_server_shared::services::daemon_state::date_parse;
use topics_server_shared::shared::project_label::project_label;
use topics_server_shared::shared::provider_hold::is_plan_wait_reason;
use topics_server_shared::shared::waits_on_person::wait_on_person;
use topics_server_system_around::integrations::parked_asks::{ParkedAsks, PARKED_ASK_HOLD_MS};
use topics_server_system_around::integrations::ports::AskDecoder;
use topics_server_system_around::product::js;
use topics_server_system_around::product::ports::ProjectIds;
use topics_server_system_around::product::projects::{build_project_names, load_registered_projects, locale_compare};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;

use super::ports::not_wired;
use crate::wire::tasks::review_waits::ReviewWaits;
use crate::App;

const MAX_AGENT_ITEMS: usize = 12;
/// A review left alone this long is counted but not listed.
const STALE_REVIEW_MS: f64 = 7.0 * 24.0 * 3_600_000.0;
const NO_PROJECT: &str = "Senza progetto";
const PARKED_TTL_MS: i64 = 10_000;

/// What the Bun caller hands to `readMachineAgents`.
pub struct Input {
    /// `(id, has a base url)`.
    pub machines: Vec<(String, bool)>,
    pub local_id: Option<String>,
    /// Chats with a turn open now: session key and the epoch ms it began.
    pub open_chats: Vec<(String, Option<f64>)>,
    /// Chats whose last message is an unanswered question.
    pub parked_chats: Vec<String>,
    pub now: i64,
    /// `None`: the `ownerNames` setting.
    pub owner_names: Option<Vec<String>>,
    /// What the board answers for its cards in review; the row is judged for the others.
    pub review_waits: ReviewWaits,
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    Waiting,
    Working,
    Chat,
    Stuck,
    Review,
    Queued,
}

impl State {
    fn name(self) -> &'static str {
        match self {
            State::Waiting => "waiting",
            State::Working => "working",
            State::Chat => "chat",
            State::Stuck => "stuck",
            State::Review => "review",
            State::Queued => "queued",
        }
    }
}

struct Item {
    title: String,
    project: String,
    state: State,
    since: Option<f64>,
}

#[derive(Default)]
struct Agents {
    working: u64,
    waiting: u64,
    review: u64,
    stuck: u64,
    queued: u64,
    idle: u64,
    chats: u64,
    /// In the order the projects first appeared.
    projects: Vec<(String, u64)>,
    items: Vec<Item>,
}

impl Agents {
    /// `None` is `idle`: counted, never listed.
    fn add(&mut self, state: Option<State>, project: &str, item: Option<Item>) {
        let count = match state {
            None => &mut self.idle,
            Some(State::Working) => &mut self.working,
            Some(State::Waiting) => &mut self.waiting,
            Some(State::Review) => &mut self.review,
            Some(State::Stuck) => &mut self.stuck,
            Some(State::Queued) => &mut self.queued,
            Some(State::Chat) => &mut self.chats,
        };
        *count += 1;
        match self.projects.iter_mut().find(|p| p.0 == project) {
            Some(p) => p.1 += 1,
            None => self.projects.push((project.to_string(), 1)),
        }
        self.items.extend(item);
    }

    fn json(mut self) -> Value {
        let at = |i: &Item| i.since.unwrap_or(0.0);
        self.items.sort_by(|x, y| (x.state as u8).cmp(&(y.state as u8)).then_with(|| at(y).total_cmp(&at(x))));
        self.items.truncate(MAX_AGENT_ITEMS);
        self.projects.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| locale_compare(&x.0, &y.0)));
        let by_project: Vec<Value> = self.projects.iter().map(|(project, count)| json!({ "project": project, "count": count })).collect();
        let items: Vec<Value> = self
            .items
            .iter()
            .map(|i| json!({ "title": i.title, "project": i.project, "state": i.state.name(), "since": i.since.map(|s| s as i64) }))
            .collect();
        json!({
            "working": self.working, "waiting": self.waiting, "review": self.review, "stuck": self.stuck,
            "queued": self.queued, "idle": self.idle, "chats": self.chats, "byProject": by_project, "items": items,
        })
    }
}

/// `ms(iso)`: nothing for no date or an unreadable one.
fn ms(iso: Option<&str>) -> Option<f64> {
    iso.filter(|s| !s.is_empty()).map(date_parse).filter(|n| n.is_finite())
}

/// Comments are never read here, so there is never a pending question.
struct NoComments;

impl QuestionBlocks for NoComments {
    fn parse_question_block(&self, _text: &str) -> Option<(String, Vec<String>)> {
        None
    }
}

impl BoardQuestions for NoComments {
    fn pending_question_comment(&self, _comments: &[Value]) -> Option<String> {
        None
    }
}

struct Ids;

impl ProjectIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

struct Card {
    text: Option<String>,
    status: Option<String>,
    project_id: Option<String>,
    machine_id: Option<String>,
    dispatch_state: Option<String>,
    dispatch_error: Option<String>,
    human_ask: Option<String>,
    human_ask_class: Option<String>,
    stage: Option<String>,
    delivery_commit: Option<String>,
    ai_review_person_commit: Option<String>,
    ai_review_reminded_at: Option<String>,
    description_waits: Option<String>,
    in_progress_at: Option<String>,
    review_at: Option<String>,
    updated_at: Option<String>,
    created_by_topic_id: Option<String>,
    assigned_topic_id: Option<String>,
    id: Option<String>,
}

fn column(row: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<Option<String>> {
    Ok(match row.get::<_, Sql>(at)? {
        Sql::Text(s) => Some(s),
        Sql::Integer(n) => Some(n.to_string()),
        Sql::Real(n) => Some(n.to_string()),
        Sql::Null | Sql::Blob(_) => None,
    })
}

fn cards(db: &Connection) -> rusqlite::Result<Vec<Card>> {
    let mut query = db.prepare(
        "SELECT t.text, t.status, t.project_id, t.machine_id, t.dispatch_state, t.dispatch_error,
                t.human_ask, t.human_ask_class, t.stage, t.delivery_commit, t.ai_review_person_commit, t.ai_review_reminded_at,
                CASE WHEN t.description LIKE '%aspetta:%' THEN t.description END AS description_waits,
                t.in_progress_at, t.review_at, t.updated_at, t.created_by_topic_id, t.assigned_topic_id, t.id
           FROM tasks t
          WHERE t.archived = 0 AND t.status IN ('todo', 'in_progress', 'review')",
    )?;
    let found = query.query_map([], |r| {
        Ok(Card {
            text: column(r, 0)?,
            status: column(r, 1)?,
            project_id: column(r, 2)?,
            machine_id: column(r, 3)?,
            dispatch_state: column(r, 4)?,
            dispatch_error: column(r, 5)?,
            human_ask: column(r, 6)?,
            human_ask_class: column(r, 7)?,
            stage: column(r, 8)?,
            delivery_commit: column(r, 9)?,
            ai_review_person_commit: column(r, 10)?,
            ai_review_reminded_at: column(r, 11)?,
            description_waits: column(r, 12)?,
            in_progress_at: column(r, 13)?,
            review_at: column(r, 14)?,
            updated_at: column(r, 15)?,
            created_by_topic_id: column(r, 16)?,
            assigned_topic_id: column(r, 17)?,
            id: column(r, 18)?,
        })
    })?;
    found.collect()
}

fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

/// `(name, session_key, project_path, worktree project id)`.
type Topic = (Option<String>, Option<String>, Option<String>, Option<String>);

fn topics(db: &Connection, keys: &[&str]) -> rusqlite::Result<Vec<Topic>> {
    let marks = vec!["?"; keys.len()].join(",");
    let mut query = db.prepare(&format!(
        "SELECT tp.name, tp.session_key, tp.project_path, w.project_id AS worktree_project_id
           FROM topics tp LEFT JOIN worktrees w ON w.id = tp.worktree_id
          WHERE tp.archived = 0 AND tp.session_key IN ({marks})"
    ))?;
    let found = query.query_map(params_from_iter(keys), |r| Ok((column(r, 0)?, column(r, 1)?, column(r, 2)?, column(r, 3)?)))?;
    found.collect()
}

/// `readMachineAgents`: the agents of every machine, keyed by machine id.
pub fn read_machine_agents(db: &Connection, input: &Input) -> rusqlite::Result<HashMap<String, Value>> {
    let known: HashSet<&str> = input.machines.iter().map(|m| m.0.as_str()).collect();
    let as_local: HashSet<&str> = input.machines.iter().filter(|m| !m.1).map(|m| m.0.as_str()).collect();
    let local_id = input.local_id.as_deref();
    let mut by_machine: HashMap<String, Agents> = input.machines.iter().map(|m| (m.0.clone(), Agents::default())).collect();
    let open: HashMap<&str, Option<f64>> = input.open_chats.iter().map(|(k, at)| (k.as_str(), *at)).collect();

    let registered = load_registered_projects(db);
    let names = build_project_names(&registered, &[], &Ids);
    let name_by_board: HashMap<String, String> = names.order.iter().filter_map(|k| names.get(k).map(|e| (k.clone(), e.name.clone()))).collect();

    let owner_names = match &input.owner_names {
        Some(names) => names.clone(),
        None => read_app_settings(db).map(|s| resolve_owner_names(&s)).unwrap_or_default(),
    };
    let mut review_minutes: HashMap<String, i64> = HashMap::new();

    let rows = cards(db)?;
    let card_sessions: HashSet<String> = rows.iter().filter_map(|r| filled(&r.assigned_topic_id)).map(topic_session_key).collect();

    for r in &rows {
        let machine = match r.machine_id.as_deref() {
            None => local_id,
            Some(id) if as_local.contains(id) => local_id,
            Some(id) => Some(id).filter(|id| known.contains(id)),
        };
        let project = filled(&r.project_id).map_or_else(|| NO_PROJECT.to_string(), |id| project_label(id, &name_by_board));
        let title = short_title(r.text.as_deref().unwrap_or(""), "Card senza titolo");
        let status = r.status.as_deref().unwrap_or("");
        let dispatch = r.dispatch_state.as_deref();
        let minutes = if status == "review" {
            let project_id = r.project_id.clone().unwrap_or_default();
            *review_minutes.entry(project_id).or_insert_with_key(|id| read_workflow_rules(db, id).map_or(0, |w| w.scheduled_review_minutes))
        } else {
            0
        };
        let task = json!({
            "status": r.status, "stage": r.stage, "description": r.description_waits, "human_ask": r.human_ask,
            "human_ask_class": r.human_ask_class, "dispatch_state": r.dispatch_state, "dispatch_error": r.dispatch_error,
            "reviewAt": r.review_at, "lastPassAt": r.ai_review_reminded_at, "reviewIntervalMinutes": minutes,
            "reviewVerdictPerson": filled(&r.ai_review_person_commit).is_some() && r.ai_review_person_commit == r.delivery_commit,
        });
        let waits = match r.id.as_ref().and_then(|id| input.review_waits.get(id)) {
            Some(known) => known.clone(),
            None => wait_on_person(&task, &[], &owner_names, input.now, &NoComments).map(|w| w.reason.to_string()),
        };
        let asks = waits.is_some_and(|reason| reason != "review" && reason != "parked") || dispatch == Some("needs_input");

        let Some(target) = machine.filter(|m| !m.is_empty()).and_then(|m| by_machine.get_mut(m)) else { continue };
        let updated = r.updated_at.as_deref();
        let item = |state: State, since: Option<&str>| Some(Item { title: title.clone(), project: project.clone(), state, since: ms(since).or_else(|| ms(updated)) });

        if matches!(status, "todo" | "in_progress") && dispatch == Some("queued") && is_plan_wait_reason(r.dispatch_error.as_deref()) {
            target.add(Some(State::Stuck), &project, item(State::Stuck, updated));
        } else if status == "review" || (status == "in_progress" && asks) {
            let state = if asks { State::Waiting } else { State::Review };
            let since = r.review_at.as_deref().or(updated);
            let now = input.now as f64;
            let age = now - ms(since).unwrap_or(now);
            target.add(Some(state), &project, item(state, since).filter(|_| age <= STALE_REVIEW_MS));
        } else if status == "in_progress" {
            let live = matches!(dispatch, Some("starting" | "working"))
                || (dispatch.is_none() && filled(&r.created_by_topic_id).is_some_and(|t| open.contains_key(topic_session_key(t).as_str())));
            if live {
                target.add(Some(State::Working), &project, item(State::Working, r.in_progress_at.as_deref()));
            } else if dispatch.is_none() {
                target.add(None, &project, None);
            } else {
                target.add(Some(State::Queued), &project, item(State::Queued, updated));
            }
        } else {
            target.add(Some(State::Queued), &project, item(State::Queued, updated));
        }
    }

    // Chats: the native engine runs on this machine only.
    let mut seen = HashSet::new();
    let chat_keys: Vec<&str> = input
        .open_chats
        .iter()
        .map(|c| c.0.as_str())
        .chain(input.parked_chats.iter().map(String::as_str))
        .filter(|k| seen.insert(*k) && k.starts_with("topic:") && !card_sessions.contains(*k))
        .collect();
    let local = local_id.filter(|l| !l.is_empty());
    if let (false, Some(local)) = (chat_keys.is_empty(), local) {
        let found = topics(db, &chat_keys)?;
        let mut with_path: Vec<(String, String)> = registered
            .iter()
            .filter(|p| !p.get("archived").is_some_and(js::truthy))
            .filter_map(|p| {
                let path = p.get("path").and_then(Value::as_str).filter(|path| !path.is_empty())?;
                Some((p.get("id").map(js::string).unwrap_or_default(), path.trim_end_matches('/').to_string()))
            })
            .collect();
        with_path.sort_by_key(|p| std::cmp::Reverse(p.1.encode_utf16().count()));
        let label_of_row = |id: &str| names.get(id).map_or_else(|| NO_PROJECT.to_string(), |e| e.name.clone());
        let parked: HashSet<&str> = input.parked_chats.iter().map(String::as_str).collect();
        for (name, session_key, project_path, worktree_project) in found {
            let project = match filled(&worktree_project) {
                Some(id) => label_of_row(id),
                None => {
                    let path = project_path.as_deref().unwrap_or("");
                    let inside = |root: &str| path == root || path.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'));
                    let hit = with_path.iter().find(|p| !path.is_empty() && inside(&p.1));
                    hit.map_or_else(|| NO_PROJECT.to_string(), |p| label_of_row(&p.0))
                }
            };
            let title = short_title(name.as_deref().unwrap_or(""), "Chat senza titolo");
            let key = session_key.as_deref().unwrap_or("");
            let Some(target) = by_machine.get_mut(local) else { continue };
            // A chat with a turn open is working; one parked on a question waits for a person.
            let (state, since) = match open.get(key) {
                Some(since) => (State::Chat, *since),
                None if parked.contains(key) => (State::Waiting, None),
                None => continue,
            };
            target.add(Some(state), &project, Some(Item { title, project: project.clone(), state, since }));
        }
    }

    Ok(by_machine.into_iter().map(|(id, agents)| (id, agents.json())).collect())
}

/// The scan of the open questions and its last answer: tray windows share one.
#[derive(Default)]
pub struct ParkedMemory {
    scan: Mutex<ParkedScan>,
}

#[derive(Default)]
struct ParkedScan {
    asks: ParkedAsks,
    cached: Option<(i64, Vec<String>)>,
}

struct Decoder;

impl AskDecoder for Decoder {
    fn decode(&self, column: &Sql) -> Option<String> {
        topics_server_db::decode_col(column).ok().flatten()
    }
    fn waiting_since(&self, tool_calls: Option<&str>, blocks: Option<&str>, fallback: i64) -> Option<i64> {
        topics_server_chat_around::waiting_ask::waiting_ask_started_at(tool_calls, blocks, Some(fallback as f64), true).map(|at| at as i64)
    }
    fn wall_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
}

impl ParkedMemory {
    /// Blocking: call it inside a database read.
    pub fn chats(&self, db: &Connection, fast_path: &[String]) -> Vec<String> {
        let mut scan = self.scan.lock().unwrap_or_else(|p| p.into_inner());
        let now = topics_server_core::js::now_ms();
        if let Some((_, keys)) = scan.cached.as_ref().filter(|(at, _)| now - at < PARKED_TTL_MS) {
            return keys.clone();
        }
        let keys = scan.asks.chats_parked_on_question(db, &Decoder, now, PARKED_ASK_HOLD_MS, fast_path);
        scan.cached = Some((topics_server_core::js::now_ms(), keys.clone()));
        keys
    }
}

/// The open turns and the questions in memory, asked of their owners now.
pub fn live_chats(app: Option<&App>) -> (Vec<(String, Option<f64>)>, Vec<String>) {
    let ledger = app.and_then(|app| app.services.find::<Mutex<topics_server_chat::api::TurnLedger>>());
    let keys: Vec<String> = match ledger {
        Some(ledger) => ledger.lock().unwrap_or_else(|p| p.into_inner()).snapshot().open.into_iter().map(|s| s.session_key).collect(),
        None => {
            not_wired("server-chat::TurnLedger (no open chat in `agents`)");
            Vec::new()
        }
    };
    let prompt = app.and_then(|app| app.services.find::<PromptService>());
    if prompt.is_none() && !keys.is_empty() {
        not_wired("server-prompt::PromptService (the open chats have no `since`)");
    }
    let open = keys
        .into_iter()
        .map(|key| {
            let since = prompt.as_ref().and_then(|p| p.streams().is_streaming(&key).and_then(|s| ms(Some(&s.started_at))));
            (key, since)
        })
        .collect();
    let asked = match app.and_then(|app| app.services.find::<AskUserBridge>()) {
        Some(bridge) => bridge.pending_ask_keys(),
        None => {
            not_wired("server-shared::AskUserBridge::pending_ask_keys (parked chats come from the rows only)");
            Vec::new()
        }
    };
    (open, asked)
}

#[cfg(test)]
#[path = "agents_tests.rs"]
mod tests;
