//! A claim through the lease, over a fake bucket and a real restore command: the
//! real binary has no bucket to talk to in a test.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::ports::primary::{InstanceEntry, InstanceFiles};
use topics_server_fleet::primary::claim::{claim_primary, commit_with, ClaimDeps, ClaimLease, ClaimSettings, CommitStaged};
use topics_server_fleet::primary::clocks::{system_clocks, ElapsedClocks};
use topics_server_fleet::primary::holder::LEASE_HOLDER_FILE;
use topics_server_fleet::primary::replica::replica_commands_from_env;
use topics_server_fleet::primary::role::{PrimaryRole, RoleDeps};
use topics_server_fleet::primary::store::{LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, StoreFuture, WriteCondition};
use topics_server_fleet::primary::switch::{ReceiveChecks, Switch, INCOMING_DIR};

struct Instance;

impl InstanceFiles for Instance {
    fn entries(&self) -> Vec<InstanceEntry> {
        Vec::new()
    }
    fn id_segment(&self) -> String {
        "[a-z]+".into()
    }
    fn find_cli_transcript(&self, _: &str, _: &Path) -> Option<PathBuf> {
        None
    }
    fn decode_column(&self, _: &[u8]) -> Option<String> {
        None
    }
}

struct Bucket(Mutex<(u32, LeaseObject)>);

impl Bucket {
    fn held(&self) -> LeaseObject {
        self.0.lock().unwrap().1.clone()
    }
    /// The old primary renews: same holder, a new version of the object.
    fn renewed_by_the_old_primary(&self) {
        let mut held = self.0.lock().unwrap();
        held.0 += 1;
        held.1.machine_id = "gone".into();
        held.1.state = LeaseState::Done;
    }
}

impl LeaseStore for Bucket {
    fn read(&self) -> StoreFuture<'_, LeaseRead> {
        Box::pin(async move {
            let held = self.0.lock().unwrap();
            Ok(LeaseRead::Found { etag: held.0.to_string(), lease: held.1.clone() })
        })
    }
    fn write<'a>(&'a self, lease: &'a LeaseObject, condition: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
        Box::pin(async move {
            let mut held = self.0.lock().unwrap();
            if condition != WriteCondition::IfMatch(held.0.to_string()) {
                return Ok(LeaseWrite::Conflict);
            }
            *held = (held.0 + 1, lease.clone());
            Ok(LeaseWrite::Written { etag: held.0.to_string() })
        })
    }
}

const SCHEMA: &str = "CREATE TABLE tasks (id TEXT, updated_at TEXT); CREATE TABLE messages (id TEXT, timestamp TEXT);
    CREATE TABLE topics (id TEXT, session_key TEXT); CREATE TABLE claude_code_sessions (claude_session_id TEXT, session_key TEXT);
    CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, hostname TEXT, arch TEXT, platform TEXT, daemon_version TEXT, status TEXT,
        last_heartbeat_at TEXT, last_seen_at TEXT, base_url TEXT, acknowledged_warnings TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE primary_state (id INTEGER PRIMARY KEY, primary_machine_id TEXT, epoch INTEGER NOT NULL DEFAULT 0, since TEXT, channel_device_id TEXT, channel_machine_id TEXT);";

struct Node {
    dir: PathBuf,
    bucket: Arc<Bucket>,
    restarts: Arc<AtomicUsize>,
}

