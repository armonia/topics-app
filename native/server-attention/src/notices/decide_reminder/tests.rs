//! `server/notices/decide-reminder.test.ts`: the attention store on a database
//! file with the real migrations, a fake clock, one case or more per rule.

use std::path::PathBuf;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use super::super::preferences::{patch_notice_preference, read_notice_preference, write_notice_preference};
use super::*;
use crate::attention::fake::Fake;
use crate::attention::store::{AttentionStore, BootReader};

const MIGRATIONS: [&str; 4] = [
    include_str!("../../../../../runtime/db/migrations/20261003214001-subject-attention.sql"),
    include_str!("../../../../../runtime/db/migrations/20261223135516-notice-preferences.sql"),
    include_str!("../../../../../runtime/db/migrations/20261231102500-notice-own-sounds.sql"),
    include_str!("../../../../../runtime/db/migrations/20261231113000-notice-decide-repeat.sql"),
];
/// What the reminder reads beside, with the columns it reads.
const BESIDE: &str = "CREATE TABLE topics (id TEXT PRIMARY KEY, archived INTEGER, muted INTEGER, project_path TEXT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT);
CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT);";

const MIN: i64 = 60_000;
/// 2026-01-01T10:00:00Z, and 07:41 of the same day.
const T0: i64 = 1_767_261_600_000;
const EARLY: i64 = T0 - 139 * MIN;

fn board_id(path: &str) -> String {
    format!("board:{path}")
}

struct Server {
    path: PathBuf,
    fake: Fake,
    store: AttentionStore,
    reader: Connection,
    start: i64,
    rings: Vec<(i64, Value)>,
}

fn connection(path: &PathBuf) -> Connection {
    Connection::open(path).unwrap()
}

impl Server {
    fn boot(path: PathBuf, now: i64, start: i64) -> Self {
        let fake = Fake::default();
        fake.world().now = now;
        fake.world().db = Some(connection(&path));
        let store = AttentionStore::new(Box::new(fake.clone()));
        let reader = connection(&path);
        Self { path, fake, store, reader, start, rings: Vec::new() }
    }

