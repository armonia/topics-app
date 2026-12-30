//! What the owner asked for is not dropped in silence (KANBAN-OWNER-ARCHIVE-01).
//!
//! Twin of `server/services/owner-request.ts`: the lineage of a card (the card,
//! its parent, and the card whose chat opened it, all the way up), and the
//! refusal `archive_needs_owner_quote`, raised before any effect. The text rules
//! live in `owner_quote`.

use std::collections::{HashSet, VecDeque};

use topics_server_core::rusqlite::{Connection, ToSql};

use super::core::{one, rows, text};
use super::owner_quote::{example_from, name_introduces, owner_speech_in, quotes_one_of, MIN_QUOTED_WORDS};
use crate::api::*;

const CREATED_BY_HUMAN: &str = "human";
/// The gateway's context envelope: a user-role row that is not a prompt.
const CONTEXT_PREFIX: &str = "[Chat messages since your last reply";
/// The kinds a machine writes into a row (`MACHINE_ROW_KINDS` in `shared/prompt-number.ts`).
const MACHINE_ROW_KINDS: [&str; 9] = [
    "goal-nudge", "hook-nudge", "goal-stop", "dispatched-envelope", "machine-stop", "background-notice", "process-exit", "subagent-result", "scheduled-job",
];

/// `MACHINE_ROW_SQL`: a row a machine wrote, told by its blocks.
fn machine_row_sql() -> String {
    let marks = MACHINE_ROW_KINDS.map(|k| format!("blocks LIKE '%\"kind\":\"{k}\"%'")).join(" OR ");
    format!("(typeof(blocks) = 'text' AND ({marks}))")
}

/// The cards that worked in this chat (`cardsWorkedIn`).
fn cards_worked_in(db: &Connection, topic_id: &str) -> Result<Vec<String>> {
    Ok(rows(
        db,
        "SELECT id FROM tasks WHERE assigned_topic_id = ?1 OR topic_id = ?1 \
         UNION SELECT task_id AS id FROM task_attempts WHERE topic_id = ?1",
        &[&topic_id],
    )?
    .iter()
    .filter_map(|r| text(r, "id"))
    .collect())
}

/// The owners' names as a card may write them: the whole name and the first name, lower case.
fn owner_names(db: &Connection) -> Result<Vec<String>> {
    let mut names: Vec<String> = Vec::new();
    for row in rows(db, "SELECT p.display_name AS name FROM installation_owners o JOIN people p ON p.id = o.person_id", &[])? {
        let Some(name) = text(&row, "name") else { continue };
        let whole = name.trim().to_string();
        let first = whole.split_whitespace().next().unwrap_or_default().to_string();
        for candidate in [whole, first] {
            let lower = candidate.to_lowercase();
            if !lower.is_empty() && !names.contains(&lower) {
                names.push(lower);
            }
        }
    }
    Ok(names)
}

/// Does a description name an owner, whole name or first name, on word boundaries? In doubt the card is protected.
fn names_owner(db: &Connection, description: &str) -> Result<bool> {
    let lower = description.to_lowercase();
    Ok(owner_names(db)?.iter().any(|name| {
        lower.match_indices(name.as_str()).any(|(at, _)| {
            let before_ok = lower[..at].chars().last().is_none_or(|c| !c.is_alphanumeric());
            let after_ok = lower[at + name.len()..].chars().next().is_none_or(|c| !c.is_alphanumeric());
            before_ok && after_ok
        })
    }))
}

/// The «...» passages a description introduces with an owner's name, such as `Ann, 17/12: «...»`.
fn quotes_of_owner(db: &Connection, description: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    if !description.contains('«') {
        return Ok(out);
    }
    let names = owner_names(db)?;
    if names.is_empty() {
        return Ok(out);
    }
    let mut from = 0;
    while let Some(open) = description[from..].find('«') {
        let open = from + open;
        let body_start = open + '«'.len_utf8();
        let Some(close) = description[body_start..].find('»') else { break };
        let quote = &description[body_start..body_start + close];
        // The name sits before the quote, with no other quote or line break in between.
        // Past the whole mark: a guillemet is two bytes, and one byte in is not a place to cut a string.
        let window_start = description[..open].rmatch_indices(['«', '»', '\n']).next().map_or(0, |(i, mark)| i + mark.len());
        let window = description[window_start..open].to_lowercase();
        if !quote.is_empty() && name_introduces(&window, &names) {
            out.push(quote.to_string());
        }
        from = body_start + close + '»'.len_utf8();
    }
    Ok(out)
}

