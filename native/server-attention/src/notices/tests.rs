//! The cases of `server/notices/notices.test.ts` that decide what a window hears.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::person_announce::announce_for_each_person;
use super::preferences::{notice_person_of, read_notice_preference};
use super::routing::{route_notice, NoticePreference};
use super::{notice_type_of_subject, NoticeType};

/// `2026-12-23T00:00:00Z`.
const MIDNIGHT: i64 = 1_797_984_000_000;
const MINUTE: i64 = 60_000;

/// An owner, Giulia with a paired phone, a guest's phone; the table of the real migration.
fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../../../../server/db/migrations/20261223135516-notice-preferences.sql")).unwrap();
    db.execute_batch(
        "CREATE TABLE devices (id TEXT, person_id TEXT);
         CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
         INSERT INTO installation_owners VALUES ('me', 1);
         INSERT INTO devices VALUES ('phone-giulia', 'giulia'), ('phone-guest', NULL);",
    )
    .unwrap();
    db
}

fn frame() -> Value {
    json!({ "type": "attention:updated", "live": true, "row": {}, "announce": { "title": "T", "body": "B", "tag": "t", "url": "/", "noticeType": "decide" } })
}

#[test]
fn one_classification_the_bells() {
    let of = |subject: &str, state: &str, failed: bool| notice_type_of_subject(subject, state, failed).as_str();
    assert_eq!(of("topic:a", "needs-you", false), "decide");
    assert_eq!(of("task:a", "needs-you", false), "decide");
    assert_eq!(of("job:a", "finished", false), "broken");
    assert_eq!(of("topic:a", "finished", false), "finished");
    assert_eq!(of("topic:a", "finished", true), "broken");
}

#[test]
fn a_choice_reaches_the_windows_of_its_person_and_the_others_keep_theirs() {
    let db = db();
    db.execute("INSERT INTO notice_preferences VALUES ('me','decide',0,1,1,'low',80,3,NULL,NULL,NULL,'x')", []).unwrap();
    let mut own = announce_for_each_person(&frame(), MIDNIGHT).unwrap();
    let mut route = |device: Option<&str>| own.of(&db, device, "UTC")["announce"]["route"].clone();
    let mine = json!({ "mac": false, "phone": true, "sound": { "id": "low", "volume": 80, "repeat": 3 } });
    let usual = json!({ "mac": true, "phone": true, "sound": { "id": "classic", "volume": 50, "repeat": 1 } });
    assert_eq!(route(None), mine);
    assert_eq!(route(Some("phone-giulia")), usual);
    // A device with no person follows the owner: the guest key belongs to the routes.
    assert_eq!(route(Some("phone-guest")), mine);
    assert_eq!(notice_person_of(&db, Some("phone-giulia")), "giulia");
}

#[test]
fn nothing_announced_goes_out_as_it_is() {
    assert!(announce_for_each_person(&json!({ "type": "attention:init", "rows": [] }), 0).is_none());
    assert!(announce_for_each_person(&json!({ "type": "attention:updated", "row": {} }), 0).is_none());
    assert!(announce_for_each_person(&json!({ "type": "attention:updated", "announce": { "title": "T" } }), 0).is_none());
}

#[test]
fn a_row_the_server_cannot_read_counts_as_the_default() {
    let db = db();
    db.execute("INSERT INTO notice_preferences VALUES ('me','look',0,0,0,'gong',50,1,NULL,NULL,NULL,'x')", []).unwrap();
    // A sound this release does not know is the usual one; the rest of the row holds.
    let known = read_notice_preference(&db, "me", NoticeType::Look);
    assert_eq!((known.mac, known.sound.on, known.sound.sound.id.as_str()), (false, false, "classic"));
    db.execute_batch("ALTER TABLE notice_preferences RENAME TO away").unwrap();
    assert_eq!(read_notice_preference(&db, "me", NoticeType::Look), NoticePreference::default());
}

#[test]
fn the_quiet_hours_stop_the_sound_not_the_notice_across_midnight_too() {
    let db = db();
    db.execute("INSERT INTO notice_preferences VALUES ('me','decide',1,1,1,'classic',50,1,'22:00','08:00','UTC','x')", []).unwrap();
    let preference = read_notice_preference(&db, "me", NoticeType::Decide);
    let at = |minute: i64| route_notice(false, false, &preference, MIDNIGHT + minute * MINUTE, "UTC");
    let night = at(23 * 60);
    assert_eq!((night.announce, night.push, night.route.mac, night.route.phone, night.route.sound), (true, true, true, true, None));
    assert!(at(7 * 60 + 59).route.sound.is_none());
    assert!(at(8 * 60).route.sound.is_some());
}

#[test]
fn silenced_says_nothing_and_born_seen_only_holds_the_push() {
    let usual = NoticePreference::default();
    let silenced = route_notice(true, false, &usual, 0, "UTC");
    assert_eq!((silenced.announce, silenced.push), (false, false));
    let seen = route_notice(false, true, &usual, 0, "UTC");
    assert_eq!((seen.announce, seen.push), (true, false));
}