/// A secondary of `gone` at epoch 3, whose lease `gone` still holds.
fn node(name: &str) -> Node {
    let dir = std::env::temp_dir().join(format!("fleet-claim-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for file in ["topics.db", "replica.db"] {
        let db = Connection::open(dir.join(file)).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch("INSERT INTO primary_state (id, primary_machine_id, epoch) VALUES (1, 'gone', 3)").unwrap();
    }
    Connection::open(dir.join("replica.db")).unwrap().execute("INSERT INTO messages VALUES ('m', '2030-01-02T03:04:05.000Z')", []).unwrap();
    let gone = LeaseObject { epoch: 3, machine_id: "gone".into(), state: LeaseState::Done, seq: 1, from: None, nonce: None, from_nonce: None };
    Node { dir, bucket: Arc::new(Bucket(Mutex::new((1, gone)))), restarts: Arc::default() }
}

impl Node {
    async fn claim(&self, restore: &str, commit: CommitStaged) -> Value {
        let db = Connection::open(self.dir.join("topics.db")).unwrap();
        let role = RoleDeps::new(Arc::new(Mutex::new(db)), self.dir.join("primary-state.json"), || "me".to_string());
        let clocks = system_clocks().map(|c| Arc::new(c) as Arc<dyn ElapsedClocks>);
        let restarts = self.restarts.clone();
        let replica = self.dir.join("replica.db");
        let deps = ClaimDeps {
            role: Arc::new(PrimaryRole::new(role).unwrap()),
            lease: Some(ClaimLease::new(self.bucket.clone(), clocks, self.dir.join(LEASE_HOLDER_FILE))),
            hostname: "me.test".into(),
            version: "test".into(),
            state_dir: self.dir.clone(),
            receive: ReceiveChecks::new(
                self.dir.join("secrets"),
                self.dir.clone(),
                self.dir.join("topics.db"),
                self.dir.join("projects"),
                replica_commands_from_env(&Default::default()),
            ),
            commit,
            settings: ClaimSettings { restore: Some(restore.replace("REPLICA", &replica.to_string_lossy())), ..Default::default() },
            read_secret: Box::new(|_| None),
            order: None,
            restart: Box::new(move || {
                restarts.fetch_add(1, Ordering::SeqCst);
            }),
            log: |_| {},
        };
        claim_primary(Arc::new(deps), true).await
    }

    fn staged(&self) -> bool {
        self.dir.join(INCOMING_DIR).exists()
    }
}

const COPY: &str = "cp 'REPLICA' \"$TOPICS_RESTORE_OUTPUT\"";

fn real_commit() -> CommitStaged {
    commit_with(Switch::new(Arc::new(Instance)).unwrap())
}

/// @covers RUSTSRV-31
#[tokio::test(flavor = "multi_thread")]
async fn a_claim_takes_the_lease_at_the_next_epoch_and_says_how_far_the_copy_goes() {
    let node = node("takes");
    let report = node.claim(COPY, real_commit()).await;
    assert_eq!(report["ok"], true, "{report}");
    assert_eq!((report["epoch"].as_i64(), report["newestWrite"].as_str()), (Some(4), Some("2030-01-02T03:04:05.000Z")), "{report}");
    let held = node.bucket.held();
    assert_eq!((held.machine_id.as_str(), held.state, held.epoch), ("me", LeaseState::Done, 4));
    assert!(node.staged() && node.dir.join(LEASE_HOLDER_FILE).exists());
    assert_eq!(node.restarts.load(Ordering::SeqCst), 1);
}

/// @covers RUSTSRV-31
#[tokio::test(flavor = "multi_thread")]
async fn an_old_primary_that_writes_during_the_restore_keeps_the_role() {
    let node = node("resumed");
    let (bucket, inner) = (node.bucket.clone(), real_commit());
    let commit: CommitStaged = Arc::new(move |state_dir, manifest, local| {
        let verdict = inner(state_dir, manifest, local);
        bucket.renewed_by_the_old_primary();
        verdict
    });
    let report = node.claim(COPY, commit).await;
    assert_eq!((report["ok"].as_bool(), report["code"].as_str()), (Some(false), Some("lease_lost")), "{report}");
    assert_eq!(node.bucket.held().machine_id, "gone");
    assert!(!node.staged(), "a staged restore would be applied at the next boot: two primaries");
    assert_eq!(node.restarts.load(Ordering::SeqCst), 0);
}

/// @covers RUSTSRV-31
#[tokio::test(flavor = "multi_thread")]
async fn a_restore_that_cannot_be_used_stages_nothing() {
    for (restore, code) in [("exit 3", "restore_failed"), ("true", "restore_empty"), ("echo broken > \"$TOPICS_RESTORE_OUTPUT\"", "integrity")] {
        let node = node(code);
        let report = node.claim(restore, real_commit()).await;
        assert_eq!(report["code"].as_str(), Some(code), "{report}");
        assert!(!node.staged() && node.restarts.load(Ordering::SeqCst) == 0);
        // The lease was taken and not concluded: no server boots on it as the holder.
        assert_eq!(node.bucket.held().state, LeaseState::InProgress);
    }
}
