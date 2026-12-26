//! `server/close-state/reader.ts`, the tables half: declarations, cards, and
//! what each open chat still waits for.

use std::collections::{HashMap, HashSet};

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::phrase::{Reading, Ref, Said};
use super::verdict::{pr_key, Declaration, Fact, Wait};

type Sql<T> = rusqlite::Result<T>;

pub(crate) struct OpenTopic {
    pub id: String,
    pub name: String,
    pub session_key: String,
    /// The place of its last row: a tail read before it is stale.
    pub last_order: Option<f64>,
    /// Made by the board or as a sub-agent: it never takes over a wait.
    pub made_by: Option<String>,
    pub provider: Option<String>,
}

#[derive(Clone)]
pub(crate) struct Card {
    pub id: String,
    pub text: String,
    pub status: String,
    pub opener: Option<String>,
    pub parent: Option<String>,
    pub topic_id: Option<String>,
    pub assigned_topic_id: Option<String>,
}

pub(crate) fn open_topics(db: &Connection) -> Sql<Vec<OpenTopic>> {
    let mut query = db.prepare_cached(
        "SELECT t.id, t.name, t.session_key, t.provider,
                (SELECT MAX(m.sort_order) FROM messages m WHERE m.session_key = t.session_key),
                (SELECT s.kind FROM system_chats s WHERE s.topic_id = t.id)
           FROM topics t WHERE t.archived = 0 AND t.id NOT IN (SELECT topic_id FROM global_orchestrator_sessions)",
    )?;
    let rows = query.query_map([], |r| {
        Ok(OpenTopic { id: r.get(0)?, name: r.get(1)?, session_key: r.get(2)?, provider: r.get(3)?, last_order: r.get(4)?, made_by: r.get(5)? })
    })?;
    rows.collect()
}

pub(crate) fn declarations(db: &Connection) -> Sql<HashMap<String, Declaration>> {
    let mut query = db.prepare_cached("SELECT topic_id, state, reason, waits_json, declared_at FROM chat_close_declarations")?;
    let rows = query.query_map([], |r| {
        // An unreadable list waits for nothing it can name.
        let waits = serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default();
        Ok((r.get::<_, String>(0)?, Declaration { closable: r.get::<_, String>(1)? != "waiting", reason: r.get(2)?, waits, declared_at: r.get(4)? }))
    })?;
    rows.collect()
}

const CARD_COLUMNS: &str = "id, text, status, COALESCE(origin_topic_id, created_by_topic_id), parent_task_id, topic_id, assigned_topic_id";

fn card_row(r: &rusqlite::Row) -> Sql<Card> {
    Ok(Card { id: r.get(0)?, text: r.get(1)?, status: r.get(2)?, opener: r.get(3)?, parent: r.get(4)?, topic_id: r.get(5)?, assigned_topic_id: r.get(6)? })
}

/// Every card not finished. The `+` keeps the planner on the status index.
pub(crate) fn open_cards(db: &Connection) -> Sql<Vec<Card>> {
    let sql = format!("SELECT {CARD_COLUMNS} FROM tasks WHERE +archived = 0 AND status IN ('backlog', 'todo', 'in_progress', 'review')");
    let mut query = db.prepare_cached(&sql)?;
    let rows = query.query_map([], card_row)?;
    rows.collect()
}

/// The chats a card not finished runs in: the board closes those.
pub(crate) fn chats_of_cards(cards: &[Card]) -> HashMap<&str, &Card> {
    let mut out = HashMap::new();
    for card in cards {
        for topic in [&card.topic_id, &card.assigned_topic_id].into_iter().flatten().filter(|t| !t.is_empty()) {
            out.insert(topic.as_str(), card);
        }
    }
    out
}

/// The card an id names, whole or by its first characters, only when it can be no other.
pub(crate) fn find_card(db: &Connection, id: &str) -> Sql<Option<Card>> {
    let exact = db.query_row(&format!("SELECT {CARD_COLUMNS} FROM tasks WHERE id = ?"), [id], card_row).optional()?;
    let prefix = (8..=35).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    if exact.is_some() || !prefix {
        return Ok(exact);
    }
    let low = id.to_lowercase();
    let mut query = db.prepare(&format!("SELECT {CARD_COLUMNS} FROM tasks WHERE id >= ? AND id < ? LIMIT 2"))?;
    let mut list = query.query_map([low.clone(), format!("{low}g")], card_row)?.collect::<Sql<Vec<_>>>()?;
    Ok(if list.len() == 1 { list.pop() } else { None })
}

pub(crate) fn line(text: &str, max: usize) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

pub(crate) fn card_wait(card: &Card) -> Wait {
    Wait { task_id: Some(card.id.clone()), ..Wait::new(format!("card:{}", card.id), "card", line(&card.text, 160)) }
}

