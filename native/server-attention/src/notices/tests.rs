use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::own_sound::*;
use super::preferences::*;
use super::routing::*;
use super::test_notice::*;
use super::types::*;
use crate::api::DeliverySummary;

/// The tables of `20261223135516-notice-preferences.sql` and `20261231102500-notice-own-sounds.sql`, and what it is read beside.
pub(crate) const SCHEMA: &str = "
CREATE TABLE devices (id TEXT PRIMARY KEY, person_id TEXT, revoked_at TEXT);
CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
CREATE TABLE notice_preferences (
  person_id TEXT NOT NULL, type TEXT NOT NULL,
  mac INTEGER NOT NULL DEFAULT 1, phone INTEGER NOT NULL DEFAULT 1, sound INTEGER NOT NULL DEFAULT 1,
  sound_id TEXT NOT NULL DEFAULT 'classic', sound_volume INTEGER NOT NULL DEFAULT 50, sound_repeat INTEGER NOT NULL DEFAULT 1, sound_again_min INTEGER,
  quiet_from TEXT, quiet_to TEXT, quiet_tz TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (person_id, type));
CREATE TABLE notice_own_sounds (person_id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, wav BLOB NOT NULL, updated_at TEXT NOT NULL);
";

/// 2026-01-01T23:00:00Z.
const LATE: i64 = 1_767_308_400_000;

fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    db
}

#[test]
fn a_subject_has_the_type_of_its_bell_group() {
    assert_eq!(notice_type_of_subject("topic:a", true, false), NoticeType::Decide);
    assert_eq!(notice_type_of_subject("job:1", false, false), NoticeType::Broken);
    assert_eq!(notice_type_of_subject("topic:a", false, false), NoticeType::Finished);
    assert_eq!(notice_type_of_subject("topic:a", false, true), NoticeType::Broken);
}

#[test]
fn computers_are_the_mac_channel_and_the_unknown_is_a_phone() {
    let of = notice_channel_of_device;
    for mac in ["Mozilla/5.0 (Macintosh; Intel Mac OS X)", "Windows NT", "X11; CrOS", "X11; Linux x86_64", "Mac"] {
        assert_eq!(of(Some(mac)), NoticeDeviceChannel::Mac, "{mac}");
    }
    for phone in ["iPhone; like Mac OS X", "Linux; Android 14", "emacs", "Dispositivo", ""] {
        assert_eq!(of(Some(phone)), NoticeDeviceChannel::Phone, "{phone}");
    }
    assert_eq!(of(None), NoticeDeviceChannel::Phone);
}

#[test]
fn silenced_says_nothing_born_seen_pushes_nothing_quiet_hours_stop_the_sound() {
    let mut preference = NoticePreference::default();
    let route = |silenced, seen, p: &NoticePreference| route_notice(silenced, seen, p, LATE, "UTC");
    let silenced = route(true, false, &preference);
    assert!(!silenced.announce && !silenced.push && !silenced.route.mac && silenced.route.sound.is_none());
    let seen = route(false, true, &preference);
    assert!(seen.announce && !seen.push && seen.route.sound.is_some());
    preference = patch_notice_preference(&preference, &json!({ "sound": { "quietHours": { "from": "22:00", "to": "08:00" } } }), NoticeType::Decide).unwrap();
    let quiet = route(false, false, &preference);
    assert!(quiet.push && quiet.route.mac && quiet.route.sound.is_none());
}

#[test]
fn a_person_is_the_devices_own_else_the_owner_and_a_guest_has_a_key_of_its_own() {
    let db = db();
    assert_eq!(notice_person_of(&db, None, false), "owner");
    db.execute_batch("INSERT INTO installation_owners VALUES ('ada', 1); INSERT INTO devices (id, person_id) VALUES ('d1', 'bob'), ('d2', NULL);").unwrap();
    assert_eq!(notice_person_of(&db, Some("d1"), true), "bob");
    assert_eq!(notice_person_of(&db, Some("d2"), false), "ada");
    assert_eq!(notice_person_of(&db, Some("d2"), true), "device:d2");
}

