//! How many cards reach `done` on their own (KANBAN-AUTONOMY-01): the totals of
//! one board, read from the history of each card the dispatcher sent off
//! (`server/services/card-autonomy.ts`).
//!
//! A card counts once: with a person, else unattributed, else with a chat or
//! agent, else on its own. A person is a signature from the interface, a guest,
//! or a chat turn carrying a person and the send key of a client.

use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result};
use serde::Serialize;

use crate::pure::board_base::parse_status_event;
use crate::pure::comment_author::{agent_author, canonical_agent_author, AGENT_AUTHOR, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID};
use crate::pure::js_text::{head, trim};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Actor {
    Person,
    Chat,
    Engine,
    Unattributed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub total: u32,
    pub no_person: u32,
    pub alone: u32,
    pub alone_no_review: u32,
    pub alone_clock_review: u32,
    pub chat: u32,
    pub person: u32,
    pub unattributed: u32,
}

// Openings of the notes the board writes: stored text, matched as written.
const AUTO_LAND_NOTE: &str = "Atterrata da sola"; // allow-italian: note the board writes
const MERGED_NOTE: &str = "Mergiato su main"; // allow-italian: note the board writes
const LAND_QUEUED_NOTE: &str = "Land accodato"; // allow-italian: note the board writes
const LAND_FAILED: &str = "Land NON riuscito"; // allow-italian: note the board writes
const OPENING_CHARS: usize = 200;
const PREFIX_CHARS: usize = 100;

static CLOCK_REVIEW: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("(?i)ripasso a orario|revisione a orario").ok()); // allow-italian: words of the clock review
static CONFLICT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("(?i)conflitto").ok()); // allow-italian: word of the board's notes
static ENDS_IN_WORD: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]$").ok());
static STARTS_IN_WORD: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}]").ok());

/// The rows a machine wrote, told by their blocks (`MACHINE_ROW_SQL`).
const MACHINE_ROW_KINDS: [&str; 11] =
    ["goal-nudge", "hook-nudge", "goal-stop", "dispatched-envelope", "machine-stop", "background-notice", "process-exit", "subagent-result", "scheduled-job", "card-born", "request-audit"];

fn found(re: &LazyLock<Option<Regex>>, text: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(text))
}

/// Who signed a row, seen from a card whose own sessions are `own`.
fn actor_of(author: Option<&str>, origin: Option<&str>, own: &HashSet<String>, known: &HashSet<String>) -> Actor {
    let a = trim(author.unwrap_or(""));
    // `user` is also what a script gets through the API: only the interface's mark proves a person.
    match a {
        "user" if origin == Some("interface") => return Actor::Person,
        "user" => return Actor::Unattributed,
        "system" | "dispatcher" | "verifier" => return Actor::Engine,
        _ if a.starts_with("guest:") => return Actor::Person,
        _ => {}
    }
    let Some(agent) = canonical_agent_author(Some(a)) else { return Actor::Unattributed };
    if agent == agent_author(Some(UNKNOWN_AGENT_ID)) || agent == agent_author(Some(UNIDENTIFIED_AGENT_ID)) {
        return Actor::Unattributed;
    }
    let id = agent.split_once(':').map_or("", |(_, id)| id);
    match id {
        _ if own.contains(id) => Actor::Engine,
        _ if id == "coordinator" || id == "session" || known.contains(id) => Actor::Chat,
        // An id this database cannot place, e.g. a session on another machine.
        _ => Actor::Unattributed,
    }
}

struct Task {
    id: String,
    completed_at: String,
    assigned_topic_id: Option<String>,
    done_actor: Option<String>,
    land_intent: Option<String>,
}

#[derive(Default)]
struct Comment {
    author: Option<String>,
    kind: Option<String>,
    content: String,
    created_at: String,
    origin: Option<String>,
}

struct Has {
    attempts: bool,
    approvals: bool,
    messages: bool,
    relayed: Vec<String>,
}

/// What somebody outside the engine (or the engine, on a conflict) did to a card.
#[derive(Default)]
struct Steps {
    all: Vec<(Class, Actor)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Approval,
    ManualClose,
    SentBack,
    Other,
}

impl Steps {
    fn add(&mut self, class: Class, actor: Actor) {
        self.all.push((class, actor));
    }
}

