use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use topics_server_attention::api::{badge_count, collect_needs_you, AttentionStore, TurnEnd};
use topics_server_attention::notices::preferences::notice_person_of;
use topics_server_hub::local::{Admission, LocalHub};
use topics_server_hub::wire::{Decoder, Message};
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use super::notices::{locked, owner_alert, waiting_cards};
use crate::App;

/// The app on a freshly migrated database in a folder of its own.
fn app(name: &str) -> Arc<App> {
    let dir = std::env::temp_dir().join(format!("wire-attention-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let path = database.opened().path.clone();
    database.close(&SystemEnv).unwrap();
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: dir.clone(),
        data_dir: dir.clone(),
        caller: Caller::unknown(),
        bun: bun.clone(),
        events: Events::new(bun),
    };
    App::build(ctx, dir, 0)
}

/// On the same examples the phone says the number the Board says (`client/src/lib/personWait.test.ts`).
/// @covers HOLD-31, HUBBR-06
#[test]
fn the_badge_counts_the_cards_the_board_counts() {
    let table: Value = serde_json::from_str(include_str!("../../../../../shared/person-wait.cases.json")).unwrap();
    let now = topics_server_tasks::pure::js_text::date_parse(table["now"].as_str().unwrap()).unwrap();
    let badge = |more: &[Value]| {
        let cards = table["cases"].as_array().unwrap().iter().map(|case| &case["card"]).chain(more);
        let cards: Vec<_> = cards.map(|card| serde_json::from_value(card.clone()).unwrap()).collect();
        badge_count("lit", &collect_needs_you(&waiting_cards(&cards, now), &[], &[], &[], &|_| None), now)
    };
    let again = |name: &str| {
        let mut card = table["cases"].as_array().unwrap().iter().find(|case| case["name"] == name).unwrap()["card"].clone();
        card["id"] = json!(format!("more {name}"));
        card
    };
    let count = table["count"].as_i64().unwrap();
    assert_eq!(badge(&[]), count);
    assert_eq!(badge(&[again("a question with no class")]), count + 1);
    assert_eq!(badge(&[again("a wait for somebody, with no question in its note"), again("a bare merge order")]), count);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_owner_alert_rings_once_a_day() {
    let app = app("alert");
    let first = owner_alert(&app, "system:mail", "mail-test", "A title", "Some words").await;
    let second = owner_alert(&app, "system:mail", "mail-test", "A title", "Some words").await;
    assert_eq!((first.as_str(), second.as_str()), ("sent", "already-today"));
}

/// A wait kept in the database is on the chat's state again after a start.
#[tokio::test(flavor = "multi_thread")]
async fn the_external_waits_come_back_at_the_start() {
    let app = app("waits");
    let db = Connection::open(app.ctx.data_dir.join("topics.db")).unwrap();
    db.execute_batch(
        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t1', 'A chat', 'a-chat', 'key-1', '2026-01-01', '2026-01-01');
         INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at)
         VALUES ('w1', 'key-1', 'example/example', 7, 'merged', '2999-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
    )
    .unwrap();
    super::boot::start(&app);
    let store = app.services.get::<Mutex<AttentionStore>>();
    for _ in 0..100 {
        let row = locked(&store).get_attention("topic:t1");
        if row["background"].as_array().is_some_and(|tasks| tasks.iter().any(|t| t["kind"] == "pr")) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the pull request wait never reached the state: {}", locked(&store).get_attention("topic:t1"));
}

/// `announce.route` reaches each window as its own person chose.
#[tokio::test(flavor = "multi_thread")]
async fn an_announce_reaches_each_window_with_the_route_of_its_person() {
    let app = app("route");
    let db = Connection::open(app.ctx.data_dir.join("topics.db")).unwrap();
    let owner = notice_person_of(&db, None, false);
    db.execute(
        "INSERT INTO notice_preferences (person_id, type, mac, phone, sound, updated_at) VALUES (?1, 'finished', 0, 1, 0, '2026-01-01')",
        [&owner],
    )
    .unwrap();
    let hub = app.services.get::<LocalHub>();
    let (mut window, server) = tokio::io::duplex(1 << 20);
    tokio::spawn({
        let hub = (*hub).clone();
        async move { hub.serve(server, Admission::default()).await }
    });
    let mut decoder = Decoder::new(false, true, 1 << 22);
    let mut published = false;
    loop {
        let message = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(message) = decoder.next_message().expect("a well formed frame") {
                    return message;
                }
                assert!(window.read_buf(&mut decoder.buffer).await.expect("a read") > 0, "closed");
            }
        })
        .await
        .expect("a frame in time");
        let Message::Data(data) = message else { continue };
        let frame: Value = serde_json::from_slice(&data).unwrap();
        if frame["type"] == "attention:updated" {
            assert_eq!(frame["announce"]["route"], json!({ "mac": false, "phone": true, "sound": null }));
            return;
        }
        // Published once the window is greeted.
        if !published {
            published = true;
            hub.broadcast_to_all(json!({ "type": "attention:updated", "row": {}, "announce": { "title": "T", "noticeType": "finished" } }));
        }
    }
}

