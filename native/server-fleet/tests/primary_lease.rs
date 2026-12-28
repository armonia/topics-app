//! What the parity test cannot observe: the wiring of the lease to the role,
//! real timeouts, the processes of the replica commands, the real clock.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::Connection;
use topics_server_fleet::ports::primary::Host;
use topics_server_fleet::primary::boot_hold::BootHold;
use topics_server_fleet::primary::clocks::{system_clocks, ElapsedClocks};
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::holder::{predecessor_nonce, record_lease_holder, LEASE_HOLDER_FILE};
use topics_server_fleet::primary::lease::{LeaseDeps, PrimaryLease};
use topics_server_fleet::primary::markers::{RetiredPhase, RetiredState};
use topics_server_fleet::primary::replica::run_replica_command_within;
use topics_server_fleet::primary::role::{PrimaryRole, RoleDeps};
use topics_server_fleet::primary::store::{
    sign_s3_request, LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, S3Credentials, StoreFuture, WriteCondition,
};
use topics_server_fleet::primary::wiring::{wire_primary_lease, Wiring};

#[derive(Default)]
struct Calls(Mutex<Vec<String>>);

impl Calls {
    fn push(&self, call: impl Into<String>) {
        self.0.lock().unwrap().push(call.into());
    }
    fn list(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

struct FakeHost(Arc<Calls>);

impl Host for FakeHost {
    fn set_database_read_only(&self, on: bool) {
        self.0.push(format!("readOnly {on}"));
    }
    fn select_retired_database_file(&self, on: bool) {
        self.0.push(format!("retiredFile {on}"));
    }
    fn restart_server(&self) {
        self.0.push("restart");
    }
    fn primary_acquired(&self) {
        self.0.push("acquired");
    }
    fn quiet_mode(&self) -> bool {
        false
    }
}

struct Bucket(Mutex<(u32, LeaseObject)>);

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

/// Never answers.
struct Silent;

impl LeaseStore for Silent {
    fn read(&self) -> StoreFuture<'_, LeaseRead> {
        Box::pin(std::future::pending())
    }
    fn write<'a>(&'a self, _: &'a LeaseObject, _: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
        Box::pin(std::future::pending())
    }
}

fn mine(nonce: Option<&str>) -> LeaseObject {
    LeaseObject { epoch: 3, machine_id: "me".into(), state: LeaseState::Done, seq: 1, from: None, nonce: nonce.map(Into::into), from_nonce: None }
}

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fleet-primary-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn role_in(dir: &std::path::Path) -> Arc<PrimaryRole> {
    let db = Connection::open(dir.join("t.db")).unwrap();
    db.execute_batch(include_str!("../../../server/db/migrations/20261118110000-primary-state.sql")).unwrap();
    let mut deps = RoleDeps::new(Arc::new(Mutex::new(db)), dir.join("primary-state.json"), || "me".to_string());
    deps.log = Box::new(|_| {});
    Arc::new(PrimaryRole::new(deps).unwrap())
}

fn clocks() -> Option<Arc<dyn ElapsedClocks>> {
    system_clocks().map(|c| Arc::new(c) as Arc<dyn ElapsedClocks>)
}