/// A wait kept outside the tables of this reader.
pub(crate) struct External {
    pub session_key: String,
    pub id: String,
    pub kind: String,
    pub label: String,
}

/// The waits the tables hold for each open chat, by topic id.
pub(crate) fn pending(db: &Connection, topics: &[OpenTopic], cards: &[Card], external: &[External], now_iso: &str) -> Sql<HashMap<String, Vec<Fact>>> {
    let mut out: HashMap<String, Vec<Fact>> = topics.iter().map(|t| (t.id.clone(), Vec::new())).collect();
    let by_session: HashMap<&str, &str> = topics.iter().map(|t| (t.session_key.as_str(), t.id.as_str())).collect();
    let mut add = |topic: Option<&str>, wait: Wait, parked: bool| {
        if let Some(list) = topic.and_then(|t| out.get_mut(t)) {
            list.push(Fact { wait, parked });
        }
    };
    // An outcome found but not delivered yet still has a turn to open.
    let mut query = db.prepare_cached("SELECT session_key, repo, pr_number FROM pr_waits WHERE (state = 'open' AND expires_at > ?) OR wake_state = 'pending'")?;
    for row in query.query_map([now_iso], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))? {
        let (session, repo, number) = row?;
        add(by_session.get(session.as_str()).copied(), Wait::pr(&repo, number), false);
    }
    let by_id: HashMap<&str, &Card> = cards.iter().map(|c| (c.id.as_str(), c)).collect();
    for card in cards {
        // A step whose parent the same chat opened is that card's checklist.
        if card.parent.as_deref().and_then(|p| by_id.get(p)).is_some_and(|p| p.opener == card.opener) {
            continue;
        }
        add(card.opener.as_deref(), card_wait(card), card.status == "backlog");
    }
    for (topic, card) in chats_of_cards(cards) {
        add(Some(topic), card_wait(card), false);
    }
    for (sql, kind) in [
        ("SELECT CAST(id AS TEXT), topic_id, question FROM open_questions WHERE status = 'open'", "question"),
        ("SELECT CAST(id AS TEXT), topic_id, content FROM topic_goals WHERE status = 'active'", "goal"),
    ] {
        let mut query = db.prepare_cached(sql)?;
        for row in query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))? {
            let (id, topic, label) = row?;
            add(Some(&topic), Wait::new(format!("{kind}:{id}"), kind, label), false);
        }
    }
    for wait in external {
        let kind = match wait.kind.as_str() {
            "mail" => "mail",
            "scheduled" => "job",
            _ => continue,
        };
        add(by_session.get(wait.session_key.as_str()).copied(), Wait::new(wait.id.clone(), kind, wait.label.clone()), false);
    }
    Ok(out)
}

/// The pull requests and cards that ended, among the ones `waits` name.
pub(crate) fn settled<'a>(db: &Connection, waits: impl Iterator<Item = &'a Wait>, cards: &[Card]) -> Sql<HashSet<String>> {
    let mut query = db.prepare_cached("SELECT repo, pr_number FROM pull_request_ends")?;
    let mut out: HashSet<String> = query.query_map([], |r| Ok(pr_key(&r.get::<_, String>(0)?, r.get(1)?)))?.collect::<Sql<_>>()?;
    // Done, archived or deleted: a card no longer open has nothing left to give.
    let open: HashSet<&str> = cards.iter().map(|c| c.id.as_str()).collect();
    out.extend(waits.filter(|w| w.kind == "card" && w.task_id.as_deref().is_some_and(|t| !open.contains(t))).map(|w| w.key.clone()));
    Ok(out)
}

/// The waits a keep-open message states. A reference counts only when it is certain.
pub(crate) fn text_waits(db: &Connection, session_key: &str, said: &Reading) -> Sql<Vec<Wait>> {
    if said.verdict != Some(Said::KeepOpen) {
        return Ok(Vec::new());
    }
    let unresolved = vec![Wait::new("other:said", "other", said.reason.clone())];
    if !said.only_refs {
        return Ok(unresolved);
    }
    let mut out = Vec::new();
    for found in &said.refs {
        match found {
            Ref::Card(id) => match find_card(db, id)? {
                Some(card) => out.push(card_wait(&card)),
                None => return Ok(unresolved),
            },
            Ref::Pr { repo, number } => {
                let known = match repo {
                    Some(repo) => vec![repo.clone()],
                    None => {
                        let mut query = db.prepare_cached("SELECT DISTINCT repo FROM pr_waits WHERE session_key = ? AND pr_number = ?")?;
                        let rows = query.query_map(params![session_key, number], |r| r.get(0))?;
                        rows.collect::<Sql<Vec<String>>>()?
                    }
                };
                match known.as_slice() {
                    [repo] => out.push(Wait::pr(repo, *number)),
                    _ => return Ok(unresolved),
                }
            }
        }
    }
    Ok(out)
}