fn class_of_transition(from: &str, to: &str) -> Class {
    match (from, to) {
        ("review", "done") => Class::Approval,
        (_, "done") => Class::ManualClose,
        ("review", _) => Class::SentBack,
        _ => Class::Other,
    }
}

/// A node delivers signing a bare `agent`: on a delivery that is the card's own agent.
fn is_bare_agent_delivery(c: &Comment, step: Option<(&str, &str)>) -> bool {
    trim(c.author.as_deref().unwrap_or("")) == AGENT_AUTHOR && (c.kind.as_deref() == Some("delivery") || step == Some(("in_progress", "review")))
}

fn own_topics(db: &Connection, task: &Task, comments: &[Comment], has_attempts: bool) -> Result<HashSet<String>> {
    let mut own: HashSet<String> = task.assigned_topic_id.iter().filter(|t| !t.is_empty()).cloned().collect();
    if has_attempts {
        let mut query = db.prepare_cached("SELECT topic_id FROM task_attempts WHERE task_id = ? AND topic_id IS NOT NULL")?;
        for topic in query.query_map([&task.id], |r| r.get::<_, String>(0))? {
            own.insert(topic?);
        }
    }
    // Only the card's own agent delivers it: earlier sessions are found here.
    for c in comments.iter().filter(|c| c.kind.as_deref() == Some("delivery")) {
        if let Some((_, id)) = canonical_agent_author(c.author.as_deref()).as_deref().and_then(|a| a.split_once(':')) {
            own.insert(id.to_string());
        }
    }
    Ok(own)
}

fn straight_quotes(text: &str) -> String {
    text.replace('’', "'")
}

/// Whether `text` opens with `prefix` as whole words.
fn opens_with(text: &str, prefix: &str) -> bool {
    let (t, p) = (straight_quotes(text), straight_quotes(prefix));
    let Some(rest) = t.strip_prefix(&p) else { return false };
    !found(&ENDS_IN_WORD, &p) || !found(&STARTS_IN_WORD, rest)
}

/// The `relayedTurnOpenings` setting: one prefix per line.
fn relayed_openings(db: &Connection) -> Result<Vec<String>> {
    let column = db.query_row("SELECT 1 FROM pragma_table_info('app_settings') WHERE name = 'relayed_turn_openings'", [], |_| Ok(())).optional()?;
    if column.is_none() {
        return Ok(Vec::new());
    }
    let raw = db.query_row("SELECT relayed_turn_openings FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).optional()?;
    Ok(raw.flatten().unwrap_or_default().split('\n').map(|l| head(trim(l), PREFIX_CHARS)).filter(|l| !l.is_empty()).collect())
}

/// Person and chat turns typed into the card's own sessions while it was open.
fn session_steps(db: &Connection, own: &HashSet<String>, since: &str, until: &str, relayed: &[String], steps: &mut Steps) -> Result<()> {
    let marks = MACHINE_ROW_KINDS.map(|k| format!("m.blocks LIKE '%\"kind\":\"{k}\"%'")).join(" OR ");
    let sql = format!(
        "SELECT m.author_person_id, m.client_message_id, substr(m.content, 1, {OPENING_CHARS}),
           CASE WHEN (typeof(m.blocks) = 'text' AND ({marks})) THEN 'machine'
                WHEN typeof(m.blocks) = 'text' AND m.blocks LIKE '%\"kind\":\"agent-message\"%' THEN 'chat'
                ELSE 'plain' END
         FROM messages m JOIN topics t ON t.session_key = m.session_key
         WHERE t.id = ? AND m.role = 'user' AND m.timestamp > ? AND m.timestamp <= ?"
    );
    let mut query = db.prepare_cached(&sql)?;
    for topic in own {
        let rows = query.query_map(params![topic, since, until], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?))
        })?;
        for row in rows {
            let (person, send_key, opening, mark) = row?;
            let actor = match mark.as_str() {
                "machine" => continue,
                "chat" => Actor::Chat,
                // Automations post on a person's behalf: without the agent mark, only the
                // installation can name their openings.
                _ => {
                    let opening = opening.unwrap_or_default();
                    let opening = opening.trim_start();
                    let signed = [&person, &send_key].iter().all(|v| v.as_deref().is_some_and(|v| !v.is_empty()));
                    if signed && !relayed.iter().any(|p| opens_with(opening, p)) {
                        Actor::Person
                    } else {
                        Actor::Unattributed
                    }
                }
            };
            steps.add(Class::Other, actor);
        }
    }
    Ok(())
}

