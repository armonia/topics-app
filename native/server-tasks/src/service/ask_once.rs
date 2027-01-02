//! A QUESTION TO A PERSON IS REFUSED ONCE, whatever is wrong with it and through whichever door it comes. Asked again by
//! the same asker in the same place, in the same words or others, it goes as it is: an asker that does not understand the
//! refusal never loses a question for it. What asks nothing is not a question, and is refused every time.
//!
//! Both halves are kept in the activity log, so a restart forgets neither: that the asker was refused, and the words let
//! through after it. A question that waits comes back every few seconds for as long as nobody answers, and every time it
//! has to find its words. Whatever goes wrong with that memory lets the question through: nothing is refused that was not
//! first written down as refused.

use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

const REFUSED: &str = "question to a person refused";
const TAKEN: &str = "question to a person taken after its refusal";
/// As long as a refusal is the last word between an asker and its place. After that it is another turn. Words let through
/// are noted again as often, or the log would drop them under a question still waiting.
const SAME_TURN_MS: i64 = 3_600_000;

/// What is wrong with a question.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    Nothing,
    /// A question, badly asked: refused once.
    BadlyAsked,
    /// Nothing is asked: refused every time.
    NoQuestion,
}

/// Where a question is asked, and by whom.
#[derive(Clone, Copy)]
pub struct AskedAt<'a> {
    kind: &'static str,
    id: &'a str,
    asker: &'a str,
}

impl<'a> AskedAt<'a> {
    /// `asker`: its chat, bare or as it signs a comment (`agent:<chat>`).
    pub fn card(card: &'a str, asker: &'a str) -> Self {
        AskedAt { kind: "task", id: card, asker: asker.strip_prefix("agent:").unwrap_or(asker) }
    }

    pub fn chat(chat: &'a str) -> Self {
        AskedAt { kind: "topic", id: chat, asker: chat }
    }

    /// Refused a moment ago, and nothing of its own taken since.
    fn was_refused(&self, db: &Connection) -> bool {
        let sql = "SELECT EXISTS (SELECT 1 FROM activity_log a WHERE a.entity_type = ?1 AND a.entity_id = ?2 AND a.actor = ?3 AND a.title = ?4 AND a.timestamp > ?5
            AND NOT EXISTS (SELECT 1 FROM activity_log t WHERE t.entity_type = ?1 AND t.entity_id = ?2 AND t.actor = ?3 AND t.title = ?6 AND t.rowid > a.rowid))";
        db.query_row(sql, params![self.kind, self.id, self.asker, REFUSED, iso_time(now_ms() - SAME_TURN_MS), TAKEN], |r| r.get(0)).unwrap_or(false)
    }

    /// When these words were last noted as let through.
    fn taken_at(&self, db: &Connection, words: &str) -> Option<String> {
        let sql = "SELECT timestamp FROM activity_log WHERE entity_type = ? AND entity_id = ? AND actor = ? AND title = ? AND detail = ? ORDER BY rowid DESC LIMIT 1";
        db.query_row(sql, params![self.kind, self.id, self.asker, TAKEN, words], |r| r.get(0)).optional().ok().flatten()
    }

    fn note(&self, db: &Connection, title: &str, words: &str) {
        let sql = "INSERT INTO activity_log (id, timestamp, category, level, title, detail, entity_type, entity_id, actor) VALUES (lower(hex(randomblob(16))), ?, 'task', 'info', ?, ?, ?, ?, ?)";
        if let Err(error) = db.execute(sql, params![iso_time(now_ms()), title, words, self.kind, self.id, self.asker]) {
            eprintln!("[tasks] the refusal of a question was not noted: {error}");
        }
    }
}

/// Is this question refused now? Notes what it answers.
pub fn is_refused_now(db: &Connection, at: AskedAt, asked: &[&str], fault: Fault) -> bool {
    let words = asked.iter().flat_map(|one| one.split_whitespace()).collect::<Vec<_>>().join(" ");
    let was_refused = at.was_refused(db);
    match fault {
        Fault::Nothing => {
            if was_refused {
                at.note(db, TAKEN, &words);
            }
            false
        }
        Fault::NoQuestion => {
            if !was_refused {
                at.note(db, REFUSED, &words);
            }
            true
        }
        Fault::BadlyAsked => {
            let taken = at.taken_at(db, &words);
            if taken.is_some() || was_refused {
                if taken.is_none_or(|noted| noted < iso_time(now_ms() - SAME_TURN_MS)) {
                    at.note(db, TAKEN, &words);
                }
                return false;
            }
            at.note(db, REFUSED, &words);
            at.was_refused(db)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE activity_log (id TEXT PRIMARY KEY, timestamp TEXT, category TEXT, level TEXT, title TEXT, detail TEXT, entity_type TEXT, entity_id TEXT, actor TEXT)").unwrap();
        db
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_question_is_refused_once_and_its_words_go_on_passing_while_it_waits() {
        let db = log();
        let (card, chat) = (AskedAt::card("c", "agent:t"), AskedAt::chat("t"));
        let refused = |at: AskedAt, words: &str, fault: Fault| is_refused_now(&db, at, &[words], fault);
        assert!(refused(card, "Merge?", Fault::BadlyAsked));
        assert!(refused(chat, "Merge?", Fault::BadlyAsked), "another place has a refusal of its own");
        // Every leg of the wait, and after the turn is long over.
        for hours in [0, 0, 3, 300] {
            db.execute("UPDATE activity_log SET timestamp = ?", [iso_time(now_ms() - hours * SAME_TURN_MS)]).unwrap();
            assert!(!refused(AskedAt::card("c", "t"), " Merge?\n", Fault::BadlyAsked), "{hours}");
        }
        assert!(refused(card, "Ship?", Fault::BadlyAsked), "the one after it is another question");
        assert!(!refused(card, "Ship the site tonight?", Fault::Nothing), "said well");
        assert!(refused(card, "Publish?", Fault::BadlyAsked), "and that took the refusal before it");
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn what_asks_nothing_never_passes_and_a_broken_memory_refuses_no_question() {
        let db = log();
        for _time in 0..4 {
            assert!(is_refused_now(&db, AskedAt::chat("t"), &["Nothing to decide."], Fault::NoQuestion));
        }
        assert!(!is_refused_now(&db, AskedAt::chat("t"), &["Merge?"], Fault::BadlyAsked), "one refusal in all");
        db.execute_batch("DROP TABLE activity_log").unwrap();
        assert!(!is_refused_now(&db, AskedAt::chat("t"), &["Ship?"], Fault::BadlyAsked));
        assert!(is_refused_now(&db, AskedAt::chat("t"), &["Nothing to decide."], Fault::NoQuestion));
    }
}
