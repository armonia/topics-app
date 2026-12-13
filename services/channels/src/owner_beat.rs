//! The "owner unanswered" beat: a conversation-level invariant, not another per-turn heuristic.
//!
//! Every other resume mechanism starts from an artifact the agent left behind: a written promise (`chat_beat.rs`), a
//! registered job (`tick.rs`), a turn with a «?» or a minute of work (`turn.rs`, `owner_awaits_reply`). When the agent
//! closes in silence and leaves nothing, nobody picks the message up again. Turn 997684 (02/12, 22:30, #zeno-growth): the
//! owner wrote «fatto. il cavo è sul windows», the channel agent answered NO_REPLY in 10 s believing it was for the other
//! bot, the other bot dropped it (`fermato:senza_menzione`), and the chat stayed silent for six hours.
//!
//! The rule, read from `chat_log` (twin channels of the same Discord chat merged; a line of our bots, or of anyone else, after the
//! owner's message means it is not the last one):
//! when the LAST line of a chat (and thread) is a real message of the owner, older than `WAIT_MS` and younger than
//! `MAX_AGE_MS`, that became a turn of one of our agents already closed, with no turn pending and no job running in that
//! chat, which is not a bare acknowledgement (`is_acknowledgement`), does not only tag another person, and sits in a chat
//! not shared with other people (or names one of our bots explicitly): ONE round on that turn, where NO_REPLY is not
//! allowed. The beat is marked in the log before it starts (`proprietario_battito turno:<id>`), so a restart never
//! repeats it; a quota stop gives it back. Same guards as `chat_beats`: night, quota, one round per chat at a time.
use crate::store::note;
use crate::tick::owner_awake_chat;
use crate::turn::{Meta, TurnQueue};
use regex::Regex;
use std::sync::{Arc, LazyLock};

/// How long a message of the owner may stay unanswered before the beat: the turn has closed, nobody wrote.
pub const WAIT_MS: i64 = 20 * 60_000;
/// Older than this the message is not news anymore: the beat would wake up a dead conversation.
pub const MAX_AGE_MS: i64 = 24 * 3_600_000;
/// The turn of a message is created right after its `chat_log` line: this much slack for the clock between the two.
const TURN_SLACK_MS: i64 = 5_000;
/// Prefix of the system lines that Topics writes in the owner's name: not a message of his.
const SYSTEM_RESUME: &str = "[Ripresa di sistema";

static MENTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<@!?(\d+)>").unwrap());

/// A bare acknowledgement («ok», «perfetto grazie», «👍»): it closes the exchange, it does not wait for an answer.
/// Short (at most 4 words), no «?», and every word is an acknowledgement word or carries no letters (emoji, punctuation).
pub fn is_acknowledgement(text: &str) -> bool {
    const WORDS: &[&str] = &[
        "ok", "okay", "okk", "oki", "perfetto", "perfetta", "perfetti", "grazie", "mille", "tante", "certo", "certamente", "sì", "si",
        "va", "bene", "benissimo", "ottimo", "ottima", "top", "fantastico", "chiaro", "capito", "ricevuto", "d'accordo", "daccordo", "esatto",
        "giusto", "yes", "thanks", "thx", "cool", "great", "nice", "good", "a", "dopo", "domani", "ciao", "buonanotte", "notte", "e",
    ];
    let t = MENTION.replace_all(text, " ");
    let t = t.trim();
    if t.is_empty() || t.contains('?') {
        return false;
    }
    let words: Vec<String> = t.split_whitespace().map(|w| w.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'').to_lowercase()).collect();
    words.len() <= 4 && words.iter().all(|w| !w.chars().any(char::is_alphabetic) || WORDS.contains(&w.as_str()))
}

/// The message tags someone and none of the tagged is one of our bots: it is for that person, not for us.
fn tags_only_others(ours: &[String], text: &str) -> bool {
    let tagged: Vec<&str> = MENTION.captures_iter(text).filter_map(|c| c.get(1)).map(|m| m.as_str()).collect();
    !tagged.is_empty() && tagged.iter().all(|id| !ours.iter().any(|o| o == id))
}