/// The store and the question bridge own no timer: the wiring runs them.
#[tokio::test(flavor = "multi_thread")]
async fn a_wait_nobody_answers_expires_and_a_finished_task_announces() {
    use topics_server_shared::server::ask_user_bridge::{AskUserBridge, AskUserBridgeOptions};

    let app = app("timers");
    let bridge = app.services.get::<AskUserBridge>();
    let (tell, expired) = tokio::sync::oneshot::channel();
    let options = AskUserBridgeOptions { timeout_ms: Some(50), ..Default::default() };
    bridge.wait_for_answer("topic:a", options, move |answer| {
        let _ = tell.send(answer.map_err(|e| e.code));
    });
    crate::wire::chat_api::start(&app);
    let answer = tokio::time::timeout(Duration::from_secs(10), expired).await.expect("the bridge timer runs").unwrap();
    assert_eq!(answer.err(), Some("timeout"));

    let store = app.services.get::<Mutex<AttentionStore>>();
    let tasks = json!({ "b": { "kind": "bash", "label": "x", "startedAt": "2026-01-01T00:00:00.000Z" } });
    let end = TurnEnd { turn_id: Some("m1".into()), outcome: Some("done".into()), background: tasks.as_object().cloned(), ..Default::default() };
    locked(&store).turn_ended("topic:a", end);
    assert!(locked(&store).finish_background_tasks("topic:a", &["b".to_string()], true));
    assert!(locked(&store).next_timer().is_some());
    super::notices::start(&app);
    for _ in 0..200 {
        if locked(&store).next_timer().is_none() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the attention timer never fired");
}

/// The hub dropped the frames: a chat stayed "waiting" until the next beat of two
/// seconds, and a pull request wait announced nothing at all.
#[tokio::test(flavor = "multi_thread")]
async fn a_frame_about_a_wait_asks_for_a_reading_at_once() {
    let app = crate::wire::nodes::test_app("wait-frame");
    let nudge = app.services.get::<super::boot::WaitsNudge>();
    let asked = |wait: u64| tokio::time::timeout(Duration::from_millis(wait), nudge.0.notified());
    super::external_wait_frame(&app, &json!({ "type": "task:usage-live" }));
    assert!(asked(50).await.is_err(), "a frame that moves no wait");
    app.services.get::<LocalHub>().broadcast_to_all(json!({ "type": "local-wait:changed", "waitId": "w" }));
    assert!(asked(500).await.is_ok(), "nobody asked for a reading");
}

/// The chats that name the person are in the number: once each, never beside their own question or card, and only
/// those that name THIS person in a chat still here.
/// @covers HOLD-31, HUBBR-06
#[tokio::test(flavor = "multi_thread")]
async fn the_badge_counts_the_chats_that_wait_for_the_person_by_name() {
    let app = app("named");
    let db = Connection::open(app.ctx.data_dir.join("topics.db")).unwrap();
    db.execute_batch(
        "PRAGMA foreign_keys = OFF;
         DELETE FROM installation_owners;
         INSERT INTO people (id, display_name, created_at, origin, rev, updated_at) VALUES ('me', 'Sam Rossi', 1, 'local', 1, 1);
         INSERT INTO installation_owners (person_id, added_at, is_default) VALUES ('me', 1, 1);
         INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES
           ('named', 'Named', 'named', 'k1', '2026-01-01', '2026-01-01', 0), ('other', 'Other', 'other', 'k2', '2026-01-01', '2026-01-01', 0),
           ('event', 'Event', 'event', 'k3', '2026-01-01', '2026-01-01', 0), ('gone', 'Gone', 'gone', 'k4', '2026-01-01', '2026-01-01', 1),
           ('asks', 'Asks', 'asks', 'k5', '2026-01-01', '2026-01-01', 0), ('carded', 'Carded', 'carded', 'k6', '2026-01-01', '2026-01-01', 0),
           ('stopped', 'Stopped', 'stopped', 'k7', '2026-01-01', '2026-01-01', 0);",
    )
    .unwrap();
    let person = |label: &str| json!({ "phase": "waiting", "waits": [{ "key": "p", "kind": "person", "label": label }] });
    let states = json!({
        "named": person("Sam: check"), "other": person("Ada: the prices"), "gone": person("Sam: old"), "asks": person("Sam: and this"),
        "carded": person("Sam: the card"), "stopped": person("Sam: go on"),
        "event": { "phase": "waiting", "waits": [{ "key": "pr:a/b#1", "kind": "pr", "label": "" }] },
    });
    let tasks: Vec<_> = vec![serde_json::from_value(json!({ "id": "c1", "status": "review", "assignedTopicId": "carded", "waitOnPerson": { "reason": "review" } })).unwrap()];
    let questions = vec![json!({ "topicId": "asks", "id": "q1" })];
    // The chat already stopped on a question has its row from the store.
    let had = vec![json!({ "key": "topic:stopped", "source": "chat", "title": "Stopped", "reason": "chat", "since": 1 })];
    let keys = |rows: Vec<Value>| {
        let mut keys: Vec<String> = rows.iter().map(|r| r["key"].as_str().unwrap().to_string()).collect();
        keys.sort();
        keys
    };
    let rows = super::notices::named_rows(&db, had.clone(), &states, &tasks, &questions);
    assert_eq!(keys(rows.clone()), ["topic:named", "topic:stopped"]);
    assert_eq!(badge_count("lit", &rows, 0), 2);
    assert_eq!(badge_count("needs-you", &rows, 0), 2);
    // With no name for the owner nobody is named.
    db.execute_batch("DELETE FROM installation_owners;").unwrap();
    assert_eq!(keys(super::notices::named_rows(&db, had, &states, &tasks, &questions)), ["topic:stopped"]);
}
