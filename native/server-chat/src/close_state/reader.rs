//! The facts a close verdict is made of, read from the tables for every open
//! chat at once (`server/close-state/reader.ts`). Writes nothing.

use std::collections::{HashMap, HashSet};

use topics_server_core::rusqlite::{self, Connection, OptionalExtension, Row};

use super::phrase::{Reading, Said, TextRef};
use super::ruling::{Ruled, Ruling};
use super::tail::agent_spoke_last;
use super::verdict::{card_wait_key, pr_wait_key, CloseWait, Declaration, Pending, WaitKind};
use crate::external::util::{is_js_space, utf16_prefix};

#[derive(Debug, Clone)]
pub struct OpenTopic {
    pub id: String,
    pub name: String,
    pub session_key: String,
    /// The place of its last row: a tail read before it is stale.
    pub last_order: Option<f64>,
    /// Made by the board or as a sub-agent: whoever made it closes it.
    pub made_by: Option<String>,
    pub provider: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CardRow {
    pub id: String,
    pub text: String,
    pub status: String,
    pub opener: Option<String>,
    pub parent: Option<String>,
    pub topic_id: Option<String>,
    pub assigned_topic_id: Option<String>,
    /// Whoever works on it needs nothing from the chat that opened it (SQL `CARRIES_ITSELF`).
    pub carries_itself: bool,
    pub created_at: String,
}

/// The cards not finished, in the order they were read.
#[derive(Default)]
pub struct OpenCards {
    list: Vec<CardRow>,
    by_id: HashMap<String, usize>,
}

impl OpenCards {
    pub fn get(&self, id: &str) -> Option<&CardRow> {
        self.by_id.get(id).map(|at| &self.list[*at])
    }

    /// The wait keys of the cards that carry their own work.
    pub fn carried(&self) -> HashSet<String> {
        self.list.iter().filter(|c| c.carries_itself).map(|c| card_wait_key(&c.id)).collect()
    }