/// The prompt of the round: the message quoted, the reason it came back, no NO_REPLY.
pub(crate) fn owner_reminder(minutes: i64, text: &str) -> String {
    format!(
        "(messaggio senza risposta) Il proprietario ha scritto qui {minutes} min fa: «{}». Nessuno dei nostri agenti gli ha risposto: \
         se l'hai lasciato a un altro agente, non l'ha preso nessuno. Rispondigli ora, in breve: fai ciò che chiede, oppure digli cosa \
         stai facendo, oppure perché non c'è niente da fare. NO_REPLY qui non è ammesso.",
        crate::tick::fit(text.trim(), 300)
    )
}

/// One candidate: the last line of a chat group (base channel, chat, thread).
struct Last {
    base: String,
    chat: String,
    thread: Option<String>,
    t: i64,
    who: String,
    text: String,
}

/// The last line of every chat group with a line in the window, twin channels merged («discord» and «discord:visione»).
/// «Sistema» lines (a thread opened, a notice of the service: `outbox::is_service_notice`) are neither a message nor an answer.
fn last_lines(db: &crate::store::Db, now: i64) -> Vec<Last> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare(
        "WITH l AS (SELECT CASE WHEN instr(channel, ':') > 0 THEN substr(channel, 1, instr(channel, ':') - 1) ELSE channel END AS base,
                chat, thread, t, who, text, rowid AS rid FROM chat_log WHERE who <> 'Sistema' AND t > ?1),
         r AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY base, chat, COALESCE(thread, '') ORDER BY t DESC, rid DESC) AS n FROM l)
         SELECT base, chat, thread, t, who, text FROM r WHERE n = 1",
    ) else {
        return vec![];
    };
    let rows: Vec<Last> = q
        .query_map([now - MAX_AGE_MS], |r| Ok(Last { base: r.get(0)?, chat: r.get(1)?, thread: r.get(2)?, t: r.get(3)?, who: r.get(4)?, text: r.get(5)? }))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default();
    rows
}

/// The owner turn born from that message: the latest one in the chat group created from its arrival on. A reply of the
/// main channel moves into a thread, so a message without thread also finds turns living in a thread of that chat. Not a cron, not
/// work handed to Jarvis, not a system recall, not in the wall.
fn turn_of(db: &crate::store::Db, l: &Last) -> Option<(i64, String, String, String, String, Meta)> {
    let (id, key, channel, chat_type, status, meta): (i64, String, String, String, String, String) = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT id, key, channel, chat_type, status, COALESCE(meta, '{}') FROM turns WHERE (channel = ?1 OR channel LIKE ?1 || ':%') AND chat = ?2
             AND (COALESCE(thread, '') = ?3 OR (?3 = '' AND COALESCE(thread, '') IN (
                 SELECT thread FROM threads WHERE chat = ?2 AND (channel = ?1 OR channel LIKE ?1 || ':%')
                 UNION SELECT marker FROM threads WHERE chat = ?2 AND (channel = ?1 OR channel LIKE ?1 || ':%'))))
             AND created >= ?4 AND key NOT LIKE 'cron:%' AND key NOT LIKE 'jarvis:%'
             AND COALESCE(json_extract(meta, '$.owner'), 0) = 1 AND COALESCE(json_extract(meta, '$.walled'), 0) = 0
             AND COALESCE(json_extract(meta, '$.internal'), 0) = 0 ORDER BY id DESC LIMIT 1",
            rusqlite::params![l.base, l.chat, l.thread.as_deref().unwrap_or(""), l.t - TURN_SLACK_MS],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .ok()?;
    Some((id, key, channel, chat_type, status, serde_json::from_str(&meta).ok()?))
}