/// `(outcome, was the clock review on it)` of one card.
fn analyze(db: &Connection, task: &Task, comments: &[Comment], departed: Option<&str>, known: &HashSet<String>, has: &Has) -> Result<(Actor, bool)> {
    let own = own_topics(db, task, comments, has.attempts)?;
    let since = departed.unwrap_or("");
    let mut steps = Steps::default();
    let (mut transitions, mut clock_review, mut auto_landed, mut merged, mut land_failed, mut person_left_review) = (0, false, false, false, false, false);
    // A land queued again after a failed one; `true` once the auto-land's note shows it was the engine's.
    let mut retry: Option<bool> = None;
    let close_retry = |retry: &mut Option<bool>, steps: &mut Steps| {
        if let Some(auto) = retry.take() {
            steps.add(Class::Other, if auto { Actor::Engine } else { Actor::Unattributed });
        }
    };

    for c in comments {
        let signed = || actor_of(c.author.as_deref(), c.origin.as_deref(), &own, known);
        if c.kind.as_deref() == Some("status") {
            let Some(ev) = parse_status_event(&c.content) else { continue };
            let actor = if is_bare_agent_delivery(c, Some((&ev.from, &ev.to))) { Actor::Engine } else { signed() };
            transitions += 1;
            let reason = ev.reason.as_deref().unwrap_or("");
            clock_review |= found(&CLOCK_REVIEW, reason);
            merged |= reason.starts_with("landed:");
            person_left_review |= c.author.as_deref() == Some("user") && ev.from == "review";
            if c.created_at.as_str() <= since {
                continue;
            }
            if found(&CONFLICT, reason) {
                steps.add(Class::Other, actor);
            }
            if actor != Actor::Engine {
                steps.add(class_of_transition(&ev.from, &ev.to), actor);
            }
            continue;
        }
        if is_bare_agent_delivery(c, None) {
            continue;
        }
        let actor = signed();
        if actor != Actor::Engine {
            if c.created_at.as_str() > since {
                steps.add(Class::Other, actor);
            }
            continue;
        }
        // The card's own agent may quote any of these words: only the board's notes are facts.
        if canonical_agent_author(c.author.as_deref()).is_some() {
            continue;
        }
        clock_review |= found(&CLOCK_REVIEW, &c.content);
        if c.content.starts_with(AUTO_LAND_NOTE) {
            auto_landed = true;
            if let Some(auto) = retry.as_mut() {
                *auto = true;
            }
        }
        merged |= c.content.starts_with(MERGED_NOTE);
        if c.content.contains(LAND_FAILED) {
            close_retry(&mut retry, &mut steps);
            land_failed = true;
        } else if c.content.starts_with(LAND_QUEUED_NOTE) && land_failed {
            // Every land writes this note when queued: only one after a failure is a merge run again.
            close_retry(&mut retry, &mut steps);
            land_failed = false;
            if c.created_at.as_str() > since {
                retry = Some(false);
            }
        }
        if c.created_at.as_str() > since && found(&CONFLICT, &c.content) {
            steps.add(Class::Other, Actor::Engine);
        }
    }
    close_retry(&mut retry, &mut steps);

    if has.approvals {
        let mut query = db.prepare_cached("SELECT status, reviewed_by FROM approvals WHERE task_id = ? AND status IN ('approved','rejected') AND reviewed_by IS NOT NULL")?;
        for row in query.query_map([&task.id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (status, by) = row?;
            // An approval row has no origin: a `user` one is read from the status row it wrote.
            if by == "user" && person_left_review {
                continue;
            }
            let actor = actor_of(Some(&by), None, &own, known);
            let class = if status == "approved" { Class::Approval } else { Class::SentBack };
            // An unsigned verdict already read from its status row is the same step.
            if actor == Actor::Unattributed && steps.all.contains(&(class, actor)) {
                continue;
            }
            if actor != Actor::Engine {
                steps.add(class, actor);
            }
        }
    }
    if has.messages {
        session_steps(db, &own, since, &task.completed_at, &has.relayed, &mut steps)?;
    }

    // A close already listed, signed or not, is not listed a second time.
    if !steps.all.iter().any(|(class, _)| matches!(class, Class::Approval | Class::ManualClose)) {
        // `done_actor = 'human'` is the permission a caller had, API scripts included: it names no
        // person. Code on main that nobody asked for says as little.
        let landed_by_nobody = merged && !auto_landed && !clock_review && task.land_intent.as_deref() != Some("auto");
        if task.done_actor.as_deref() == Some("human") || landed_by_nobody {
            steps.add(Class::Approval, Actor::Unattributed);
        }
    }
    // With no history at all there is nothing to prove the card ran alone.
    if transitions == 0 {
        steps.add(Class::ManualClose, Actor::Unattributed);
    }

    let outcome = [Actor::Person, Actor::Unattributed, Actor::Chat]
        .into_iter()
        .find(|actor| steps.all.iter().any(|(_, a)| a == actor))
        .unwrap_or(Actor::Engine);
    Ok((outcome, clock_review))
}

fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name], |_| Ok(())).optional()?.is_some())
}