    /// The chats a card not finished runs in: the board closes those.
    pub fn chats(&self) -> HashMap<&str, &CardRow> {
        self.list.iter().flat_map(|c| [&c.topic_id, &c.assigned_topic_id].into_iter().flatten().filter(|t| !t.is_empty()).map(move |t| (t.as_str(), c))).collect()
    }
}

/// A wait the attention area reads (mail, scheduled jobs), by session key.
pub struct ExternalWait {
    pub session_key: String,
    pub id: String,
    pub kind: WaitKind,
    pub label: String,
}

/// `v.replace(/\s+/g, " ").trim().slice(0, max)`.
pub(super) fn one_line(text: &str, max: usize) -> String {
    let flat = text.split(is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    utf16_prefix(&flat, max).to_string()
}

pub fn read_open_topics(db: &Connection) -> rusqlite::Result<Vec<OpenTopic>> {
    let mut query = db.prepare_cached(
        "SELECT t.id, t.name, t.session_key, t.provider,
            (SELECT MAX(m.sort_order) FROM messages m WHERE m.session_key = t.session_key),
            (SELECT s.kind FROM system_chats s WHERE s.topic_id = t.id)
       FROM topics t WHERE t.archived = 0 AND t.id NOT IN (SELECT topic_id FROM global_orchestrator_sessions)",
    )?;
    let rows = query
        .query_map([], |r| {
            Ok(OpenTopic {
                id: r.get(0)?,
                name: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                session_key: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                provider: r.get(3)?,
                last_order: r.get(4)?,
                made_by: r.get(5)?,
            })
        })?
        .collect();
    rows
}

pub fn read_declarations(db: &Connection) -> rusqlite::Result<HashMap<String, Declaration>> {
    let mut query = db.prepare_cached("SELECT topic_id, state, reason, waits_json, declared_at, owner_ruling, owner_ruled_message, owner_asks, owner_ruled_said_at FROM chat_close_declarations")?;
    let rows = query
        .query_map([], |r| {
            let (ruling, asks) = (Ruling::stored(r.get::<_, Option<String>>(5)?.as_deref()), r.get(7)?);
            let said_at = r.get(8)?;
            let owner_ruled = r.get::<_, Option<String>>(6)?.map(|message| Ruled { message, said_at, ruling, asks });
            // An unreadable list waits for nothing it can name.
            let waits = serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default();
            Ok((r.get(0)?, Declaration { closable: r.get::<_, String>(1)? != "waiting", reason: r.get(2)?, waits, declared_at: r.get(4)?, owner_ruled }))
        })?
        .collect();
    rows
}

/// Queued, planned, at work or in review, saying what to do and how it is known to
/// be done: the card lives on its own. Without one of the two texts whoever works
/// on it has only the chat to ask; a failed dispatch is waiting for somebody.
const CARRIES_ITSELF: &str = "status IN ('todo', 'in_progress', 'review') AND COALESCE(dispatch_state, '') <> 'failed' \
    AND trim(COALESCE(description, ''), ' ' || char(9, 10, 13)) <> '' AND trim(COALESCE(bar, ''), ' ' || char(9, 10, 13)) <> ''";

fn card_columns() -> String {
    format!("id, text, status, COALESCE(origin_topic_id, created_by_topic_id), parent_task_id, topic_id, assigned_topic_id, created_at, ({CARRIES_ITSELF})")
}

fn card_of(r: &Row) -> rusqlite::Result<CardRow> {
    Ok(CardRow {
        id: r.get(0)?,
        text: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
        status: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        opener: r.get(3)?,
        parent: r.get(4)?,
        topic_id: r.get(5)?,
        assigned_topic_id: r.get(6)?,
        created_at: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
        carries_itself: r.get::<_, Option<bool>>(8)?.unwrap_or(false),
    })
}

/// The `+` keeps the planner on the status index: the few open ones, not every card kept.
pub fn read_open_cards(db: &Connection) -> rusqlite::Result<OpenCards> {
    let sql = format!("SELECT {} FROM tasks WHERE +archived = 0 AND status IN ('backlog', 'todo', 'in_progress', 'review')", card_columns());
    let list = db.prepare_cached(&sql)?.query_map([], card_of)?.collect::<rusqlite::Result<Vec<_>>>()?;
    let by_id = list.iter().enumerate().map(|(at, c)| (c.id.clone(), at)).collect();
    Ok(OpenCards { list, by_id })
}

/// The card an id names, whole or by its first 8 characters, only when it can be no other.
pub fn find_card(db: &Connection, id: &str) -> rusqlite::Result<Option<CardRow>> {
    let exact = db.prepare_cached(&format!("SELECT {} FROM tasks WHERE id = ?", card_columns()))?.query_row([id], card_of).optional()?;
    if exact.is_some() || !(8..=35).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Ok(exact);
    }
    let low = id.to_lowercase();
    let mut list = db
        .prepare_cached(&format!("SELECT {} FROM tasks WHERE id >= ? AND id < ? LIMIT 2", card_columns()))?
        .query_map([&low, &format!("{low}g")], card_of)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(if list.len() == 1 { list.pop() } else { None })
}

pub fn card_wait(card: &CardRow) -> CloseWait {
    CloseWait { task_id: Some(card.id.clone()), ..CloseWait::new(card_wait_key(&card.id), WaitKind::Card, one_line(&card.text, 160)) }
}

/// The open cards a chat left to the board, by topic id: it declared it can be closed
/// after opening them. They go on without it, and whoever writes there later does not
/// bring them back; only a new declaration does.
pub fn handed_cards<'a>(cards: &'a OpenCards, declarations: &HashMap<String, Declaration>) -> HashMap<&'a str, Vec<String>> {
    let mut out: HashMap<&str, Vec<String>> = HashMap::new();
    for card in &cards.list {
        let Some(opener) = card.opener.as_deref() else { continue };
        if declarations.get(opener).is_some_and(|d| d.closable && card.created_at <= d.declared_at) {
            out.entry(opener).or_default().push(card.id.clone());
        }
    }
    out
}

