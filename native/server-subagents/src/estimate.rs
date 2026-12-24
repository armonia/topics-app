//! The estimate a child leaves with (`childEstimate` and `insertSubagent` of
//! `server/lib/subagent-store.ts`, `estimatePlan` of `shared/work-measure.ts`):
//! written once, at birth. Read later it would move with every child that finishes.

use topics_server_core::rusqlite::{self, params, Connection};
use topics_server_native_agent::subagent::parse_iso;
use topics_server_tasks::pure::task_countdown::{estimate_basis, EstimateBasis, HISTORY_CAP, MIN_ESTIMATE_SAMPLES};
use topics_server_tasks::pure::work_measure::REVISION_SHARE;

/// Where in the first estimate the work is checked, once.
const REVISE_AT: f64 = 0.75;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct EstimatePlan {
    pub first_ms: f64,
    pub revise_at_ms: Option<f64>,
    pub revised_ms: Option<f64>,
}

/// `sorted` is not empty.
fn value_at(sorted: &[f64], p: f64) -> f64 {
    let i = p * (sorted.len() - 1) as f64;
    let lo = i.floor() as usize;
    let hi = (lo + 1).min(sorted.len() - 1);
    (sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo as f64)).round()
}

pub(crate) fn estimate_plan(basis: &EstimateBasis) -> EstimatePlan {
    let first_ms = basis.departure_ms;
    let at = (first_ms * REVISE_AT).round();
    let lasted: Vec<f64> = basis.history_ms.iter().copied().filter(|ms| *ms > at).collect();
    // Too few to read from: the time left is taken equal to the time spent.
    let revised = if lasted.len() >= MIN_ESTIMATE_SAMPLES { value_at(&lasted, REVISION_SHARE) } else { 2.0 * at };
    let raises = revised > first_ms;
    EstimatePlan { first_ms, revise_at_ms: raises.then_some(at), revised_ms: raises.then_some(revised) }
}

/// From the children of `runtime` that finished, the most recent first; none below the sample floor.
fn child_estimate(db: &Connection, runtime: &str) -> rusqlite::Result<Option<EstimateBasis>> {
    let mut statement = db.prepare(
        "SELECT created_at AS c, ended_at AS e FROM subagents
          WHERE COALESCE(runtime, 'claude-code') = ? AND ended_at IS NOT NULL AND state IN ('retired', 'stopped')
          ORDER BY ended_at DESC LIMIT ?",
    )?;
    let rows = statement.query_map(params![runtime, HISTORY_CAP as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut durations = Vec::new();
    for row in rows {
        let (created, ended) = row?;
        if let (Some(created), Some(ended)) = (parse_iso(&created), parse_iso(&ended)) {
            durations.push((ended - created) as f64);
        }
    }
    Ok(estimate_basis(&durations))
}

/// A database without the columns, or with no history, leaves the row as it is.
pub(crate) fn write_estimate(db: &Connection, id: &str, runtime: Option<&str>) {
    let Ok(Some(basis)) = child_estimate(db, runtime.filter(|r| !r.is_empty()).unwrap_or("claude-code")) else { return };
    let plan = estimate_plan(&basis);
    let _ = db.execute(
        "UPDATE subagents SET estimate_first_ms = ?, estimate_revise_at_ms = ?, estimate_revised_ms = ? WHERE id = ?",
        params![plan.first_ms as i64, plan.revise_at_ms.map(|v| v as i64), plan.revised_ms.map(|v| v as i64), id],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plan_is_written_from_the_history_of_the_same_runtime() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE subagents (id TEXT, runtime TEXT, state TEXT, created_at TEXT, ended_at TEXT,
                estimate_first_ms INTEGER, estimate_revise_at_ms INTEGER, estimate_revised_ms INTEGER);",
        )
        .unwrap();
        for minute in 1..=5 {
            db.execute("INSERT INTO subagents (id, runtime, state, created_at, ended_at) VALUES (?, 'topics', 'retired', '2026-12-01T10:00:00.000Z', ?)", params![minute, format!("2026-12-01T10:0{minute}:00.000Z")]).unwrap();
        }
        db.execute("INSERT INTO subagents (id, runtime) VALUES ('new', 'topics')", []).unwrap();
        write_estimate(&db, "new", Some("topics"));
        let row: (i64, Option<i64>, Option<i64>) = db
            .query_row("SELECT estimate_first_ms, estimate_revise_at_ms, estimate_revised_ms FROM subagents WHERE id = 'new'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        // Departure at 70% of 1..5 minutes; fewer than five outlasted 75% of it, so the time spent doubles.
        assert_eq!(row, (228_000, Some(171_000), Some(342_000)));
        // Another runtime has no history of its own: nothing is written.
        db.execute("INSERT INTO subagents (id) VALUES ('cli')", []).unwrap();
        write_estimate(&db, "cli", None);
        let none: Option<i64> = db.query_row("SELECT estimate_first_ms FROM subagents WHERE id = 'cli'", [], |r| r.get(0)).unwrap();
        assert_eq!(none, None);
    }
}
