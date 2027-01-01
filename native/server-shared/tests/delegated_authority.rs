//! @covers GUEST-15
//!
//! The policy every seam of a delegated run asks for again (queue, dispatch,
//! resume): what ends it, and that a stopped authority never opens a new phase.
//! The delegated tables are those of the real migration.

use topics_server_core::rusqlite::{params, Connection};
use topics_server_shared::ports::BoardIds;
use topics_server_shared::server::delegated_agent_start::{
    append_delegated_run_audit, delegated_policy_for_task, queue_delegated_run, AgentStartCapability, Appended, AuditEntry,
};

const DELEGATED_TABLES: &str = include_str!("../../../runtime/db/migrations/20260912115225-delegated-agent-start.sql");

struct Literal;

impl BoardIds for Literal {
    fn project_id_for_path(&self, path: &str) -> String {
        path.to_string()
    }
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "PRAGMA foreign_keys = OFF;
         CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT);
         CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT, revoked_at INTEGER);
         CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT, person_id TEXT, revoked_at INTEGER);
         CREATE TABLE orgs (id TEXT PRIMARY KEY, revoked_at INTEGER);
         CREATE TABLE org_members (org_id TEXT, person_id TEXT, revoked_at INTEGER, local_blocked_at INTEGER);
         CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, base_url TEXT);
         CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
         CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, machine_id TEXT, model TEXT, model_effort TEXT, updated_at TEXT);",
    )
    .unwrap();
    db.execute_batch(DELEGATED_TABLES).unwrap();
    db.execute_batch(
        "INSERT INTO people VALUES ('owner', 'Owner', NULL), ('guest', 'Guest', NULL), ('stranger', 'Stranger', NULL);
         INSERT INTO devices VALUES ('tablet', 'Tablet', 'guest', NULL);
         INSERT INTO orgs VALUES ('team', NULL);
         INSERT INTO org_members VALUES ('team', 'guest', NULL, NULL);
         INSERT INTO machines VALUES ('here', 'This computer', NULL), ('there', 'Node', 'https://node.example.com');
         INSERT INTO machine_repository_authorizations (id, machine_id, repository_key, authorized_by_person_id, authorized_at)
           VALUES ('auth', 'there', 'example.com/team/repo', 'owner', 1);
         INSERT INTO tasks (id, project_id, status) VALUES ('card', 'project', 'backlog');",
    )
    .unwrap();
    db
}

/// The card queued at 100 by the guest's tablet, under a grant to `kind`/`subject` on `machine`.
fn queued(kind: &str, subject: &str, machine: &str) -> Connection {
    let db = database();
    db.execute(
        "INSERT INTO agent_start_capabilities (id, recipient_kind, recipient_id, project_id, machine_id, repository_key, model, effort,
           max_duration_minutes, granted_by_person_id, granted_at) VALUES ('cap', ?, ?, 'project', ?, 'example.com/team/repo', 'a', 'low', 30, 'owner', 50)",
        params![kind, subject, machine],
    )
    .unwrap();
    let capability = AgentStartCapability {
        id: "cap".into(),
        subject_type: kind.into(),
        subject_id: subject.into(),
        project_id: "project".into(),
        machine_id: machine.into(),
        machine_name: None,
        repository_key: "example.com/team/repo".into(),
        model: "a".into(),
        effort: "low".into(),
        max_duration_minutes: 30,
        max_attempts: 1,
        fanout: 1,
        granted_by_person_id: "owner".into(),
        granted_at: 50,
        expires_at: None,
        revoked_at: None,
    };
    queue_delegated_run(&db, &Literal, "card", &capability, Some("guest"), "tablet", 100).unwrap();
    db
}

/// The capability the server finds for the card at `now`, this computer being `here`.
fn live(db: &Connection, now: i64) -> Option<String> {
    delegated_policy_for_task(db, &Literal, "card", now, Some("here")).unwrap().map(|p| p.capability.id)
}

fn phase(db: &Connection, phase: &str, now: i64) -> Appended {
    let entry = AuditEntry { task_id: "card".into(), phase: phase.into(), execution_session_id: Some("chat".into()), outcome: None, now: Some(now) };
    append_delegated_run_audit(db, &Literal, &entry, Some("here")).unwrap()
}

#[test]
fn an_authority_that_no_longer_matches_its_run_is_no_authority() {
    // (subject, computer, what changes after the card was queued)
    let changes = [
        ("device", "tablet", "here", "UPDATE agent_start_capabilities SET revoked_at = 150"),
        ("device", "tablet", "here", "UPDATE agent_start_capabilities SET expires_at = 200"),
        ("device", "tablet", "here", "UPDATE agent_start_capabilities SET project_id = 'another'"),
        ("device", "tablet", "here", "UPDATE agent_start_capabilities SET recipient_id = 'another'"),
        ("device", "tablet", "here", "UPDATE tasks SET project_id = 'another'"),
        ("device", "tablet", "here", "UPDATE tasks SET machine_id = 'there'"),
        ("device", "tablet", "here", "UPDATE machines SET id = 'an-old-name' WHERE id = 'here'; UPDATE tasks SET machine_id = 'an-old-name'; UPDATE agent_start_capabilities SET machine_id = 'an-old-name'"),
        ("device", "tablet", "here", "UPDATE devices SET revoked_at = 150"),
        ("device", "tablet", "here", "UPDATE devices SET person_id = 'stranger'"),
        ("person", "guest", "here", "UPDATE people SET revoked_at = 150 WHERE id = 'guest'"),
        ("org", "team", "here", "UPDATE org_members SET revoked_at = 150"),
        ("org", "team", "here", "UPDATE org_members SET local_blocked_at = 150"),
        ("org", "team", "here", "UPDATE orgs SET revoked_at = 150"),
        ("device", "tablet", "there", "UPDATE machine_repository_authorizations SET revoked_at = 150"),
        ("device", "tablet", "there", "UPDATE machine_repository_authorizations SET repository_key = 'example.com/team/other'"),
    ];
    for (kind, subject, machine, change) in changes {
        let db = queued(kind, subject, machine);
        assert_eq!(live(&db, 199).as_deref(), Some("cap"), "before: {change}");
        db.execute_batch(change).unwrap();
        assert_eq!(live(&db, 200), None, "{change}");
        // No phase opens and the row of the run stays as it was.
        assert_eq!((phase(&db, "dispatch", 200), phase(&db, "resume", 200)), (Appended::Done(false), Appended::Done(false)), "{change}");
        let row: (String, Option<i64>) = db.query_row("SELECT phase, deadline_at FROM delegated_run_audit", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(row, ("queued".to_string(), None), "{change}");
    }
}

#[test]
fn a_resume_keeps_the_run_and_its_deadline_and_the_deadline_ends_it() {
    let db = queued("person", "guest", "here");
    let deadline = 1_000 + 30 * 60_000;
    assert_eq!(phase(&db, "dispatch", 1_000), Appended::Deadline(deadline));
    assert_eq!(phase(&db, "resume", 90_000), Appended::Deadline(deadline), "a resume buys no time");
    assert_eq!(db.query_row("SELECT COUNT(*) FROM delegated_run_audit", [], |r| r.get::<_, i64>(0)).unwrap(), 1, "nor a second run");
    assert_eq!(live(&db, deadline - 1).as_deref(), Some("cap"));
    assert_eq!(live(&db, deadline), None);
    assert_eq!(phase(&db, "resume", deadline), Appended::Done(false));
}
