//! Who the landing audit asks on a pass: living cards in review or done with a
//! delivery (a branch counts as much as a commit), and those that carry an
//! accusation nobody may be able to sustain any more.

use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, Connection, Row};

use super::landing_audit::AuditTask;
use super::text::parse_date;

/// How long a settled verdict (landed, unverifiable) stays out of the pass.
pub const SETTLED_LANDING_RECHECK_MS: i64 = 24 * 60 * 60_000;

/// A closed card with no delivery of its own but an earlier branch and commit is
/// asked about those: the debt is real until something changes it.
macro_rules! prior_only {
    () => {
        "(status = 'done' AND COALESCE(delivery_branch, '') = '' AND COALESCE(prior_branch, '') <> '' AND COALESCE(prior_commit, '') <> '')"
    };
}

// A card with no commit has nothing to verify: it is asked about only to withdraw
// an accusation already written.
// Left out also: a decision ('superseded'), what the push sweep owns ('unpushed'), a
// witnessed landing, and a verdict settled less than a day ago.
const QUERY: &str = concat!(
    "SELECT id, project_id, COALESCE(NULLIF(delivery_branch, ''), CASE WHEN ", prior_only!(), " THEN prior_branch END),
            COALESCE(NULLIF(delivery_commit, ''), CASE WHEN ", prior_only!(), " THEN prior_commit END), status
       FROM tasks
      WHERE archived = 0
        AND (delivery_commit IS NOT NULL OR (delivery_branch IS NOT NULL AND delivery_branch <> '')
             OR ", prior_only!(), " OR landing_state = 'unlanded')
        AND status IN ('review', 'done')
        AND (COALESCE(NULLIF(delivery_commit, ''), CASE WHEN ", prior_only!(), " THEN prior_commit END, '') <> ''
             OR COALESCE(landing_state, '') = 'unlanded')
        AND COALESCE(landing_state, '') NOT IN ('superseded', 'unpushed')
        AND NOT (COALESCE(landing_witnessed, 0) = 1 AND landing_state = 'landed')
        AND NOT (landing_state IN ('landed', 'unverifiable') AND landing_checked_at IS NOT NULL AND landing_checked_at > ?1)"
);

pub fn list_landing_audit_candidates(db: &Connection, now_iso: &str) -> Result<Vec<AuditTask>, String> {
    let now = parse_date(now_iso).ok_or("Invalid Date")?;
    let candidate = |row: &Row<'_>| {
        Ok(AuditTask {
            id: row.get(0)?,
            project_id: row.get(1)?,
            delivery_branch: row.get(2)?,
            delivery_commit: row.get(3)?,
            status: row.get(4)?,
        })
    };
    let read = || -> rusqlite::Result<Vec<AuditTask>> {
        let mut query = db.prepare(QUERY)?;
        let rows = query.query_map([iso_time(now - SETTLED_LANDING_RECHECK_MS)], candidate)?;
        rows.collect::<Result<Vec<_>, topics_server_core::rusqlite::Error>>()
    };
    read().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers PERF-IDLE-READS-01
    #[test]
    fn who_is_asked_and_about_what() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT, project_id TEXT DEFAULT 'p', status TEXT, archived INTEGER DEFAULT 0, delivery_branch TEXT, delivery_commit TEXT,
               prior_branch TEXT, prior_commit TEXT, landing_state TEXT, landing_checked_at TEXT, landing_witnessed INTEGER);
             INSERT INTO tasks (id, status, delivery_commit) VALUES ('commit', 'review', 'c'), ('open', 'todo', 'c');
             INSERT INTO tasks (id, status, delivery_branch) VALUES ('branch', 'done', 'b'), ('blank', 'done', '');
             INSERT INTO tasks (id, status, prior_branch, prior_commit, landing_state) VALUES ('prior', 'done', 'pb', 'pc', 'unlanded'), ('prior-review', 'review', 'pb', 'pc', NULL);
             INSERT INTO tasks (id, status, landing_state) VALUES ('accused', 'done', 'unlanded'), ('nothing', 'done', NULL);
             INSERT INTO tasks (id, status, delivery_commit, archived) VALUES ('archived', 'done', 'c', 1);
             INSERT INTO tasks (id, status, delivery_commit, landing_state) VALUES ('decided', 'done', 'c', 'superseded'), ('unpushed', 'done', 'c', 'unpushed');
             INSERT INTO tasks (id, status, delivery_commit, landing_state, landing_witnessed) VALUES ('seen', 'done', 'c', 'landed', 1), ('seen-out', 'done', 'c', 'unlanded', 1);
             INSERT INTO tasks (id, status, delivery_commit, landing_state, landing_checked_at) VALUES
               ('fresh', 'done', 'c', 'landed', '2026-01-02T00:00:00.001Z'), ('stale', 'done', 'c', 'unverifiable', '2026-01-02T00:00:00.000Z');",
        )
        .unwrap();
        let got = list_landing_audit_candidates(&db, "2026-01-03T00:00:00.000Z").unwrap();
        let ids: Vec<&str> = got.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["commit", "prior", "accused", "seen-out", "stale"]);
        assert_eq!((got[1].delivery_branch.as_deref(), got[1].delivery_commit.as_deref()), (Some("pb"), Some("pc")));
        assert!(list_landing_audit_candidates(&db, "never").is_err());
    }
}