#[test]
fn preferences_are_patched_written_and_read_back_and_default_when_unreadable() {
    let db = db();
    let default = read_notice_preference(&db, "ada", NoticeType::Look);
    assert_eq!(default, NoticePreference::default());
    let patch = json!({ "mac": false, "sound": { "id": "low", "volume": 80, "repeat": 3, "on": false, "quietHours": { "from": "22:00", "to": "7:00", "tz": "Europe/Rome" } } });
    let next = patch_notice_preference(&default, &patch, NoticeType::Quota).unwrap();
    write_notice_preference(&db, "ada", NoticeType::Look, &next, "2026-01-01T00:00:00.000Z").unwrap();
    assert_eq!(read_notice_preference(&db, "ada", NoticeType::Look), next);
    db.execute("UPDATE notice_preferences SET sound_id = 'later'", []).unwrap();
    assert_eq!(read_notice_preference(&db, "ada", NoticeType::Look).sound.sound.id, "classic");
    // Before main's migration runs there is no table: the defaults.
    assert_eq!(read_notice_preference(&Connection::open_in_memory().unwrap(), "ada", NoticeType::Look), default);
}

#[test]
fn a_patch_that_is_not_one_is_refused_with_its_reason() {
    let current = NoticePreference::default();
    for (patch, why) in [
        (json!({}), "nothing to update"),
        (json!({ "mac": 1 }), "mac must be a boolean"),
        (json!({ "color": true }), "unknown field: color"),
        (json!({ "sound": [] }), "sound must be an object"),
        (json!({ "sound": { "volume": 101 } }), "sound.volume must be a whole number from 0 to 100"),
        (json!({ "sound": { "repeat": 0 } }), "sound.repeat must be a whole number from 1 to 5"),
        (json!({ "sound": { "id": "bell" } }), "sound.id must be one of: glow, drop, wood, chime, string, breath, beacon, steps, classic, own"),
        (json!({ "sound": { "quietHours": { "from": "25:00", "to": "1:00" } } }), "sound.quietHours must be null or { from: \"22:00\", to: \"08:00\", tz? }"),
    ] {
        assert_eq!(patch_notice_preference(&current, &patch, NoticeType::Quota).unwrap_err(), why);
    }
}

#[test]
fn a_sound_that_left_stands_for_its_nearest_stored_or_received() {
    let db = db();
    db.execute_batch("INSERT INTO notice_preferences (person_id, type, sound_id, updated_at) VALUES ('ada', 'look', 'low', 'x'), ('ada', 'quota', 'gong', 'x');").unwrap();
    assert_eq!(read_notice_preference(&db, "ada", NoticeType::Look).sound.sound.id, "beacon");
    assert_eq!(read_notice_preference(&db, "ada", NoticeType::Quota).sound.sound.id, "classic");
    let patched = patch_notice_preference(&NoticePreference::default(), &json!({ "sound": { "id": "rise" } }), NoticeType::Look).unwrap();
    assert_eq!(patched.sound.sound.id, "chime");
}

/// A WAV of `samples` silent samples, as the client writes it.
fn wav(samples: u32, rate: u32) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend(b"RIFF");
    b.extend((36 + samples * 2).to_le_bytes());
    b.extend(b"WAVEfmt ");
    b.extend(16u32.to_le_bytes());
    b.extend([1, 0, 1, 0]);
    b.extend(rate.to_le_bytes());
    b.extend((rate * 2).to_le_bytes());
    b.extend([2, 0, 16, 0]);
    b.extend(b"data");
    b.extend((samples * 2).to_le_bytes());
    b.resize(b.len() + samples as usize * 2, 0);
    b
}

#[test]
fn an_own_sound_is_kept_per_person_and_only_in_its_one_shape() {
    let db = db();
    let encode = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
    let of = |name: &str, b: &[u8]| parse_own_sound(&json!({ "name": name, "wav": encode(b) }));
    let good = of(" Bell ", &wav(5 * 44_100, 44_100)).unwrap();
    assert_eq!(good.name, "Bell");
    for wrong in [wav(5 * 44_100 + 1, 44_100), wav(10, 48_000), wav(0, 44_100), b"ID3 not a wav".to_vec()] {
        assert!(of("Bell", &wrong).unwrap_err().starts_with("wav must be"));
    }
    for name in ["", "  ", &"x".repeat(81)] {
        assert!(of(name, &wav(10, 44_100)).unwrap_err().starts_with("name must be"));
    }
    assert_eq!(read_own_sound_name(&db, "ada"), None);
    write_own_sound(&db, "ada", &good, "now").unwrap();
    assert_eq!(read_own_sound_name(&db, "ada").as_deref(), Some("Bell"));
    assert_eq!(read_own_sound_wav(&db, "ada").unwrap(), Some(good.wav));
    assert_eq!(read_own_sound_wav(&db, "bob").unwrap(), None);
}

