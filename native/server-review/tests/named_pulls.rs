//! The pull requests a chat only names are looked at by the round of the waits,
//! one time in four, and an end is told whoever asked (CHAT-CLOSE-02).

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use topics_server_core::Db;
use topics_server_review::api::ci::{NamedPulls, NewPrWait, PrReader, PrSnapshot, PrWaits, PR_WAITS_TABLE};
use topics_server_review::ports::ci::{Chats, Got, Wake};

type Boxed<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Default)]
struct World {
    asked: Mutex<Vec<i64>>,
    ended: Mutex<Vec<(String, i64, String)>>,
    woken: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl PrReader for World {
    async fn read(&self, _repo: &str, number: i64) -> Got<Option<PrSnapshot>> {
        self.asked.lock().unwrap().push(number);
        let state = if number == 1 { "OPEN" } else { "MERGED" };
        Ok(Some(PrSnapshot { state: state.into(), ..PrSnapshot::default() }))
    }
}

impl Chats for World {
    fn is_open<'s, 'k, 'z>(&'s self, _: &'k str) -> Boxed<'z, bool>
    where
        's: 'z,
        'k: 'z,
        Self: 'z,
    {
        Box::pin(async { true })
    }

    fn wake<'s, 'w, 'k, 't, 'z>(&'s self, _: &'w str, session_key: &'k str, _: Option<&'t str>) -> Boxed<'z, Got<Wake>>
    where
        's: 'z,
        'w: 'z,
        'k: 'z,
        't: 'z,
        Self: 'z,
    {
        self.woken.lock().unwrap().push(session_key.to_string());
        // A turn that does not end within the test.
        if session_key == "long" {
            return Box::pin(std::future::pending());
        }
        Box::pin(async { Ok(Wake::Done) })
    }
}

impl NamedPulls for World {
    fn watched(&self) -> Vec<(String, i64)> {
        vec![("o/named".into(), 1), ("o/named".into(), 2)]
    }
    fn ended(&self, repo: &str, number: i64, state: &str) {
        self.ended.lock().unwrap().push((repo.into(), number, state.into()));
    }
}

/// @covers PRWAIT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_named_pull_request_is_looked_at_and_its_end_is_told_with_nobody_woken() {
    let file = std::env::temp_dir().join(format!("named-pulls-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let schema = include_str!("../../../runtime/db/migrations/20261221182438-pr-waits.sql");
    topics_server_core::rusqlite::Connection::open(&file).unwrap().execute_batch(&format!("PRAGMA journal_mode = WAL; {schema}")).unwrap();
    let world = Arc::new(World::default());
    let waits = PrWaits::new(Db::new(Some(file.clone()), [PR_WAITS_TABLE.to_string()]), world.clone(), world.clone(), Arc::new(|_: &str| {}));
    waits.name_pulls(world.clone());
    let later = topics_server_core::js::iso_time(topics_server_core::js::now_ms() + 3_600_000);
    waits.create(NewPrWait { session_key: "chat".into(), repo: "o/waited".into(), pr_number: 7.0, until: "merged".into(), expires_at: later }).await.unwrap();

    waits.sweep().await.unwrap();
    let ends = |of: &World| of.ended.lock().unwrap().clone();
    assert_eq!(ends(&world), [("o/waited".to_string(), 7, "MERGED".to_string()), ("o/named".to_string(), 2, "MERGED".to_string())]);
    assert_eq!(*world.woken.lock().unwrap(), ["chat"], "only the chat with a wait of its own is woken");
    for _ in 0..3 {
        waits.sweep().await.unwrap();
    }
    assert_eq!(*world.asked.lock().unwrap(), [7, 1, 2], "the named ones wait for the fourth round");
    waits.sweep().await.unwrap();
    assert_eq!(*world.asked.lock().unwrap(), [7, 1, 2, 1, 2]);
    let _ = std::fs::remove_file(&file);
}

/// One chat, one pull request, one event: one wait (NOTIF-ONE-02).
#[tokio::test(flavor = "multi_thread")]
async fn the_same_wait_asked_again_is_renewed_and_twins_become_one() {
    let file = std::env::temp_dir().join(format!("twin-waits-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let schema = include_str!("../../../runtime/db/migrations/20261221182438-pr-waits.sql");
    let side = topics_server_core::rusqlite::Connection::open(&file).unwrap();
    side.execute_batch(&format!("PRAGMA journal_mode = WAL; {schema}")).unwrap();
    let world = Arc::new(World::default());
    let changed = Arc::new(Mutex::new(Vec::<String>::new()));
    let heard = changed.clone();
    let waits = PrWaits::new(Db::new(Some(file.clone()), [PR_WAITS_TABLE.to_string()]), world.clone(), world.clone(), Arc::new(move |id: &str| heard.lock().unwrap().push(id.into())));
    let hours = |n: i64| topics_server_core::js::iso_time(topics_server_core::js::now_ms() + n * 3_600_000);
    let ask = |repo: &str, until: &str, at: &str| NewPrWait { session_key: "chat".into(), repo: repo.into(), pr_number: 1.0, until: until.into(), expires_at: at.into() };

    let first = waits.create(ask("o/r", "merged", &hours(1))).await.unwrap();
    let later = hours(3);
    let again = waits.create(ask("O/R", "merged", &later)).await.unwrap();
    assert_eq!((&again.id, &again.repo, &again.expires_at), (&first.id, &first.repo, &later));
    assert_eq!(*changed.lock().unwrap(), [first.id.clone(), first.id.clone()], "a renewal is told too");
    let other = waits.create(ask("o/r", "checks_done", &later)).await.unwrap();
    assert_ne!(other.id, first.id, "another event is another wait");

    let row = |id: &str, expires: &str, created: &str| {
        let sql = "INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?, 'twins', 'o/r', 1, 'merged', ?, ?)";
        side.execute(sql, [id, expires, created]).unwrap();
    };
    let longest = hours(9);
    row("new", &longest, "2026-12-21T09:00:00.000Z");
    row("old", &hours(2), "2026-12-21T08:00:00.000Z");
    waits.sweep().await.unwrap();
    let old = waits.get("old").await.unwrap().unwrap();
    assert_eq!((old.state.as_str(), &old.expires_at), ("open", &longest));
    assert_eq!(waits.get("new").await.unwrap().unwrap().state, "cancelled");
    let _ = std::fs::remove_file(&file);
}

/// The round awaited each chat wake: one long turn kept the wakes of every other
/// chat waiting for its end. The rounds the server starts must not.
#[tokio::test(start_paused = true)]
async fn a_long_turn_does_not_hold_the_wake_of_another_chat() {
    let file = std::env::temp_dir().join(format!("long-turn-pulls-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let schema = include_str!("../../../runtime/db/migrations/20261221182438-pr-waits.sql");
    topics_server_core::rusqlite::Connection::open(&file).unwrap().execute_batch(&format!("PRAGMA journal_mode = WAL; {schema}")).unwrap();
    let world = Arc::new(World::default());
    let waits = Arc::new(PrWaits::new(Db::new(Some(file.clone()), [PR_WAITS_TABLE.to_string()]), world.clone(), world.clone(), Arc::new(|_: &str| {})));
    let later = topics_server_core::js::iso_time(topics_server_core::js::now_ms() + 3_600_000);
    for (chat, number) in [("long", 2.0), ("other", 3.0)] {
        waits.create(NewPrWait { session_key: chat.into(), repo: "o/waited".into(), pr_number: number, until: "merged".into(), expires_at: later.clone() }).await.unwrap();
    }
    waits.start();
    for _ in 0..200 {
        if world.woken.lock().unwrap().len() == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
    waits.stop();
    let mut woken = world.woken.lock().unwrap().clone();
    woken.sort();
    assert_eq!(woken, ["long", "other"]);
}