/// The totals of the cards of `project_id` closed in `[from, to)`.
pub fn board_totals(db: &Connection, project_id: &str, from: &str, to: &str) -> Result<Tally> {
    let has = Has {
        attempts: table_exists(db, "task_attempts")?,
        approvals: table_exists(db, "approvals")?,
        messages: table_exists(db, "messages")? && table_exists(db, "topics")?,
        relayed: relayed_openings(db)?,
    };
    let known: HashSet<String> = if table_exists(db, "topics")? {
        db.prepare("SELECT id FROM topics")?.query_map([], |r| r.get(0))?.collect::<Result<_>>()?
    } else {
        HashSet::new()
    };
    let mut query = db.prepare(
        "SELECT id, completed_at, parent_task_id, assigned_topic_id, done_actor, dispatch_attempts, land_intent
         FROM tasks WHERE status = 'done' AND completed_at >= ?1 AND completed_at < ?2 AND project_id = ?3 ORDER BY completed_at",
    )?;
    let closed = query.query_map(params![from, to, project_id], |r| {
        let task = Task { id: r.get(0)?, completed_at: r.get(1)?, assigned_topic_id: r.get(3)?, done_actor: r.get(4)?, land_intent: r.get(6)? };
        Ok((task, r.get::<_, Option<String>>(2)?, r.get::<_, Option<i64>>(5)?))
    })?;
    let mut thread = db.prepare("SELECT author, kind, content, created_at, origin FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid")?;

    let mut tally = Tally::default();
    let mut seen = BTreeSet::new();
    for row in closed {
        let (task, parent, attempts) = row?;
        if parent.is_some_and(|p| !p.is_empty()) || !seen.insert(task.id.clone()) {
            continue;
        }
        let comments: Vec<Comment> = thread
            .query_map([&task.id], |r| {
                Ok(Comment { author: r.get(0)?, kind: r.get(1)?, content: r.get::<_, Option<String>>(2)?.unwrap_or_default(), created_at: r.get(3)?, origin: r.get(4)? })
            })?
            .collect::<Result<_>>()?;
        // Departure = the first time the dispatcher moved it to work.
        let departed = comments
            .iter()
            .find(|c| c.kind.as_deref() == Some("status") && c.author.as_deref() == Some("dispatcher") && c.content.starts_with("todo→in_progress"))
            .map(|c| c.created_at.as_str());
        if departed.is_none() && attempts.unwrap_or(0) == 0 {
            continue;
        }
        let (outcome, clock_review) = analyze(db, &task, &comments, departed, &known, &has)?;
        tally.total += 1;
        match outcome {
            Actor::Engine => {
                tally.alone += 1;
                tally.no_person += 1;
                if clock_review {
                    tally.alone_clock_review += 1;
                } else {
                    tally.alone_no_review += 1;
                }
            }
            Actor::Chat => {
                tally.chat += 1;
                tally.no_person += 1;
            }
            Actor::Person => tally.person += 1,
            Actor::Unattributed => tally.unattributed += 1,
        }
    }
    Ok(tally)
}
