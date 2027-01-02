//! A QUESTION ITS CARD COULD NOT SHOW IS REFUSED ONCE, while its asker is still in its turn. Asked again without its one
//! sentence, in the same words or others, it goes on the card as it is and waits under «to be rewritten»: an asker that
//! does not understand the refusal never loses a question for it.
//!
//! The refusal is remembered in the activity log, so a restart does not forget it. Whatever goes wrong with that memory
//! lets the question through: nothing is refused that was not first written down as refused.

use serde_json::Value;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection};
use topics_server_db::activity_log::{log_activity, Entry, Level};
use topics_server_db::SystemEnv;
use topics_server_shared::shared::ask_class::parse_person_ask_class;
use topics_server_tasks::pure::person_wait::is_never_aside;
use topics_server_tasks::torn_question_refusal;

const TITLE: &str = "question for a card refused: its one sentence is missing";
/// As long as a refusal is the last word between this agent and its card. After that it is another turn.
const SAME_TURN_MS: i64 = 3_600_000;

/// Was this agent refused on this card a moment ago, with no question of its own taken since?
fn already_refused(db: &Connection, card: &str, topic: &str) -> bool {
    let sql = "SELECT EXISTS (SELECT 1 FROM activity_log a WHERE a.entity_type = 'task' AND a.entity_id = ?1 AND a.actor = ?2 AND a.title = ?3 AND a.timestamp > ?4
        AND NOT EXISTS (SELECT 1 FROM open_questions q WHERE q.topic_id = ?2 AND q.created_at > a.timestamp)
        AND NOT EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = ?1 AND c.created_at > a.timestamp AND c.content LIKE '%```question%'))";
    db.query_row(sql, params![card, topic, TITLE, iso_time(now_ms() - SAME_TURN_MS)], |r| r.get(0)).unwrap_or(false)
}

/// Why `asked` (`{question, class}` each) cannot go on `card` yet. `None`: it goes, because it can be read, because it is
/// about money or cannot be undone, or because its asker was told once already.
pub(crate) fn refused_once(db: &Connection, card: &str, topic: &str, asked: &[Value], by_short: bool) -> Option<String> {
    // The class as the doors read it: «Money » is money.
    let class = |one: &Value| parse_person_ask_class(&one["class"]).map(Value::from);
    if asked.iter().any(|one| class(one).is_some_and(|class| is_never_aside(&class))) {
        return None;
    }
    let why = asked.iter().filter_map(|one| one["question"].as_str()).find_map(|question| torn_question_refusal(question, by_short))?;
    if already_refused(db, card, topic) {
        return None;
    }
    let refusal = Entry {
        category: "task".into(),
        level: Some(Level::Info),
        title: TITLE.into(),
        entity_type: Some("task".into()),
        entity_id: Some(card.into()),
        actor: Some(topic.into()),
        ..Default::default()
    };
    log_activity(db, &SystemEnv, &refusal);
    already_refused(db, card, topic).then_some(why)
}