/// A main-channel message already answered in a thread: our reply opens a thread under the message, so a later line of ours
/// in any thread of that chat means the message is not unanswered (the thread's own last line is judged on its own).
fn answered_in_thread(db: &crate::store::Db, l: &Last) -> bool {
    if l.thread.is_some() {
        return false;
    }
    db.lock()
        .unwrap()
        .query_row(
            "SELECT 1 FROM chat_log WHERE (channel = ?1 OR channel LIKE ?1 || ':%') AND chat = ?2 AND COALESCE(thread, '') <> ''
             AND t >= ?3 AND who <> 'Sistema' AND who NOT LIKE '%proprietario' LIMIT 1",
            rusqlite::params![l.base, l.chat, l.t],
            |_| Ok(()),
        )
        .is_ok()
}

/// Something is still moving in the chat group: a turn pending or held for a resume, or a registered job running.
fn busy(db: &crate::store::Db, l: &Last) -> bool {
    let thread = l.thread.clone().unwrap_or_default();
    let c = db.lock().unwrap();
    let w = "(channel = ?1 OR channel LIKE ?1 || ':%') AND chat = ?2 AND COALESCE(thread, '') = ?3";
    let found = |table_filter: &str| c.query_row(&format!("SELECT 1 FROM {table_filter} AND {w} LIMIT 1"), rusqlite::params![l.base, l.chat, thread], |_| Ok(())).is_ok();
    // a held turn has a resume scheduled (a passing failure, the Topics follow, the quota): its notice is not an answer, but
    // the answer is still coming; once the resumes are over the turn closes and the beat may start
    found("turns WHERE status IN ('pending', 'held')") || found("bg_jobs WHERE state = 'running'")
}

