//! What the server drops goes back to the system (`src/memory.rs`), the rows
//! SQLite read included. Its own process: the allocator is one per binary.
#![cfg(target_os = "linux")]

use std::time::{Duration, Instant};

use topics_server_core::rusqlite::Connection;
use topics_server_rs::memory;

#[global_allocator]
static ALLOCATOR: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

#[export_name = "_rjem_malloc_conf"]
pub static MALLOC_CONF: &[u8] = memory::CONFIG;

/// Megabytes of the process that no file backs.
fn held() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find_map(|l| l.strip_prefix("RssAnon:")).unwrap();
    line.trim().trim_end_matches(" kB").trim().parse::<u64>().unwrap() / 1024
}

#[test]
fn what_a_request_built_does_not_stay_with_the_server() {
    memory::give_sqlite_the_allocator();
    memory::start();
    let before = held();
    // Small pieces on many threads, and one of them outliving each heap of rubbish:
    // what keeps the pages in the allocators of the systems.
    let kept: Vec<_> = (0..16)
        .map(|_| {
            std::thread::spawn(|| {
                let db = Connection::open_in_memory().unwrap();
                db.execute_batch("PRAGMA cache_size = -64000; CREATE TABLE t (v TEXT)").unwrap();
                db.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO t SELECT hex(randomblob(200)) FROM n", []).unwrap();
                let rows: Vec<String> = db.prepare("SELECT v FROM t").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
                assert_eq!((rows.len(), rows[19_999].len()), (20_000, 400));
                rows.into_iter().last()
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|t| t.join().unwrap())
        .collect();
    let deadline = Instant::now() + Duration::from_secs(20);
    while held() > before + 30 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
    let after = held();
    assert!(after <= before + 30, "{before} MB before, {after} MB after 260 MB built and dropped");
    assert_eq!(kept.len(), 16);
}