fn one(delivered: usize) -> DeliverySummary {
    DeliverySummary { delivered, ..Default::default() }
}

fn test_of(person: &str, now_ms: i64) -> Test<'_> {
    Test { person_id: person, notice: NoticeType::Look, only: None, preference: NoticePreference::default(), now_ms, device_zone: "UTC" }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_test_reports_what_each_channel_answered() {
    let tester = std::sync::Arc::new(NoticeTester::with_wait(Duration::from_secs(5)));
    let (frames, mut sent) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let answering = tester.clone();
    let window = tokio::spawn(async move {
        let frame = sent.recv().await.unwrap();
        assert_eq!(frame["type"], "notice:test");
        let id = frame["id"].as_str().unwrap();
        assert!(!answering.answer("bob", id, &json!("delivered"), &json!("off")));
        assert!(!answering.answer("ada", id, &json!("quiet"), &json!("off")));
        assert!(answering.answer("ada", id, &json!("denied"), &json!("delivered")));
    });
    let send = move |_: &str, frame: Value| usize::from(frames.send(frame).is_ok());
    let result = tester.send(test_of("ada", LATE), send, |_, _, channel| async move { Ok(one(usize::from(channel == NoticeDeviceChannel::Phone))) }).await;
    window.await.unwrap();
    assert_eq!(result.ok(), Some(NoticeTestResult { mac: "denied".into(), phone: "delivered".into(), sound: "delivered".into() }));
}

#[tokio::test]
async fn with_no_window_the_push_answers_and_the_seventh_test_waits() {
    let tester = NoticeTester::default();
    let push = |_, _, _| async { Ok(one(0)) };
    let first = tester.send(test_of("ada", LATE), |_, _| 0, push).await.ok();
    assert_eq!(first, Some(NoticeTestResult { mac: "no_device".into(), phone: "no_device".into(), sound: "no_device".into() }));
    for _ in 0..5 {
        assert!(tester.send(test_of("ada", LATE + 1), |_, _| 0, push).await.is_ok());
    }
    let refused = tester.send(test_of("ada", LATE + 2), |_, _| 0, push).await.err().map(|e| e.retry_after_ms);
    assert_eq!(refused, Some(59_998));
    assert!(tester.send(test_of("bob", LATE + 2), |_, _| 0, push).await.is_ok());
}

#[tokio::test]
async fn a_test_for_one_channel_leaves_the_other_alone() {
    let tester = NoticeTester::default();
    let push = |_, _, _| async { Ok(one(1)) };
    let phone = Test { only: Some(NoticeDeviceChannel::Phone), ..test_of("ada", LATE) };
    let result = tester.send(phone, |_, _| panic!("no window is asked"), push).await.ok();
    assert_eq!(result, Some(NoticeTestResult { mac: "off".into(), phone: "delivered".into(), sound: "off".into() }));
    let mac = Test { only: Some(NoticeDeviceChannel::Mac), ..test_of("ada", LATE) };
    let result = tester.send(mac, |_, _| 0, push).await.ok().unwrap();
    assert_eq!((result.mac.as_str(), result.phone.as_str()), ("delivered", "off"));
}

/// NOTIF-ROUTE-07: chosen for «decide» alone, from 2, 5 or 15 minutes or never.
#[test]
fn ringing_again_is_for_decide_alone() {
    let db = db();
    let default = NoticePreference::default();
    let patch = |minutes: serde_json::Value, notice| patch_notice_preference(&default, &json!({ "sound": { "againMin": minutes } }), notice);
    for minutes in [2, 5, 15] {
        let next = patch(json!(minutes), NoticeType::Decide).unwrap();
        write_notice_preference(&db, "ada", NoticeType::Decide, &next, "now").unwrap();
        assert_eq!(read_notice_preference(&db, "ada", NoticeType::Decide).sound.again_min, Some(minutes));
    }
    assert_eq!(patch(json!(null), NoticeType::Decide).unwrap().sound.again_min, None);
    for wrong in [json!(0), json!(1), json!(10), json!(60), json!("5"), json!(true)] {
        assert!(patch(wrong.clone(), NoticeType::Decide).is_err(), "{wrong}");
    }
    for notice in NOTICE_TYPES.into_iter().filter(|t| *t != NoticeType::Decide) {
        assert!(patch(json!(5), notice).is_err() && patch(json!(null), notice).is_err());
    }
}
