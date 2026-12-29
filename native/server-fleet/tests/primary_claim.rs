//! `bun run primary claim` in Rust: the cases of `server/lib/primary-claim.test.ts`,
//! of the claim in `primary-role-lease.test.ts` and of the transfer in
//! `primary-lease.test.ts`. The restore command is a stand-in that copies a DB
//! file where the claim asks; everything after it is the real code.

mod support;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use topics_server_fleet::primary::claim::{
    claim_primary, run_claim_command, ClaimDeps, ClaimLease, ClaimSettings, CommandRunner, AGE_IDENTITY_ENV, RESTORE_OUTPUT_ENV,
};
use topics_server_fleet::primary::clocks::ElapsedClocks;
use topics_server_fleet::primary::lease_claim::{claim_primary_lease, ClaimDeps as LeaseClaimDeps};
use topics_server_fleet::primary::store::{LeaseObject, LeaseRead, LeaseState, LeaseStore, LeaseWrite, StoreFuture, WriteCondition};

use support::{Computer, Cpu, Said};

const IDENTITY: &str = "AGE-SECRET-KEY-test";
/// 2026-11-28T12:00:00Z.
const NOW: i64 = 1_795_867_200_000;

/// The node: its own database at epoch 3 under the Mac, and the replica the Mac left.
struct Node {
    here: Computer,
    replica: PathBuf,
    _mac: Computer,
}

fn node(name: &str) -> Node {
    let here = Computer::new(name);
    here.fill(0, 1);
    let mac = Computer::new(&format!("{name}-mac"));
    mac.fill(1, 5);
    // The dead primary knew this node under the tunnel's address, not its hostname.
    mac.open()
        .execute(
            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, created_at, updated_at) \
             VALUES ('m-node-as-paired', 'node', '127.0.0.1:43001', 'x64', 'linux', '1', 'x', 'x', 'x', 'x')",
            [],
        )
        .unwrap();
    here.role("m-node").adopt("m-mac", 3).unwrap();
    Node { here, replica: mac.db.clone(), _mac: mac }
}

/// The command lines run, each with the environment it was given.
type Ran = Vec<(String, BTreeMap<String, String>)>;

#[derive(Default, Clone)]
struct Calls(Arc<Mutex<Ran>>);

fn restore_from(replica: Option<PathBuf>, calls: Calls, takes: Duration) -> CommandRunner {
    Box::new(move |command, env| {
        calls.0.lock().unwrap().push((command.clone(), env.clone()));
        let replica = replica.clone();
        Box::pin(async move {
            tokio::time::sleep(takes).await;
            if command == "channels" {
                return Some("exit 1, signal null".to_string());
            }
            if let Some(replica) = replica {
                std::fs::copy(replica, &env[RESTORE_OUTPUT_ENV]).unwrap();
            }
            None
        })
    })
}

struct Claim {
    deps: ClaimDeps,
    restarts: Arc<AtomicUsize>,
    calls: Calls,
}

fn claim(n: &Node) -> Claim {
    let restarts = Arc::new(AtomicUsize::new(0));
    let calls = Calls::default();
    let count = restarts.clone();
    let deps = ClaimDeps {
        role: n.here.role("m-node"),
        lease: None,
        root_dir: n.here.root.clone(),
        hostname: "node-host".into(),
        state_dir: n.here.state.clone(),
        cpu: Arc::new(Cpu),
        switch: support::switch(),
        receive: n.here.receive(),
        settings: ClaimSettings { restore: Some("restore-latest".into()), age_secret: Some("age".into()), channels: None },
        read_secret: Box::new(|_| Some(IDENTITY.into())),
        last_heard: Some(NOW - 30 * 60_000),
        force: false,
        restart: Box::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        }),
        run: restore_from(Some(n.replica.clone()), calls.clone(), Duration::ZERO),
        now: Box::new(|| NOW),
        log: Box::new(|_| {}),
    };
    Claim { deps, restarts, calls }
}

