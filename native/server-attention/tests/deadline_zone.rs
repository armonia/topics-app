//! A deadline written with no zone is the time of this machine, as `Date.parse`
//! reads it in Bun (LOCALWAIT-01). The expected times are Bun's, with
//! `TZ=America/New_York`: a machine on UTC would pass whatever the code does.
//! One test in this file: it sets the process time zone.
#![cfg(unix)]

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use topics_server_attention::local_waits::probe::SystemProbes;
use topics_server_attention::local_waits::service::{LocalWaitPorts, LocalWaits, NewLocalWait};
use topics_server_attention::ports::BoxFuture;
use topics_server_attention::post::waits::store::{validate_new_wait, NewWait, WaitMailbox};
use topics_server_attention::post::waits::wake::{ChatWakeTarget, Wake};
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Db, SOLE_WRITER};

/// 2027-03-10T00:00:00Z, four days before New York moves its clocks.
const NOW: i64 = 1_804_636_800_000;
/// 2027-03-12T23:00:00Z, 18:00 in New York.
const SIX_IN_THE_EVENING: i64 = 1_804_892_400_000;

struct World(AtomicI64);

impl LocalWaitPorts for World {
    fn chat_open(&self, _: &str) -> bool {
        true
    }
    fn wake_chat(&self, _: ChatWakeTarget) -> BoxFuture<'_, Wake> {
        Box::pin(async { Wake::Done })
    }
    fn changed(&self, _: &str) {}
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

#[tokio::test]
async fn a_deadline_with_no_zone_is_the_time_of_this_machine() {
    std::env::set_var("TZ", "America/New_York");
    let dir = std::env::temp_dir().join(format!("deadline-zone-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("t.db");
    let schema = include_str!("../../../runtime/db/migrations/20261226154600-local-waits.sql");
    // The second row is one written by hand, with no zone: the round reads it again.
    let written = "CREATE TABLE messages (session_key TEXT, client_message_id TEXT);
        INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('by-hand', 'c', 'file', '/nobody/has/this', '2027-03-12T18:00:00', '2027-03-10T00:00:00.000Z');";
    Connection::open(&file).unwrap().execute_batch(&format!("{schema}{written}")).unwrap();
    let world = Arc::new(World(AtomicI64::new(NOW)));
    let waits = Arc::new(LocalWaits::new(Db::new(Some(file), [SOLE_WRITER.to_string()]), world.clone(), Arc::new(SystemProbes)));
    let boxes = [WaitMailbox { name: "box".into(), trusted_authserv: String::new(), agents_may_wait: true, pec: false, readable: true }];

    let cases = [
        ("2027-03-12T18:00:00", "2027-03-12T23:00:00.000Z"),
        ("2027-03-12 18:00", "2027-03-12T23:00:00.000Z"),
        ("2027-03-12", "2027-03-12T00:00:00.000Z"),
        ("2027-03-12T18:00:00Z", "2027-03-12T18:00:00.000Z"),
        ("2027-03-12T18:00:00+01:00", "2027-03-12T17:00:00.000Z"),
        // The clocks move at 02:00 of the 14th: before, inside the hour that does not exist, after.
        ("2027-03-14T01:30:00", "2027-03-14T06:30:00.000Z"),
        ("2027-03-14T02:30:00", "2027-03-14T07:30:00.000Z"),
        ("2027-03-14T05:00:00", "2027-03-14T09:00:00.000Z"),
    ];
    let mut wrong = Vec::new();
    for (text, bun) in cases {
        let input = NewLocalWait { session_key: "c".into(), path: Some("/nobody/has/this".into()), expires_at: Some(text.into()), ..Default::default() };
        let (local, _) = waits.create(input).await.unwrap();
        waits.cancel(&local.id).await.unwrap();
        let input = NewWait { mailbox: "box".into(), from: "a@example.test".into(), expires_at: text.into(), ..Default::default() };
        let mail = validate_new_wait(&input, &boxes, NOW).map(|w| w.expires_at).unwrap_or_else(|_| "refused".into());
        for (kind, got) in [("local", local.expires_at), ("mail", mail)] {
            if got != bun {
                wrong.push(format!("{kind} {text}: Bun {bun}, Rust {got}"));
            }
        }
    }
    for (now, state) in [(SIX_IN_THE_EVENING - 1, "open"), (SIX_IN_THE_EVENING, "expired")] {
        world.0.store(now, Ordering::SeqCst);
        waits.sweep().await.unwrap();
        let got = waits.get("by-hand").await.unwrap().unwrap().state;
        if got != state {
            wrong.push(format!("the row written by hand at {now}: {state} expected, {got}"));
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(wrong.is_empty(), "{wrong:#?}");
}
