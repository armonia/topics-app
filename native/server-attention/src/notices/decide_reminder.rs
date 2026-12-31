//! `server/notices/decide-reminder.ts`: «decide» rings again while a question
//! waits (NOTIF-ROUTE-07). The open questions are the attention store's own;
//! only each person's last round is kept here, in the database, so a restart
//! neither starts over nor rings in a burst. A ring is a sound alone.

use serde_json::{json, Value};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result};

use super::preferences::read_notice_preference;
use super::routing::route_notice;
use super::types::NoticeType;
use crate::api::{is_topic_silenced, task_id_of_subject, topic_id_of_subject, SilenceableTopic};
use crate::attention::js::parse_date;

/// A question rings for one hour from its first announce, then no more.
const DECIDE_CAP_MS: i64 = 60 * 60_000;
pub const TICK_MS: u64 = 5_000;
/// A round this late or less keeps its planned time, so the ticks add no drift.
const ON_TIME_MS: i64 = 2 * TICK_MS as i64;

pub struct Reminder<'a> {
    pub db: &'a Connection,
    pub now_ms: i64,
    /// The zone of quiet hours that name none.
    pub device_zone: &'a str,
    /// The board id of a project folder (`projectIdForPath`), which another crate owns.
    pub project_id_for_path: &'a dyn Fn(&str) -> String,
}

fn muted_projects(db: &Connection) -> Vec<String> {
    let raw = db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
    let parsed: Value = raw.and_then(|r| serde_json::from_str(&r).ok()).unwrap_or(Value::Null);
    parsed["mutedProjects"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

impl Reminder<'_> {
    /// Muted chat or project, read now. A card has no chat of its own: its project decides.
    fn is_silenced(&self, subject: &str, muted: &[String]) -> Result<bool> {
        if let Some(id) = topic_id_of_subject(subject) {
            let topic = self
                .db
                .query_row("SELECT archived, muted, project_path FROM topics WHERE id = ?", [id], |r| {
                    let flag = |i| r.get::<_, Option<i64>>(i).map(|v| Some(v.unwrap_or(0) != 0));
                    Ok(SilenceableTopic { archived: flag(0)?, muted: flag(1)?, project_path: r.get(2)? })
                })
                .optional()?;
            return Ok(is_topic_silenced(topic.as_ref(), muted));
        }
        let Some(id) = task_id_of_subject(subject).filter(|_| !muted.is_empty()) else { return Ok(false) };
        let card = self
            .db
            .query_row("SELECT t.project_id, p.path FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?", [id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .optional()?;
        Ok(card.is_some_and(|(project, folder)| muted.iter().any(|path| Some(path) == folder.as_ref() || project.as_deref() == Some((self.project_id_for_path)(path).as_str()))))
    }

    /// One look: the frames to send, `(person, frame)`, at most one per person
    /// whatever the number of open questions. `questions`: `(subject, first
    /// announced at)`, asked only when somebody wants to hear them again.
    pub fn ring_open_decisions(&self, questions: impl FnOnce() -> Vec<(String, String)>) -> Result<Vec<(String, Value)>> {
        let people: Vec<String> = self
            .db
            .prepare("SELECT person_id FROM notice_preferences WHERE type = 'decide' AND sound_again_min IS NOT NULL")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_>>()?;
        if people.is_empty() {
            return Ok(Vec::new());
        }
        let now = self.now_ms;
        let muted = muted_projects(self.db);
        let mut open = Vec::new();
        for (subject, asked_at) in questions() {
            let Some(asked) = parse_date(&asked_at) else { continue };
            if now - asked <= DECIDE_CAP_MS + ON_TIME_MS && !self.is_silenced(&subject, &muted)? {
                open.push(asked);
            }
        }
        // The newest question just rang its first notice: the round counts from there.
        let Some(newest) = open.iter().copied().max() else { return Ok(Vec::new()) };
        let mut rings = Vec::new();
        for person in people {
            let preference = read_notice_preference(self.db, &person, NoticeType::Decide);
            let Some(every) = preference.sound.again_min else { continue };
            let last: Option<String> = self.db.query_row("SELECT rang_at FROM notice_decide_rings WHERE person_id = ?", [&person], |r| r.get(0)).optional()?;
            let planned = newest.max(last.as_deref().and_then(parse_date).unwrap_or(0)) + every * 60_000;
            if now < planned {
                continue;
            }
            let round = if now - planned <= ON_TIME_MS { planned } else { now };
            if !open.iter().any(|asked| round - asked <= DECIDE_CAP_MS) {
                continue;
            }
            // The round is spent even when something keeps it quiet: nothing is made up later.
            self.db.execute("INSERT OR REPLACE INTO notice_decide_rings (person_id, rang_at) VALUES (?, ?)", params![person, iso_time(round)])?;
            let route = route_notice(false, false, &preference, now, self.device_zone).route;
            if let Some(sound) = route.sound.filter(|_| route.mac) {
                let frame = json!({ "type": "notice:ring", "id": format!("{person}@{round}"), "sound": sound });
                rings.push((person, frame));
            }
        }
        Ok(rings)
    }
}

#[cfg(test)]
mod tests;