fn code(report: &Value) -> &str {
    assert_eq!(report["ok"], false, "{report}");
    report["code"].as_str().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn restores_the_replica_at_the_next_epoch_and_the_boot_swaps_it_in() {
    let n = node("claim");
    let c = claim(&n);
    let report = claim_primary(c.deps).await;
    assert_eq!(report["outcome"], "claimed", "{report}");
    assert_eq!((report["epoch"].as_i64(), report["counts"]["tasks"].as_i64(), report["counts"]["messages"].as_i64()), (Some(4), Some(1), Some(5)));
    assert_eq!(report["newestWrite"], "2026-11-28T11:59:04.000Z");
    assert_eq!(c.restarts.load(Ordering::SeqCst), 1);
    // The identity reaches the restore command in its environment only.
    let (command, env) = c.calls.0.lock().unwrap()[0].clone();
    assert_eq!(env[AGE_IDENTITY_ENV], IDENTITY);
    assert!(!command.contains(IDENTITY) && !report.to_string().contains(IDENTITY));

    // The row this computer boots on was written in the copy, under this hostname.
    let manifest: Value = serde_json::from_slice(&std::fs::read(n.here.state.join("primary-incoming/manifest.json")).unwrap()).unwrap();
    let id = manifest["toMachineId"].as_str().unwrap().to_string();
    assert!(id != "m-node" && id != "m-node-as-paired", "{id}");

    n.here.boot().unwrap();
    assert!(Path::new(&format!("{}.prima-4", n.here.db.display())).exists());
    assert_eq!(n.here.count("SELECT COUNT(*) FROM messages"), 5);
    let found: String = n.here.open().query_row("SELECT id FROM machines WHERE hostname = 'node-host'", [], |r| r.get(0)).unwrap();
    assert_eq!(found, id);
    let booted = n.here.role(&id);
    assert!(booted.is_primary());
    assert_eq!(booted.outgoing_headers(), [("x-topics-primary-epoch", "4".to_string()), ("x-topics-primary-machine", id)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn refused_while_primary_without_a_command_or_with_the_primary_heard_from() {
    let n = node("refusals");
    let mut c = claim(&n);
    c.deps.settings = ClaimSettings::default();
    assert_eq!(code(&claim_primary(c.deps).await), "no_restore_command");
    let mut c = claim(&n);
    c.deps.last_heard = Some(NOW - 60_000);
    let report = claim_primary(c.deps).await;
    assert_eq!(code(&report), "primary_alive");
    assert!(report["error"].as_str().unwrap().contains("60 s ago"), "{report}");
    let mut c = claim(&n);
    c.deps.read_secret = Box::new(|_| None);
    assert_eq!(code(&claim_primary(c.deps).await), "no_age_identity");
    // A node that has not heard from the primary since it started knows nothing about it.
    let mut c = claim(&n);
    c.deps.last_heard = None;
    let calls = c.calls.clone();
    assert_eq!(code(&claim_primary(c.deps).await), "no_primary_signal");
    assert!(calls.0.lock().unwrap().is_empty());
    // `--force` is the person saying the primary is dead after all.
    let mut c = claim(&n);
    c.deps.last_heard = Some(NOW - 60_000);
    c.deps.force = true;
    assert_eq!(claim_primary(c.deps).await["epoch"], 4);

    let p = node("already");
    p.here.role("m-node").adopt("m-node", 4).unwrap();
    assert_eq!(code(&claim_primary(claim(&p).deps).await), "already_primary");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restore_that_writes_nothing_or_a_corrupt_copy_leaves_nothing_staged() {
    let n = node("corrupt");
    let corrupt = n.here.root.join("corrupt.db");
    std::fs::write(&corrupt, "SQLite format 3\0 this is not a database").unwrap();
    for (replica, expected) in [(None, "restore_empty"), (Some(corrupt), "integrity")] {
        let mut c = claim(&n);
        c.deps.run = restore_from(replica, c.calls.clone(), Duration::ZERO);
        assert_eq!(code(&claim_primary(c.deps).await), expected);
        assert_eq!(c.restarts.load(Ordering::SeqCst), 0);
        assert!(!n.here.state.join("primary-incoming").exists());
    }
    assert_eq!(n.here.role("m-node").epoch(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_channels_command_is_a_warning() {
    let n = node("channels");
    let mut c = claim(&n);
    c.deps.settings.channels = Some("channels".into());
    let report = claim_primary(c.deps).await;
    assert_eq!(report["ok"], true, "{report}");
    assert!(report["warning"].as_str().unwrap().contains("channels command failed"), "{report}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_real_runner_hands_the_identity_to_the_command_in_its_environment() {
    let out = std::env::temp_dir().join(format!("claim-run-{}", std::process::id()));
    let env = BTreeMap::from([(RESTORE_OUTPUT_ENV.to_string(), out.to_string_lossy().into_owned()), (AGE_IDENTITY_ENV.to_string(), IDENTITY.to_string())]);
    let command = format!("printf %s \"${AGE_IDENTITY_ENV}\" > \"${RESTORE_OUTPUT_ENV}\"");
    assert_eq!(run_claim_command(&command, &env).await, None);
    assert_eq!(std::fs::read_to_string(&out).unwrap(), IDENTITY);
    assert_eq!(run_claim_command("exit 4", &BTreeMap::new()).await.as_deref(), Some("exit 4, signal null"));
    std::fs::remove_file(out).unwrap();
}

/// A bucket in memory: every write bumps the ETag and is remembered.
#[derive(Default)]
struct Bucket {
    held: Mutex<Option<(u32, LeaseObject)>>,
    writes: Mutex<Vec<LeaseObject>>,
    /// The done state is refused, as when the old primary resumed.
    refuse_done: bool,
    /// The next write lands and never answers.
    lose_answer_of: Mutex<Option<LeaseState>>,
}

impl Bucket {
    fn holding(lease: LeaseObject) -> Arc<Self> {
        Arc::new(Self { held: Mutex::new(Some((1, lease))), ..Default::default() })
    }
}

impl LeaseStore for Bucket {
    fn read(&self) -> StoreFuture<'_, LeaseRead> {
        Box::pin(async move {
            let seen = self.held.lock().unwrap().clone();
            // The answer travels: another claimer can read the same ETag meanwhile.
            tokio::task::yield_now().await;
            Ok(match seen {
                Some((tag, lease)) => LeaseRead::Found { etag: tag.to_string(), lease },
                None => LeaseRead::Missing,
            })
        })
    }
    fn write<'a>(&'a self, lease: &'a LeaseObject, condition: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
        Box::pin(async move {
            let tag = {
                let mut held = self.held.lock().unwrap();
                let current = held.as_ref().map(|(tag, _)| tag.to_string());
                if (self.refuse_done && lease.state == LeaseState::Done) || condition != WriteCondition::IfMatch(current.unwrap_or_default()) {
                    return Ok(LeaseWrite::Conflict);
                }
                let tag = held.as_ref().map_or(1, |h| h.0 + 1);
                *held = Some((tag, lease.clone()));
                self.writes.lock().unwrap().push(lease.clone());
                tag
            };
            if self.lose_answer_of.lock().unwrap().take_if(|s| *s == lease.state).is_some() {
                return Err("socket closed".to_string());
            }
            Ok(LeaseWrite::Written { etag: tag.to_string() })
        })
    }
}

#[derive(Default)]
struct Clocks(Mutex<(f64, f64)>);

impl ElapsedClocks for Clocks {
    fn suspend_aware_ms(&self) -> f64 {
        self.0.lock().unwrap().0
    }
    fn wall_ms(&self) -> f64 {
        self.0.lock().unwrap().1
    }
}

impl Clocks {
    fn advance(&self, ms: f64) {
        let mut both = self.0.lock().unwrap();
        both.0 += ms;
        both.1 += ms;
    }
}

fn mac_holds() -> LeaseObject {
    LeaseObject { epoch: 3, machine_id: "m-mac".into(), state: LeaseState::Done, seq: 7, from: None, nonce: Some("mac".into()), from_nonce: None }
}

fn lease_deps(bucket: &Arc<Bucket>, clocks: &Arc<Clocks>, machine: &str, waited: &Said) -> LeaseClaimDeps {
    let mut deps = LeaseClaimDeps::new(bucket.clone(), Some(clocks.clone()), machine);
    deps.nonce = Some(format!("{machine}-process"));
    let (clocks, waited) = (clocks.clone(), waited.clone());
    deps.sleep = Box::new(move |ms| {
        clocks.advance(ms as f64);
        waited.push(ms.to_string());
        Box::pin(async {})
    });
    deps
}

fn leased(n: &Node, bucket: &Arc<Bucket>, recorded: &Said) -> Claim {
    let mut c = claim(n);
    c.deps.force = true;
    let recorded = recorded.clone();
    let deps = lease_deps(bucket, &Arc::default(), "m-node", &Said::default());
    c.deps.lease = Some(ClaimLease::new(deps, move |nonce| recorded.push(nonce)));
    c
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lease_that_refuses_or_does_not_land_changes_nothing() {
    let n = node("lease-refused");
    let recorded = Said::default();
    let c = leased(&n, &Arc::new(Bucket::default()), &recorded);
    let calls = c.calls.clone();
    assert_eq!(code(&claim_primary(c.deps).await), "lease_missing_object");
    assert!(calls.0.lock().unwrap().is_empty(), "nothing restored");

    let bucket = Arc::new(Bucket { held: Mutex::new(Some((1, mac_holds()))), refuse_done: true, ..Default::default() });
    let c = leased(&n, &bucket, &recorded);
    assert_eq!(code(&claim_primary(c.deps).await), "lease_lost");
    assert_eq!(c.restarts.load(Ordering::SeqCst), 0);
    assert!(!n.here.state.join("primary-incoming").exists(), "the restore is thrown away");
    assert_eq!(n.here.role("m-node").epoch(), 3);
    assert!(recorded.list().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_claim_through_the_lease_restores_at_its_epoch_and_records_the_holder() {
    let n = node("lease-ok");
    let recorded = Said::default();
    let bucket = Bucket::holding(mac_holds());
    let c = leased(&n, &bucket, &recorded);
    let report = claim_primary(c.deps).await;
    assert_eq!((report["ok"].as_bool(), report["epoch"].as_i64()), (Some(true), Some(4)), "{report}");
    assert_eq!(recorded.list(), ["m-node-process"]);
    assert_eq!(c.restarts.load(Ordering::SeqCst), 1);
    let writes = bucket.writes.lock().unwrap();
    assert_eq!(writes.iter().map(|w| w.state).collect::<Vec<_>>(), [LeaseState::InProgress, LeaseState::Done]);
    assert_eq!(writes[0].from.as_deref(), Some("m-mac"));
}

/// The in-progress state lives one lease: a restore of minutes renews it.
#[tokio::test(flavor = "multi_thread")]
async fn the_lease_is_renewed_while_the_replica_is_restored() {
    let n = node("lease-renew");
    let bucket = Bucket::holding(mac_holds());
    let mut c = leased(&n, &bucket, &Said::default());
    c.deps.lease.as_mut().unwrap().renew_every = Duration::from_millis(20);
    c.deps.run = restore_from(Some(n.replica.clone()), c.calls.clone(), Duration::from_millis(400));
    assert_eq!(claim_primary(c.deps).await["ok"], true);
    let writes = bucket.writes.lock().unwrap().clone();
    let renewals = writes.iter().filter(|w| w.state == LeaseState::InProgress).count() - 1;
    assert!(renewals >= 2, "{writes:?}");
    assert!(writes.windows(2).all(|w| w[1].seq == w[0].seq + 1), "{writes:?}");
    let after = writes.len();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(bucket.writes.lock().unwrap().len(), after, "the renewals end with the claim");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_claim_waits_for_a_still_lease_on_its_own_clock() {
    let bucket = Bucket::holding(mac_holds());
    let (clocks, waited) = (Arc::<Clocks>::default(), Said::default());
    let transfer = claim_primary_lease(lease_deps(&bucket, &clocks, "m-node", &waited), false, 0).await.expect("taken");
    assert!(clocks.suspend_aware_ms() >= 315_000.0, "lease and margin: {}", clocks.suspend_aware_ms());
    assert_eq!(transfer.epoch(), 4);
    assert!(transfer.is_alive().await);
    clocks.advance(300_000.0);
    assert!(!transfer.is_alive().await);

    // A holder that renews is never overtaken: the wait gives up.
    let bucket = Bucket::holding(mac_holds());
    let (clocks, waited) = (Arc::<Clocks>::default(), Said::default());
    let mut deps = lease_deps(&bucket, &clocks, "m-node", &waited);
    let (renewing, ticking) = (bucket.clone(), clocks.clone());
    deps.sleep = Box::new(move |ms| {
        ticking.advance(ms as f64);
        let mut held = renewing.held.lock().unwrap();
        let next = held.as_mut().unwrap();
        next.0 += 1;
        Box::pin(async {})
    });
    assert_eq!(claim_primary_lease(deps, false, 0).await.err().map(|e| e.reason), Some("gave_up"));
    assert!(bucket.writes.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn of_two_claims_on_the_same_object_one_wins() {
    let bucket = Bucket::holding(mac_holds());
    let clocks = Arc::<Clocks>::default();
    let one = claim_primary_lease(lease_deps(&bucket, &clocks, "a", &Said::default()), true, 0);
    let two = claim_primary_lease(lease_deps(&bucket, &clocks, "b", &Said::default()), true, 0);
    let (one, two) = tokio::join!(one, two);
    // The same ETag was read by both: one write lands, the other stops before touching anything.
    let lost: Vec<&str> = [one.err(), two.err()].into_iter().flatten().map(|e| e.reason).collect();
    assert_eq!(lost, ["lost_race"]);
    assert_eq!(bucket.writes.lock().unwrap().len(), 1);

    let mine = LeaseObject { machine_id: "a".into(), ..mac_holds() };
    let held = claim_primary_lease(lease_deps(&Bucket::holding(mine), &clocks, "a", &Said::default()), true, 0).await;
    assert_eq!(held.err().map(|e| e.reason), Some("already_holder"));
    let none = claim_primary_lease(LeaseClaimDeps::new(Bucket::holding(mac_holds()), None, "a"), true, 0).await;
    assert_eq!(none.err().map(|e| e.reason), Some("no_clock"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_done_state_that_answers_late_still_makes_the_claimer_the_primary() {
    let bucket = Bucket::holding(mac_holds());
    let clocks = Arc::<Clocks>::default();
    let transfer = claim_primary_lease(lease_deps(&bucket, &clocks, "a", &Said::default()), true, 9).await.expect("taken");
    // Level with the role when the role is already ahead.
    assert_eq!(transfer.epoch(), 9);
    assert!(transfer.renew().await);
    *bucket.lose_answer_of.lock().unwrap() = Some(LeaseState::Done);
    let holder = transfer.finish().await.expect("the body it sent is on the store");
    assert!(holder.is_primary());

    // The old primary resumed: the ETag moved, nothing is taken.
    let bucket = Bucket::holding(mac_holds());
    let transfer = claim_primary_lease(lease_deps(&bucket, &clocks, "a", &Said::default()), true, 0).await.expect("taken");
    bucket.held.lock().unwrap().as_mut().unwrap().0 += 1;
    assert!(!transfer.renew().await);
    assert!(transfer.finish().await.is_none());
}

/// What `primary claim` reads before it presumes the primary dead.
#[test]
fn only_a_call_of_the_primary_at_its_epoch_and_from_its_device_is_the_signal() {
    let here = Computer::new("signal");
    let role = here.role("m-node");
    role.adopt("m-mac", 3).unwrap();
    let asks = |epoch: &str, machine: &str, device: Option<&str>| {
        let headers = std::collections::HashMap::from([
            ("x-topics-primary-epoch".to_string(), epoch.to_string()),
            ("x-topics-primary-machine".to_string(), machine.to_string()),
        ]);
        let _ = role.guard_nodes_call(&headers, device);
        role.last_call_from_primary()
    };
    assert_eq!(asks("3", "m-mac", None), None);
    assert_eq!(asks("3", "m-other", Some("d1")), None);
    assert_eq!(asks("2", "m-mac", Some("d1")), None);
    assert!(asks("3", "m-mac", Some("d1")).is_some());
}
