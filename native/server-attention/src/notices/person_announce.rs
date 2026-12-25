//! `server/notices/person-announce.ts`: one announce, as each person hears it.
//! The frame is the same for everybody, `announce.route` is what THAT person's
//! preferences say of it, so nobody receives the preferences of another.

use std::collections::HashMap;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use super::preferences::{notice_person_of, read_notice_preference};
use super::routing::route_notice;
use super::types::NoticeType;

pub struct PersonAnnounce {
    frame: Value,
    kind: NoticeType,
    at: i64,
    by_person: HashMap<String, Value>,
}

/// `None` when the frame announces nothing: it goes out as it is. `at` in ms.
pub fn announce_for_each_person(frame: &Value, at: i64) -> Option<PersonAnnounce> {
    if frame["type"] != "attention:updated" || !frame["announce"].is_object() {
        return None;
    }
    let kind = NoticeType::parse(frame["announce"]["noticeType"].as_str()?)?;
    Some(PersonAnnounce { frame: frame.clone(), kind, at, by_person: HashMap::new() })
}

impl PersonAnnounce {
    /// The frame for the windows of the person behind `device_id`.
    pub fn of(&mut self, db: &Connection, device_id: Option<&str>, device_zone: &str) -> Value {
        let person = notice_person_of(db, device_id, false);
        let Self { frame, kind, at, by_person } = self;
        by_person
            .entry(person)
            .or_insert_with_key(|person| {
                let preference = read_notice_preference(db, person, *kind);
                let decision = route_notice(false, false, &preference, *at, device_zone);
                let mut own = frame.clone();
                own["announce"]["route"] = serde_json::to_value(decision.route).unwrap_or(Value::Null);
                own
            })
            .clone()
    }
}