async fn until(what: impl Fn() -> bool) {
    for _ in 0..300 {
        if what() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never happened");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test(flavor = "multi_thread")]
async fn the_chosen_server_holds_every_write_until_the_lease_is_acquired() {
    let dir = folder("wiring");
    let role = role_in(&dir);
    let hold = Arc::new(BootHold::new(role.clone()));
    let calls = Arc::new(Calls::default());
    // The previous process of this folder is gone: its object is ours at boot.
    record_lease_holder(&dir.join(LEASE_HOLDER_FILE), "old", i64::from(i32::MAX - 1), &|_| {});
    let bucket = Arc::new(Bucket(Mutex::new((1, mine(Some("old"))))));
    let changes = calls.clone();
    let lines = calls.clone();
    let wiring = Wiring {
        role: role.clone(),
        hold: hold.clone(),
        host: Arc::new(FakeHost(calls.clone())),
        app_data_dir: dir.clone(),
        on_hold_change: Box::new(move |s| changes.push(format!("hold {}", s.active))),
        log: Arc::new(move |line| lines.push(line)),
    };
    let lease = wire_primary_lease(wiring, Some(LeaseDeps::new(Some(bucket), clocks(), "me"))).unwrap().unwrap();
    until(|| calls.list().iter().any(|c| c == "acquired")).await;
    lease.stop();
    assert!(role.is_primary() && !role.is_boot_hold_active());
    assert_eq!(role.epoch(), 3);
    assert_eq!(predecessor_nonce(&dir.join(LEASE_HOLDER_FILE), &|_| false, 0).as_deref(), Some(lease.nonce()));
    let seen: Vec<String> = calls.list().into_iter().filter(|c| c.starts_with("hold ") || c == "acquired").collect();
    assert_eq!(seen, ["hold true", "hold false", "acquired"]);
}

#[tokio::test]
async fn without_a_lease_nothing_changes() {
    let dir = folder("off");
    let role = role_in(&dir);
    let wiring = Wiring {
        role: role.clone(),
        hold: Arc::new(BootHold::new(role.clone())),
        host: Arc::new(FakeHost(Arc::default())),
        app_data_dir: dir.clone(),
        on_hold_change: Box::new(|_| panic!("no hold without a lease")),
        log: Arc::new(|_| {}),
    };
    assert!(wire_primary_lease(wiring, None).unwrap().is_none());
    assert!(role.is_primary() && !role.lease_attached() && !dir.join(LEASE_HOLDER_FILE).exists());
}

#[tokio::test(start_paused = true)]
async fn a_store_that_hangs_is_cut_at_its_deadline() {
    let alarms = Arc::new(Calls::default());
    let mut deps = LeaseDeps::new(Some(Arc::new(Silent)), clocks(), "me");
    let seen = alarms.clone();
    deps.on_alarm = Some(Box::new(move |a| seen.push(a.kind)));
    deps.store_timeout_ms = 20;
    let lease = PrimaryLease::new(deps).unwrap();
    lease.tick().await;
    if cfg!(any(target_os = "linux", target_os = "macos")) {
        assert_eq!(alarms.list(), ["unreachable_at_boot"]);
    }
    assert!(!lease.is_primary());
}

#[test]
fn deadlines_must_stay_below_the_margin() {
    let mut deps = LeaseDeps::new(None, None, "me");
    deps.store_timeout_ms = 15_000;
    assert!(PrimaryLease::new(deps).is_err());
}

#[test]
fn the_fence_tells_the_database_and_the_server() {
    let dir = folder("fence");
    let role = role_in(&dir);
    let calls = Arc::new(Calls::default());
    let fence = Fence::new(role.clone(), Arc::new(BootHold::new(role.clone())), Arc::new(FakeHost(calls.clone())), dir);
    let state = |phase| RetiredState { epoch: 1, to_machine_id: "m".into(), to_name: None, at: String::new(), phase };
    fence.set(Some(state(RetiredPhase::Sent)));
    fence.set(Some(state(RetiredPhase::SetAside)));
    fence.set(None);
    assert_eq!(calls.list(), ["readOnly true", "retiredFile false", "readOnly false", "retiredFile true", "readOnly false", "retiredFile false"]);
}

#[cfg(unix)]
#[test]
fn a_replica_command_past_its_deadline_is_killed_and_reaped() {
    let pid_file = folder("replica").join("pid");
    let command = format!("echo $$ > '{}'; exec sleep 30", pid_file.display());
    let failure = run_replica_command_within("stop", &command, &|_| {}, Duration::from_millis(500));
    assert_eq!(failure.as_deref(), Some("spawnSync sh ETIMEDOUT"));
    let pid: i64 = std::fs::read_to_string(pid_file).unwrap().trim().parse().unwrap();
    assert!(!topics_server_fleet::primary::holder::is_process_alive(pid));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn the_clock_of_this_machine_advances() {
    let clocks = system_clocks().unwrap();
    let before = clocks.suspend_aware_ms();
    std::thread::sleep(Duration::from_millis(20));
    assert!(clocks.suspend_aware_ms() - before >= 15.0);
}

/// The GET Object example of the AWS Signature Version 4 documentation.
#[test]
fn the_signature_of_the_documented_example() {
    let credentials =
        S3Credentials { access_key_id: "AKIAIOSFODNN7EXAMPLE".into(), secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into() }; // allow-secret: the public example key of the AWS signature documentation
    let headers = [("range".to_string(), "bytes=0-9".to_string())];
    let signed =
        sign_s3_request("GET", "https://examplebucket.s3.amazonaws.com/test.txt", &headers, "", &credentials, "us-east-1", 1_369_353_600_000)
            .unwrap();
    assert!(signed["authorization"].ends_with("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"));
}

#[test]
fn the_boot_reads_the_fence_from_the_marker() {
    use topics_server_fleet::ports::primary::{InstanceEntry, InstanceFiles};
    use topics_server_fleet::primary::switch::{PendingChange, Switch};
    struct Nothing;
    impl InstanceFiles for Nothing {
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
    let dir = folder("boot");
    let role = role_in(&dir);
    let calls = Arc::new(Calls::default());
    let fence = Fence::new(role.clone(), Arc::new(BootHold::new(role)), Arc::new(FakeHost(calls)), dir.clone());
    std::fs::write(dir.join("primary-retired.json"), r#"{"epoch":2,"toMachineId":"m","phase":"sent"}"#).unwrap();
    let lines = Arc::new(Calls::default());
    let seen = lines.clone();
    fence.boot_primary_change(
        &Switch::new(Arc::new(Nothing)).unwrap(),
        &PendingChange {
            state_dir: dir.join("state"),
            secrets_dir: dir.join("secrets"),
            db_path: dir.join("topics.db"),
            app_data_dir: dir.clone(),
            projects_dir: dir.join("projects"),
            replica: Default::default(),
            holders_of: Box::new(|_| Vec::new()),
            now: Box::new(String::new),
            log: Box::new(move |line| seen.push(line)),
        },
    );
    assert!(fence.retired_refusal("/api/tasks", "POST").is_some());
    assert_eq!(lines.list(), ["[primary] this server handed the primary over to m at epoch 2 (sent): client writes are refused"]);
}

/// The wait on the paired nodes: nothing is written until the node names this
/// machine at this epoch.
#[test]
fn a_boot_with_paired_nodes_holds_its_writes_until_they_answer() {
    use topics_server_fleet::api::primary::PrimaryHoldNode;
    use topics_server_fleet::primary::boot_hold::{node_state_headers, HoldDeps};

    let role = role_in(&folder("nodes-wait"));
    role.follow_lease(1, "me");
    let hold = BootHold::new(role.clone());
    let node = || PrimaryHoldNode { id: "n1".into(), name: "n1".into() };
    hold.start(HoldDeps {
        paired_nodes: Box::new(move || vec![node()]),
        node_for: Box::new(move |_| Some(node())),
        on_change: Box::new(|_| {}),
        log: Box::new(|_| {}),
        on_released_by_hand: None,
    });
    assert!(role.is_boot_hold_active());
    let stale: std::collections::HashMap<String, String> = [("x-topics-epoch".to_string(), "0".to_string())].into();
    hold.note_node_answer("http://node/api/nodes/x", &stale);
    assert!(role.is_boot_hold_active(), "an answer of an older epoch confirms nothing");
    let ours: std::collections::HashMap<String, String> = node_state_headers(Some(&role)).into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    hold.note_node_answer("http://node/api/nodes/x", &ours);
    assert!(!role.is_boot_hold_active());
}
