//! `run_primary_switch` with a node that takes the commit and never confirms it:
//! the wait is half an hour in production, so it is driven here.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use topics_server_core::rusqlite::Connection;
use topics_server_core::write_fence;
use topics_server_fleet::nodes::transport::{FetchRequest, FetchResponse, Transport};
use topics_server_fleet::ports::primary::{Host, InstanceEntry, InstanceFiles};
use topics_server_fleet::primary::boot_hold::BootHold;
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase};
use topics_server_fleet::primary::role::{PrimaryRole, RoleDeps};
use topics_server_fleet::primary::run::{Outcome, SwitchRun, SwitchServer, Target, Timings, Work};
use topics_server_fleet::primary::switch::{Switch, SwitchDirs};

struct Database(PathBuf, AtomicBool);

impl Host for Database {
    fn set_database_read_only(&self, on: bool) {
        write_fence::set(&self.0, on);
    }
    fn select_retired_database_file(&self, _: bool) {}
    fn restart_server(&self) {
        self.1.store(true, Ordering::SeqCst);
    }
    fn primary_acquired(&self) {}
    fn quiet_mode(&self) -> bool {
        false
    }
}

struct Instance;

impl InstanceFiles for Instance {
    fn entries(&self) -> Vec<InstanceEntry> {
        Vec::new()
    }
    fn id_segment(&self) -> String {
        "[a-z]+".into()
    }
    fn find_cli_transcript(&self, _: &str, _: &std::path::Path) -> Option<PathBuf> {
        None
    }
    fn decode_column(&self, _: &[u8]) -> Option<String> {
        None
    }
}

/// `Some`: the work in flight cannot be read.
struct Idle(Option<&'static str>);

impl SwitchServer for Idle {
    fn drain(&self, _: &str) {}
    fn undrain(&self, _: &str) {}
    fn still_working(&self) -> Result<Vec<Work>, String> {
        self.0.map_or_else(|| Ok(Vec::new()), |error| Err(error.to_string()))
    }
    async fn park(&self, _: &Work, _: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Takes the files and the commit; every confirm is "still restarting".
struct Restarting;

impl Transport for Restarting {
    async fn fetch(&self, request: FetchRequest) -> Result<FetchResponse, String> {
        let body = if request.url.ends_with("/commit") {
            let manifest: serde_json::Value = serde_json::from_slice(&request.body.unwrap()).unwrap();
            json!({ "counts": manifest["counts"] })
        } else if request.url.ends_with("/confirm") {
            return Err("connection refused".into());
        } else {
            json!({ "have": [] })
        };
        Ok(FetchResponse { status: 200, headers: Vec::new(), body: Ok(body.to_string().into_bytes()) })
    }
}

struct Set {
    run: SwitchRun<Idle, Restarting>,
    role: Arc<PrimaryRole>,
    fence: Arc<Fence>,
    dir: PathBuf,
    database: PathBuf,
    schema: Connection,
    host: Arc<Database>,
}

/// A switch over folders of its own, with the role that must survive a refusal.
fn switch_over(name: &str, server: Idle) -> Set {
    write_fence::arm();
    let dir = std::env::temp_dir().join(format!("primary-run-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let database = dir.join("topics.db");
    let schema = Connection::open(&database).unwrap();
    schema
        .execute_batch(
            "PRAGMA journal_mode = WAL; CREATE TABLE tasks (id TEXT); CREATE TABLE messages (id TEXT); CREATE TABLE topics (id TEXT, session_key TEXT);
             CREATE TABLE claude_code_sessions (claude_session_id TEXT, session_key TEXT);
             CREATE TABLE primary_state (id INTEGER PRIMARY KEY, primary_machine_id TEXT, epoch INTEGER NOT NULL DEFAULT 0, since TEXT, channel_device_id TEXT, channel_machine_id TEXT);",
        )
        .unwrap();
    let role_db = Arc::new(Mutex::new(Connection::open(&database).unwrap()));
    let role = Arc::new(PrimaryRole::new(RoleDeps::new(role_db, dir.join("primary-state.json"), || "here".into())).unwrap());
    let hold = Arc::new(BootHold::new(role.clone()));
    let host = Arc::new(Database(database.clone(), AtomicBool::new(false)));
    let fence = Arc::new(Fence::new(role.clone(), hold, host.clone(), dir.clone()));
    let run = SwitchRun {
        server,
        transport: Restarting,
        fence: fence.clone(),
        switch: Switch::new(Arc::new(Instance)).unwrap(),
        database: database.clone(),
        dirs: SwitchDirs { state_dir: dir.clone(), secrets_dir: dir.join("secrets"), app_data_dir: dir.clone(), data_dir: dir.clone() },
        projects_dir: dir.join("projects"),
        home: dir.to_string_lossy().into_owned(),
        target: Target { id: "node".into(), hostname: "node.test".into(), name: "node".into() },
        base_url: "http://127.0.0.1:1".into(),
        token: "token".into(),
        user_agent: "Topics/test".into(),
        timings: Timings { confirm: Duration::from_millis(30), poll: Duration::from_millis(5), ..Timings::default() },
        order: None,
    };
    Set { run, role, fence, dir, database, schema, host }
}

/// @covers RUSTSRV-18
#[tokio::test(flavor = "multi_thread")]
async fn a_commit_never_confirmed_gives_up_the_role_and_stays_fenced() {
    let Set { run, role, fence, dir, database, schema, host } = switch_over("unconfirmed", Idle(None));

    let report = run.run().await;

    assert_eq!((report.outcome, report.step), (Outcome::Uncertain, "confirm"), "{report:?}");
    assert_eq!(read_retired(&dir).map(|m| m.phase), Some(RetiredPhase::Uncertain));
    assert!(!role.is_primary() && role.epoch() == 1);
    assert!(!host.1.load(Ordering::SeqCst), "nothing restarts on a guess");
    let refused = schema.execute("INSERT INTO tasks VALUES ('late')", []).unwrap_err();
    assert!(write_fence::refused(&refused), "{refused}");
    write_fence::set(&database, false);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A run that cannot be read is not a run that ended: the new primary would
/// start it a second time.
/// @covers RUSTSRV-18
#[tokio::test(flavor = "multi_thread")]
async fn a_switch_that_cannot_read_the_work_in_flight_stops_and_says_so() {
    let Set { run, role, .. } = switch_over("unread", Idle(Some("the scheduled runs in flight could not be read: no such table")));
    let report = serde_json::to_value(run.run().await).unwrap();
    assert_eq!(report["outcome"], "refused", "{report}");
    assert!(report["error"].as_str().is_some_and(|e| e.contains("the scheduled runs in flight could not be read")), "{report}");
    assert!(role.is_primary());
}