impl TurnQueue {
    /// One pass of the owner-unanswered beat. `now` in milliseconds, like `bg_tick`.
    pub(crate) fn owner_beats(self: &Arc<Self>, now: i64) {
        let night = chrono::DateTime::from_timestamp_millis(now).is_some_and(crate::cron::is_night);
        for l in last_lines(&self.db, now) {
            if !l.who.ends_with("proprietario") || l.text.trim_start().starts_with(SYSTEM_RESUME) || now - l.t < WAIT_MS || now - l.t >= MAX_AGE_MS {
                continue;
            }
            let ours = self.our_bot_ids(&l.base);
            if is_acknowledgement(&l.text) || tags_only_others(&ours, &l.text) {
                continue;
            }
            if answered_in_thread(&self.db, &l) {
                continue;
            }
            let Some((turn_id, key, channel, chat_type, status, meta)) = turn_of(&self.db, &l) else { continue };
            if status == "pending" || status == "held" || busy(&self.db, &l) || crate::turn::noted(&self.db, "proprietario_battito", turn_id) {
                continue;
            }
            let named_us = crate::tags::mentions_our_bot(&self.ours_of(&l.base), &l.text);
            if !named_us && crate::turn::shared_chat_at(&self.db, &channel, &l.chat, l.thread.as_deref(), &chat_type, &ours, now) {
                continue;
            }
            if night && !owner_awake_chat(&self.db, &channel, &l.chat, now) {
                continue;
            }
            // no quota: the round would fail in silence; nothing marked, it starts at the first tick after the block
            if crate::quota::active(&self.db, crate::quota::path_of(meta.walled), now).is_some() {
                continue;
            }
            let lane_key = (channel.clone(), l.chat.clone(), l.thread.clone());
            if !self.chat_beating.lock().unwrap().insert(lane_key.clone()) {
                continue;
            }
            let minutes = (now - l.t) / 60_000;
            // marked before it starts: a crash loses the round, never repeats it
            note(&self.db, "proprietario_battito", &format!("turno:{turn_id} {channel}:{} {minutes} min", l.chat));
            let prompt = owner_reminder(minutes, &l.text);
            let thread = l.thread.clone();
            let chat = l.chat.clone();
            let me = Arc::clone(self);
            self.spawn_counted(async move {
                let lane = Arc::clone(me.rounds.lock().unwrap().entry(turn_id).or_default());
                let _lane = lane.lock().await;
                let before: i64 = me.db.lock().unwrap().query_row("SELECT COALESCE(MAX(id), 0) FROM outbox", [], |r| r.get(0)).unwrap_or(0);
                let tag = format!("battito proprietario {turn_id}");
                let answer = me.ask_turn(turn_id, &key, &channel, &chat, thread.as_deref(), &chat_type, meta, &tag, &prompt).await;
                let sent = me.db.lock().unwrap()
                    .query_row("SELECT COUNT(*) FROM outbox WHERE origin = ?1 AND id > ?2", (format!("invio:{turn_id}"), before), |r| r.get::<_, i64>(0))
                    .unwrap_or(0) > 0;
                match &answer {
                    // the quota block opened during the round: the beat is given back
                    Err(e) if crate::quota::is_quota_error(e) => {
                        let _ = me.db.lock().unwrap().execute("DELETE FROM log WHERE what = 'proprietario_battito' AND detail LIKE ?1", [format!("turno:{turn_id} %")]);
                        note(&me.db, "proprietario_battito_quota", &format!("turno:{turn_id} {channel}:{chat}"));
                    }
                    _ if sent => {}
                    // the final text of the round is the answer, as in `ask_owner_again`
                    Ok(a) if !matches!(crate::policy::decide(a), crate::policy::Verdict::Cancel(_)) => {
                        let m = crate::outbox::Message { channel: &channel, chat: &chat, thread: thread.as_deref(), text: a, origin: &format!("turno:{turn_id}"), media: None };
                        me.outbox.enqueue_keyed(m, &format!("turno:{turn_id}:battito"));
                    }
                    _ => note(&me.db, "proprietario_battito_muto", &format!("turno:{turn_id} {channel}:{chat} {}", answer.as_ref().err().cloned().unwrap_or_default())),
                }
                me.chat_beating.lock().unwrap().remove(&(channel.clone(), chat.clone(), thread.clone()));
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acknowledgements_are_short_closing_words_without_a_question() {
        for t in ["ok", "Ok!", "perfetto grazie", "grazie mille", "certo", "sì", "va bene", "👍", "ok 👍", "<@1> ok", "Perfetto, grazie!"] {
            assert!(is_acknowledgement(t), "{t}");
        }
        for t in ["ok?", "fatto. il cavo è sul windows", "ok rifallo", "va bene ma cambia il titolo", "", "perfetto, ora manda la mail a tutti"] {
            assert!(!is_acknowledgement(t), "{t}");
        }
    }

    #[test]
    fn a_tag_to_a_person_is_not_for_us_a_tag_to_one_of_ours_is() {
        let ours = vec!["111".to_string()];
        assert!(tags_only_others(&ours, "<@333> attende te"));
        assert!(!tags_only_others(&ours, "<@111> <@333> guardate"));
        assert!(!tags_only_others(&ours, "fatto"));
    }

    #[test]
    fn a_turn_moved_into_a_thread_is_found_from_the_main_channel_message() {
        let db = crate::store::open(":memory:").unwrap();
        {
            let c = db.lock().unwrap();
            c.execute(
                "INSERT INTO threads (marker, channel, chat, thread, title, link, origin, created) VALUES ('m1', 'discord', '111', 't9', 'x', '', 'o', 1)",
                [],
            )
            .unwrap();
            c.execute(
                "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('k', 'discord', '111', 't9', 'group', '', 'failed', 100, '{\"owner\":true}')",
                [],
            )
            .unwrap();
        }
        let l = Last { base: "discord".into(), chat: "111".into(), thread: None, t: 100, who: "proprietario".into(), text: "ciao".into() };
        assert!(turn_of(&db, &l).is_some());
    }

    #[test]
    fn a_main_channel_message_answered_in_a_later_thread_is_not_unanswered() {
        let db = crate::store::open(":memory:").unwrap();
        let ins = |thread: Option<&str>, t: i64, who: &str| {
            db.lock()
                .unwrap()
                .execute("INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES ('discord', '111', ?1, ?2, ?3, 'x')", rusqlite::params![thread, t, who])
                .unwrap();
        };
        ins(None, 100, "proprietario");
        let l = Last { base: "discord".into(), chat: "111".into(), thread: None, t: 100, who: "proprietario".into(), text: "ciao".into() };
        assert!(!answered_in_thread(&db, &l));
        ins(Some("t9"), 150, "Jarvis");
        assert!(answered_in_thread(&db, &l));
    }
}