/// The first names of whoever this install belongs to, lower case: how a declared wait calls them.
pub fn read_owner_names(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    let mut query = db.prepare_cached("SELECT p.display_name FROM installation_owners o JOIN people p ON p.id = o.person_id")?;
    let names = query.query_map([], |r| r.get::<_, Option<String>>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.into_iter().flatten().filter_map(|name| name.split_whitespace().next().map(str::to_lowercase)).collect())
}

/// The chat that runs a sub-agent.
pub struct ParentChat {
    pub id: String,
    pub name: String,
}

/// The sub-agents whose parent's chat is open, by id: their results, and what they ask at the
/// end of a turn it opened, go there.
pub fn read_followed(db: &Connection) -> rusqlite::Result<HashMap<String, ParentChat>> {
    let mut query = db.prepare_cached(FOLLOWED_SQL)?;
    let rows = query.query_map([], |r| Ok((r.get(0)?, ParentChat { id: r.get(1)?, name: r.get::<_, Option<String>>(2)?.unwrap_or_default() })))?.collect();
    rows
}

const FOLLOWED_SQL: &str = "SELECT s.id, p.id, p.name FROM subagents s JOIN topics p ON p.session_key = s.parent_session_key
       WHERE s.state IN ('running', 'retired') AND p.archived = 0 AND p.id <> s.id";

/// Did the turn that just ended pin a question for the person? The ones left open by
/// earlier turns have been told already.
const ASKED_NOW_SQL: &str = "SELECT 1 FROM open_questions WHERE topic_id = ? AND status = 'open' AND created_at >=
       (SELECT timestamp FROM messages INDEXED BY idx_messages_session_order WHERE session_key = ? AND role = 'user'
          AND (typeof(blocks) <> 'text' OR blocks NOT LIKE '%\"kind\":\"steered\"%') ORDER BY sort_order DESC LIMIT 1)";

/// Does what this chat says now answer the agent it reports to, and not the person?
pub fn answers_parent(db: &Connection, topic_id: &str) -> rusqlite::Result<bool> {
    let followed = db.prepare_cached(&format!("{FOLLOWED_SQL} AND s.id = ?"))?.exists([topic_id])?;
    if !followed {
        return Ok(false);
    }
    let key = db.prepare_cached("SELECT session_key FROM topics WHERE id = ?")?.query_row([topic_id], |r| r.get::<_, String>(0)).optional()?;
    let Some(key) = key else { return Ok(false) };
    Ok(!db.prepare_cached(ASKED_NOW_SQL)?.exists([topic_id, key.as_str()])? && agent_spoke_last(db, &key)?)
}

