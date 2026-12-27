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

#[tokio::test(flavor = "multi_thread")]
async fn a_named_pull_request_is_looked_at_and_its_end_is_told_with_nobody_woken() {
    let file = std::env::temp_dir().join(format!("named-pulls-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let schema = include_str!("../../../server/db/migrations/20261221182438-pr-waits.sql");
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
