//! Who still needs a checkout is found by index, on the schema every migration builds. The
//! questions are those of the collector (`server-worktrees/src/cleanup`), written here as
//! they are there: that crate does not open a database of its own.

use topics_server_db::{run_migrations, Env, MigrationSource};
use topics_server_db::rusqlite::Connection;

struct Quiet;

impl Env for Quiet {
    fn log(&self, _: &str) {}
    fn warn(&self, _: &str) {}
}

/// @covers PERF-IDLE-READS-01
#[test]
fn the_collector_finds_who_needs_a_checkout_without_reading_whole_tables() {
    let path = std::env::temp_dir().join(format!("checkout-owners-{}.db", std::process::id()));
    let mut db = Connection::open(&path).unwrap();
    run_migrations(&mut db, &MigrationSource::Embedded, &Quiet).unwrap();
    for question in [
        "SELECT cwd FROM subagents WHERE state = 'running' OR ended_at IS NULL OR ended_at > ?",
        "SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND (state = 'running' OR ended_at IS NULL OR ended_at > ?)",
        "SELECT t.id, t.status, t.archived FROM task_attempts a JOIN tasks t ON t.id = a.task_id \
         WHERE a.worktree_id = ? AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
        "SELECT status FROM tasks WHERE COALESCE(archived, 0) = 0 AND status <> 'done' AND (
           assigned_topic_id IN (SELECT id FROM topics WHERE worktree_id IN (?))
           OR id IN (SELECT task_id FROM task_attempts WHERE state <> 'discarded' AND worktree_id IN (?))
           OR delivery_branch IN (?, ?)) LIMIT 1",
    ] {
        let mut plan = db.prepare(&format!("EXPLAIN QUERY PLAN {question}")).unwrap();
        let nothing = vec![""; plan.parameter_count()];
        let steps: Vec<String> = plan.query_map(topics_server_db::rusqlite::params_from_iter(nothing), |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(steps.iter().all(|step| !step.starts_with("SCAN")), "{question}\n{steps:#?}");
    }
    // The beat of the dispatcher (`server-tasks/src/service`): an index of the few rows that
    // answer may be read whole, the table may not.
    for question in [
        "SELECT id FROM tasks WHERE (work_since IS NOT NULL OR work_held_at IS NOT NULL) \
         AND NOT (status = 'in_progress' AND (node_run_open = 1 OR COALESCE(work_hold_reason, '') IN ('question', 'permission')))",
        "SELECT id, node_run_id, machine_id, delegated_start_capability_id FROM tasks \
         WHERE node_run_id IS NOT NULL AND (status = 'done' OR COALESCE(archived, 0) = 1)",
    ] {
        let steps: Vec<String> = db.prepare(&format!("EXPLAIN QUERY PLAN {question}")).unwrap().query_map([], |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(steps.iter().all(|step| step.contains("idx_tasks_work_clock") || step.contains("idx_tasks_node_run")), "{question}\n{steps:#?}");
    }
    drop(db);
    let _ = std::fs::remove_file(path);
}