/// The waits the tables hold for each open chat, by topic id.
pub fn read_pending(
    db: &Connection,
    topics: &[OpenTopic],
    cards: &OpenCards,
    handed: &HashMap<&str, Vec<String>>,
    external: Vec<ExternalWait>,
    now: &str,
) -> rusqlite::Result<HashMap<String, Vec<Pending>>> {
    let mut out: HashMap<String, Vec<Pending>> = topics.iter().map(|t| (t.id.clone(), Vec::new())).collect();
    let by_session: HashMap<&str, &str> = topics.iter().map(|t| (t.session_key.as_str(), t.id.as_str())).collect();
    let mut add = |topic: Option<&str>, wait: CloseWait, parked: bool, carries_itself: bool| {
        if let Some(list) = topic.and_then(|t| out.get_mut(t)) {
            list.push(Pending { wait, parked, carries_itself });
        }
    };
    let session = |key: &str| by_session.get(key).copied();

    // An outcome found but not delivered yet still has a turn to open.
    let mut prs = db.prepare_cached("SELECT session_key, repo, pr_number FROM pr_waits WHERE (state = 'open' AND expires_at > ?) OR wake_state = 'pending'")?;
    for row in prs.query_map([now], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))? {
        let (key, repo, number) = row?;
        add(session(&key), CloseWait::pr(&repo, number), false, false);
    }
    for card in &cards.list {
        // A step whose parent the same chat opened is that card's checklist, not a second wait.
        if card.parent.as_deref().and_then(|p| cards.get(p)).is_some_and(|p| p.opener == card.opener) {
            continue;
        }
        if card.opener.as_deref().and_then(|o| handed.get(o)).is_some_and(|ids| ids.contains(&card.id)) {
            continue;
        }
        add(card.opener.as_deref(), card_wait(card), card.status == "backlog", card.carries_itself);
    }
    for (topic, card) in cards.chats() {
        add(Some(topic), card_wait(card), false, false);
    }
    for (sql, prefix, kind) in [
        ("SELECT id, topic_id, question FROM open_questions WHERE status = 'open'", "question", WaitKind::Question),
        ("SELECT id, topic_id, content FROM topic_goals WHERE status = 'active'", "goal", WaitKind::Goal),
    ] {
        let mut query = db.prepare_cached(sql)?;
        for row in query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?)))? {
            let (id, topic, label) = row?;
            add(topic.as_deref(), CloseWait::new(format!("{prefix}:{id}"), kind, label), false, false);
        }
    }
    for wait in external {
        add(session(&wait.session_key), CloseWait::new(wait.id, wait.kind, wait.label), false, false);
    }
    Ok(out)
}

/// The pull requests and cards that ended, among the ones `waits` name.
pub fn read_settled<'a>(db: &Connection, waits: impl Iterator<Item = &'a CloseWait>, open: &OpenCards) -> rusqlite::Result<HashSet<String>> {
    let mut query = db.prepare_cached("SELECT repo, pr_number FROM pull_request_ends")?;
    let mut out = query.query_map([], |r| Ok(pr_wait_key(&r.get::<_, String>(0)?, r.get(1)?)))?.collect::<rusqlite::Result<HashSet<_>>>()?;
    // Done, archived or deleted: a card that is no longer open has nothing left to give.
    out.extend(waits.filter(|w| w.kind == WaitKind::Card && w.task_id.as_deref().is_some_and(|id| !id.is_empty() && open.get(id).is_none())).map(|w| w.key.clone()));
    Ok(out)
}

/// The waits a keep-open message states. A reference counts only when it is
/// certain and when the sentence holds nothing else: otherwise it stays one
/// wait nobody can check.
pub fn resolve_text_waits(db: &Connection, session_key: &str, phrase: &Reading) -> rusqlite::Result<Vec<CloseWait>> {
    if phrase.verdict != Some(Said::KeepOpen) {
        return Ok(Vec::new());
    }
    let unresolved = vec![CloseWait::new("other:said", WaitKind::Other, phrase.reason.clone())];
    if !phrase.only_refs {
        return Ok(unresolved);
    }
    let mut out = Vec::new();
    for named in &phrase.refs {
        match named {
            TextRef::Card(id) => match find_card(db, id)? {
                Some(card) => out.push(card_wait(&card)),
                None => return Ok(unresolved),
            },
            TextRef::Pr { repo: Some(repo), number } => out.push(CloseWait::pr(repo, *number)),
            TextRef::Pr { repo: None, number } => {
                let mut query = db.prepare_cached("SELECT DISTINCT repo FROM pr_waits WHERE session_key = ? AND pr_number = ?")?;
                let known = query.query_map(rusqlite::params![session_key, number], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                let [repo] = known.as_slice() else { return Ok(unresolved) };
                out.push(CloseWait::pr(repo, *number));
            }
        }
    }
    Ok(out)
}