/// What the owner typed in a chat before `before`, newest first.
fn owner_messages(db: &Connection, topic_id: &str, before: &str) -> Result<Vec<String>> {
    let sql = format!(
        "SELECT content FROM messages \
         WHERE session_key = (SELECT session_key FROM topics WHERE id = ?1) \
           AND role = 'user' AND timestamp <= ?2 \
           AND author_person_id IN (SELECT person_id FROM installation_owners) \
           AND (NOT {} OR content LIKE '%<messaggio da=%') \
           AND NOT (typeof(blocks) = 'text' AND (blocks LIKE '%\"kind\":\"agent-message\"%' OR blocks LIKE '%\"byAgent\":true%')) \
         ORDER BY timestamp DESC",
        machine_row_sql()
    );
    let mut out = Vec::new();
    for row in rows(db, &sql, &[&topic_id, &before])? {
        let content = text(&row, "content").unwrap_or_default();
        if content.is_empty() || content.starts_with(CONTEXT_PREFIX) {
            continue;
        }
        out.extend(owner_speech_in(&content));
    }
    Ok(out)
}

/// Every sentence of the owner this card descends from. Empty = nobody asked for it.
pub fn owner_words_of(db: &Connection, task_id: &str) -> Result<Vec<String>> {
    let mut words: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = VecDeque::from([task_id.to_string()]);
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some(card) = one(
            db,
            "SELECT id, text, description, created_at, created_by, created_by_topic_id, origin_topic_id, parent_task_id \
             FROM tasks WHERE id = ?1",
            &[&id],
        )?
        else {
            continue;
        };
        let description = text(&card, "description").unwrap_or_default();
        if text(&card, "created_by").as_deref() == Some(CREATED_BY_HUMAN) {
            words.push(text(&card, "text").unwrap_or_default());
            words.push(description.clone());
        }
        words.extend(quotes_of_owner(db, &description)?);
        // A description that names the owner of the board is their request: whoever archives it asks.
        if names_owner(db, &description)? {
            words.push(description.clone());
        }
        let created_at = text(&card, "created_at").unwrap_or_default();
        let own_chat = text(&card, "created_by_topic_id").filter(|c| !c.is_empty());
        let origin_chat = text(&card, "origin_topic_id").filter(|c| !c.is_empty());
        let mut chats: Vec<String> = Vec::new();
        for chat in [own_chat.clone(), origin_chat].into_iter().flatten() {
            if !chats.contains(&chat) {
                chats.push(chat);
            }
        }
        for chat in &chats {
            if cards_worked_in(db, chat)?.is_empty() {
                words.extend(owner_messages(db, chat, &created_at)?);
            }
        }
        if let Some(parent) = text(&card, "parent_task_id").filter(|p| !p.is_empty()) {
            queue.push_back(parent);
        }
        if let Some(chat) = own_chat {
            queue.extend(cards_worked_in(db, &chat)?);
        }
    }
    Ok(words.into_iter().filter(|w| !w.trim().is_empty()).collect())
}

/// The unfinished cards an archive of `root` really takes down. Without
/// `with_children` the open direct children are unhooked first, so they and
/// what hangs under them stay: the same pruning as `assert_no_live_dependents`.
fn unfinished_cards_going_down(db: &Connection, root: &str, with_children: bool) -> Result<Vec<String>> {
    let flag: i64 = i64::from(with_children);
    Ok(rows(
        db,
        "WITH RECURSIVE subtree(id) AS ( \
           SELECT id FROM tasks WHERE id = ?1 \
           UNION \
           SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id \
            WHERE ?2 = 1 OR t.parent_task_id <> ?1 OR t.status = 'done' \
         ) \
         SELECT t.id FROM subtree s JOIN tasks t ON t.id = s.id WHERE t.archived = 0 AND t.status <> 'done'",
        &[&root, &flag as &dyn ToSql],
    )?
    .iter()
    .filter_map(|r| text(r, "id"))
    .collect())
}

/// The check of an archive, before any effect. Only the caller knows who is exempt
/// (a person from the interface, or a machine cause): it does not call this then.
pub(crate) fn check_archive_owner_quote(db: &Connection, task_id: &str, with_children: bool, note: &str) -> Result<()> {
    for id in unfinished_cards_going_down(db, task_id, with_children)? {
        let words = owner_words_of(db, &id)?;
        if words.is_empty() || quotes_one_of(note, &words) {
            continue;
        }
        let message = match example_from(&words) {
            Some(example) => format!(
                "card {id} comes from a request of the owner and has no delivery: archiving it needs a note that quotes their words. \
                 Send the request again with the note, as JSON body {{\"note\": \"...\"}} or as ?note=, saying why the card goes and \
                 quoting between «...» at least {MIN_QUOTED_WORDS} words in a row of what they asked, for example: «{example}»."
            ),
            None => format!(
                "card {id} comes from a request of the owner, has no delivery, and their words are too few to quote \
                 (at least {MIN_QUOTED_WORDS} in a row): deliver it, or leave it to the owner to archive from the app."
            ),
        };
        return Err(TaskError::new("archive_needs_owner_quote", message));
    }
    Ok(())
}
