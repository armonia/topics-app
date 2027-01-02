//! The lookups the idle loops repeat for every thread must go through an index: a scan per thread kept the service
//! reading its whole archive at rest. Synthetic, empty database.
use jarvis_channels::{status_dots, store};

// @covers CHANNELS-IDLE-01
#[test]
fn the_repeated_lookups_never_scan_a_growing_table() {
    let db = store::open(":memory:").unwrap();
    status_dots::init(&db);
    let c = db.lock().unwrap();
    // the texts of the queries in status_dots.rs, awake.rs, turn.rs and owner_beat.rs
    for sql in [
        "SELECT EXISTS(SELECT 1 FROM turns WHERE coalesce(thread,chat)=?1 AND status='pending') OR EXISTS(SELECT 1 FROM bg_jobs WHERE coalesce(thread,chat)=?1 AND state='running')",
        "SELECT EXISTS(SELECT 1 FROM turns WHERE coalesce(thread,chat)=?1 AND (created>?2 OR status='pending')) OR EXISTS(SELECT 1 FROM outbox WHERE coalesce(thread,chat)=?1 AND created>?2)",
        "SELECT DISTINCT topic_id FROM bg_jobs WHERE (channel=?1 OR channel LIKE ?1||':%') AND coalesce(thread,chat)=?2 AND topic_id<>''",
        "SELECT EXISTS(SELECT 1 FROM outbox WHERE remote_id=?1 AND (origin LIKE 'bg:%' OR origin LIKE 'stop%'))",
        "SELECT EXISTS(SELECT 1 FROM discord_dots WHERE retry > ?1)",
        "SELECT id FROM turns WHERE status = 'held' ORDER BY id",
        "SELECT id FROM turns WHERE status = 'pending' AND runner IS NOT NULL AND runner != ?1",
        "SELECT id FROM turns WHERE chat = ?1 AND created >= ?2",
    ] {
        let mut q = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let params = rusqlite::params_from_iter(std::iter::repeat_n(1, q.parameter_count()));
        let steps: Vec<String> = q.query_map(params, |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        let scans: Vec<&String> = steps.iter().filter(|s| s.starts_with("SCAN") && s.as_str() != "SCAN CONSTANT ROW").collect();
        assert!(scans.is_empty(), "{sql}\n{steps:?}");
    }
}