    fn at(name: &str, start: i64) -> Self {
        let dir = std::env::temp_dir().join(format!("decide-reminder-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("topics.db");
        let db = connection(&path);
        for sql in MIGRATIONS {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(BESIDE).unwrap();
        for id in ["a", "b"] {
            db.execute("INSERT INTO topics (id) VALUES (?)", [id]).unwrap();
        }
        Self::boot(path, start, start)
    }

    /// The server stops and comes back at `minute`: a new store that knows only the database.
    fn restart(mut self, minute: i64, cards: &[&str]) -> Self {
        let rings = std::mem::take(&mut self.rings);
        let now = self.fake.world().now.max(self.start + minute * MIN);
        let mut next = Self::boot(self.path.clone(), now, self.start);
        next.rings = rings;
        next.store.recompose_on_boot(&Cards(cards.iter().map(|id| json!({ "taskId": id, "status": "review", "since": "2026-01-01T10:00:00.000Z" })).collect())).unwrap();
        next
    }

    /// The timer of the server, up to `seconds` after the start.
    fn run_to_seconds(&mut self, seconds: i64) {
        while self.fake.world().now + TICK_MS as i64 <= self.start + seconds * 1_000 {
            self.fake.world().now += TICK_MS as i64;
            let now = self.fake.world().now;
            let reminder = Reminder { db: &self.reader, now_ms: now, device_zone: "UTC", project_id_for_path: &board_id };
            let store = &mut self.store;
            for (_, frame) in reminder.ring_open_decisions(|| store.open_questions()).unwrap() {
                self.rings.push((now, frame));
            }
        }
    }

    fn run_to(&mut self, minute: i64) {
        self.run_to_seconds(minute * 60);
    }

    fn ring_minutes(&self) -> Vec<i64> {
        self.rings.iter().map(|(at, _)| (at - self.start + MIN / 2) / MIN).collect()
    }

    fn choose(&self, sound: Value, mac: bool) {
        let current = read_notice_preference(&self.reader, "owner", NoticeType::Decide);
        let next = patch_notice_preference(&current, &json!({ "mac": mac, "sound": sound }), NoticeType::Decide).unwrap();
        write_notice_preference(&self.reader, "owner", NoticeType::Decide, &next, "now").unwrap();
    }

    fn every(&self, minutes: i64) {
        self.choose(json!({ "againMin": minutes }), true);
    }

    fn ask(&mut self, subject: &str, id: &str) {
        self.store.turn_started(subject, None, None);
        self.store.open_hold(subject, "ask", "question", id, Some("Which one?"), None);
    }

    fn card(&mut self, id: &str, project: &str) {
        self.reader.execute("INSERT OR REPLACE INTO tasks (id, project_id) VALUES (?, ?)", params![id, project]).unwrap();
        let card = json!({ "status": "review", "since": iso_time(self.fake.world().now) });
        self.store.set_card(&format!("task:{id}"), Some(&card));
    }

    fn mute_project(&self, path: &str) {
        let value = json!({ "mutedProjects": [path] }).to_string();
        self.reader.execute("INSERT OR REPLACE INTO ui_state (key, value) VALUES ('settings', ?)", [value]).unwrap();
    }

    fn asked_at(&self, subject: &str) -> Option<String> {
        self.reader.query_row("SELECT asked_at FROM subject_attention WHERE subject = ?", [subject], |r| r.get(0)).unwrap()
    }

    fn pushes(&self) -> usize {
        self.fake.world().log.iter().filter(|e| e[0] == "push").count()
    }
}

struct Cards(Vec<Value>);

impl BootReader for Cards {
    fn cards(&self) -> std::result::Result<Vec<Value>, String> {
        Ok(self.0.clone())
    }
}

#[test]
fn rule_1_off_unless_chosen() {
    let mut server = Server::at("off", T0);
    server.ask("topic:a", "q1");
    server.run_to(30);
    server.choose(json!({ "volume": 80, "repeat": 3 }), true);
    server.run_to(70);
    assert_eq!(read_notice_preference(&server.reader, "owner", NoticeType::Decide).sound.again_min, None);
    assert!(server.rings.is_empty());
}

#[test]
fn rule_2_it_stops_with_the_answer() {
    let mut server = Server::at("answer", T0);
    server.every(5);
    server.ask("topic:a", "q1");
    server.run_to(6);
    server.store.mark_seen(&[json!({ "subject": "topic:a", "epoch": 1, "turnAt": null })], false);
    server.run_to(11);
    assert_eq!(server.ring_minutes(), [5, 10], "having seen it is no answer");
    server.store.close_hold("topic:a", "ask");
    server.run_to(20);
    server.card("t1", "p1");
    server.store.set_card("task:t1", None);
    server.ask("topic:b", "q2");
    server.store.set_closed("topic:b", Some(true), None, None);
    server.run_to(50);
    assert_eq!(server.ring_minutes(), [5, 10]);
}

#[test]
fn rule_3_one_sound_per_round() {
    let mut server = Server::at("round", T0);
    server.every(5);
    server.ask("topic:a", "q1");
    server.run_to(1);
    server.ask("topic:b", "q2");
    server.run_to(2);
    server.card("t1", "p1");
    server.run_to(18);
    assert_eq!(server.ring_minutes(), [7, 12, 17]);
}

#[test]
fn rule_4_quiet_hours_make_no_sound_and_make_nothing_up() {
    let mut server = Server::at("quiet", EARLY);
    server.choose(json!({ "againMin": 5, "quietHours": { "from": "22:00", "to": "08:00", "tz": "UTC" } }), true);
    server.ask("topic:a", "q1");
    server.run_to(19);
    assert!(server.rings.is_empty());
    server.run_to(26);
    assert_eq!(server.ring_minutes(), [20, 25]);
}

#[test]
fn rule_4_sound_off_channel_off_muted_chat_or_project() {
    let quiet: [(&str, fn(&mut Server)); 4] = [
        ("sound-off", |s| s.choose(json!({ "againMin": 5, "on": false }), true)),
        ("mac-off", |s| s.choose(json!({ "againMin": 5 }), false)),
        ("muted-chat", |s| {
            s.every(5);
            s.reader.execute("UPDATE topics SET muted = 1", []).unwrap();
        }),
        ("muted-project", |s| {
            s.every(5);
            s.reader.execute("UPDATE topics SET project_path = '/work/alfa'", []).unwrap();
            s.mute_project("/work/alfa");
        }),
    ];
    for (name, set) in quiet {
        let mut server = Server::at(name, T0);
        set(&mut server);
        server.ask("topic:a", "q1");
        server.run_to(30);
        assert!(server.rings.is_empty(), "{name}");
    }
    let mut server = Server::at("muted-card", T0);
    server.every(5);
    server.reader.execute("INSERT INTO projects (id, path) VALUES ('p1', '/work/alfa')", []).unwrap();
    server.mute_project("/work/alfa");
    server.card("t1", "p1");
    server.card("t2", &board_id("/work/alfa"));
    server.run_to(30);
    assert!(server.rings.is_empty());
}

#[test]
fn rule_5_one_hour_at_most() {
    for (every, times) in [(2, 30), (5, 12), (15, 4)] {
        let mut server = Server::at(&format!("cap-{every}"), T0);
        server.every(every);
        server.ask("topic:a", "q1");
        server.run_to(120);
        assert_eq!(server.rings.len(), times, "every {every}");
        assert_eq!(server.ring_minutes().last(), Some(&60));
    }
}

#[test]
fn rule_6_the_start_and_the_last_round_are_read_back() {
    let mut server = Server::at("restart", T0);
    server.every(5);
    server.card("t1", "p1");
    server.run_to(7);
    let mut server = server.restart(7, &["t1"]);
    assert_eq!(server.asked_at("task:t1").as_deref(), Some("2026-01-01T10:00:00.000Z"));
    server.run_to(11);
    assert_eq!(server.ring_minutes(), [5, 10]);
}

#[test]
fn rule_6_missed_rounds_are_one_ring_and_only_when_due() {
    let mut server = Server::at("missed", T0);
    server.every(5);
    server.card("t1", "p1");
    server.run_to(6);
    let mut server = server.restart(28, &["t1"]);
    server.run_to(32);
    assert_eq!(server.ring_minutes(), [5, 28]);
    let mut server = server.restart(32, &["t1"]);
    server.run_to_seconds(32 * 60 + 30);
    assert_eq!(server.ring_minutes(), [5, 28], "no round is due");
    server.run_to(34);
    assert_eq!(server.ring_minutes(), [5, 28, 33]);
    let mut server = server.restart(90, &["t1"]);
    server.run_to(120);
    assert_eq!(server.ring_minutes(), [5, 28, 33], "past the hour");
}

#[test]
fn rule_6_a_question_said_again_by_its_bridge_keeps_its_first_start() {
    let mut server = Server::at("carried", T0);
    server.every(5);
    server.ask("topic:a", "old-process-id");
    let first = server.asked_at("topic:a");
    server.run_to(6);
    let mut server = server.restart(6, &[]);
    server.run_to(9);
    server.store.open_hold("topic:a", "ask", "question", "new-process-id", Some("Which one?"), None);
    assert_eq!(server.asked_at("topic:a"), first);
    server.run_to(11);
    assert_eq!(server.ring_minutes(), [5, 10]);
}

#[test]
fn rule_8_a_sound_and_nothing_else() {
    let mut server = Server::at("sound", T0);
    server.choose(json!({ "againMin": 2, "id": "beacon", "volume": 70, "repeat": 3 }), true);
    server.ask("topic:a", "q1");
    let first = server.pushes();
    server.run_to(5);
    assert_eq!(server.pushes(), first);
    assert_eq!(server.rings.len(), 2);
    assert_eq!(server.rings[0].1, json!({ "type": "notice:ring", "id": format!("owner@{}", T0 + 2 * MIN), "sound": { "id": "beacon", "volume": 70, "repeat": 3 } }));
}
