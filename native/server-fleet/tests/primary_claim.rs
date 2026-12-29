//! `primary claim` (`server/lib/primary-claim.test.ts`, MACHINE-07) and its way
//! through the lease (`primary-role-lease.test.ts`, MACHINE-26). The restore
//! command is a stand-in; everything after it is the real code, up to the boot
//! that swaps the copy in.
//!
//! @covers MACHINE-07
//! @covers MACHINE-26
#![cfg(any(target_os = "linux", target_os = "macos"))]

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::primary::claim::{
    claim_command_runner, run_claim_command, Claim, ClaimLease, ClaimSettings, CommandRunner, AGE_IDENTITY_ENV, PRIMARY_ALIVE_WINDOW_MS,
    RESTORE_OUTPUT_ENV,
};
use topics_server_fleet::primary::role::{PrimaryRole, PRIMARY_EPOCH_HEADER, PRIMARY_MACHINE_HEADER};
use topics_server_fleet::primary::switch::{PendingChange, INCOMING_DIR, MANIFEST_FILE};

mod support;
use support::lease::{Bucket, Machine};
use support::primary::{primary_db, switch, Computer};

const NOW: i64 = 1_796_000_000_000;
const IDENTITY: &str = "AGE-SECRET-KEY-1TESTONLYNOTAREALKEY";

/// A node that knows a dead primary at epoch 3, and the replica's copy.
struct Node {
    c: Computer,
    role: Arc<PrimaryRole>,
    replica: std::path::PathBuf,
}

fn node(name: &str) -> Node {
    let c = Computer::new(name);
    let role = c.role("m-node");
    role.adopt("m-mac", 3).unwrap();
    let replica = c.root.join("replica.db");
    let db = primary_db(&replica, 5);
    // The primary itself, and this node under the name the primary paired it with.
    for (id, host) in [("m-mac", "mac-host"), ("m-node-as-paired", "127.0.0.1:3401")] {
        db.execute("INSERT INTO machines (id, name, hostname) VALUES (?1, ?2, ?2)", [id, host]).unwrap();
    }
    Node { c, role, replica }
}

type Calls = Arc<Mutex<Vec<(String, Vec<(String, String)>)>>>;

/// Copies `source` where the claim asks, and records what it was given.
fn restore_from(source: Option<std::path::PathBuf>, during: impl Fn() + Send + Sync + 'static) -> (Calls, CommandRunner) {
    let calls = Calls::default();
    let seen = calls.clone();
    let run: CommandRunner = Arc::new(move |command, env| {
        seen.lock().unwrap().push((command.clone(), env.clone()));
        if command != "channels" {
            during();
            if let (Some(source), Some((_, out))) = (&source, env.iter().find(|(k, _)| k == RESTORE_OUTPUT_ENV)) {
                std::fs::copy(source, out).unwrap();
            }
        }
        Box::pin(async move { None })
    });
    (calls, run)
}

fn claim(n: &Node, run: CommandRunner) -> (Claim, Arc<AtomicUsize>) {
    let restarts = Arc::new(AtomicUsize::new(0));
    let counted = restarts.clone();
    let claim = Claim {
        role: n.role.clone(),
        lease: None,
        root: n.c.root.clone(),
        hostname: "node-host".into(),
        state_dir: n.c.state.clone(),
        receive: Arc::new(n.c.checks()),
        switch: switch(),
        settings: ClaimSettings { restore: Some("restore-latest".into()), age_secret: Some("replica/age-identity".into()), channels: None },
        read_secret: Box::new(|name| (name == "replica/age-identity").then(|| IDENTITY.to_string())),
        last_heard_ms: Some(NOW - 2 * PRIMARY_ALIVE_WINDOW_MS),
        force: false,
        restart: Box::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
        }),
        run,
        now_ms: Box::new(|| NOW),
        log: Box::new(|_| {}),
    };
    (claim, restarts)
}

fn code(report: &Value) -> &str {
    report["code"].as_str().unwrap_or_default()
}

#[tokio::test]
async fn restores_the_replica_at_the_next_epoch_and_the_boot_swaps_it_in() {
    let n = node("claim-ok");
    let (calls, run) = restore_from(Some(n.replica.clone()), || {});
    let (claim, restarts) = claim(&n, run);
    let report = claim.run().await;
    assert_eq!((report["ok"].as_bool(), report["outcome"].as_str(), report["epoch"].as_i64()), (Some(true), Some("claimed"), Some(4)), "{report}");
    assert_eq!(report["counts"], json!({ "tasks": 1, "messages": 5, "topics": 0 }));
    assert_eq!(report["newestWrite"], "2026-11-28T11:59:04.000Z");
    assert_eq!(restarts.load(Ordering::SeqCst), 1);
    // The identity reaches the restore command in its environment only.
    let (command, env) = calls.lock().unwrap()[0].clone();
    assert!(env.contains(&(AGE_IDENTITY_ENV.into(), IDENTITY.into())));
    assert!(!command.contains(IDENTITY) && !report.to_string().contains(IDENTITY));

    // The boot finds itself by hostname, not by the id of this server's own DB
    // nor by the name the dead primary knew it under.
    let manifest: Value = serde_json::from_slice(&std::fs::read(n.c.state.join(INCOMING_DIR).join(MANIFEST_FILE)).unwrap()).unwrap();
    let to = manifest["toMachineId"].as_str().unwrap().to_string();
    assert!(to != "m-node" && to != "m-node-as-paired", "{to}");
    let staged = Connection::open(n.c.state.join(INCOMING_DIR).join("topics.db")).unwrap();
    assert_eq!(staged.query_row("SELECT id FROM machines WHERE hostname = 'node-host'", [], |r| r.get::<_, String>(0)).unwrap(), to);
    drop(staged);

    let checks = n.c.checks();
    let applied = switch()
        .apply_pending_primary_change(&PendingChange {
            state_dir: n.c.state.clone(),
            secrets_dir: n.c.secrets.clone(),
            db_path: n.c.db.clone(),
            app_data_dir: n.c.app.clone(),
            projects_dir: n.c.projects.clone(),
            replica: checks.replica,
            holders_of: checks.holders_of,
            now: checks.now,
            log: Box::new(|_| {}),
        })
        .unwrap();
    assert!(applied.is_some());
    assert!(n.c.db.with_extension("db.prima-4").exists());
    let restored = Connection::open(&n.c.db).unwrap();
    assert_eq!(restored.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0)).unwrap(), 5);
    drop(restored);
    let booted = n.c.role(Box::leak(to.clone().into_boxed_str()));
    assert!(booted.is_primary());
    assert_eq!(booted.outgoing_headers(), vec![(PRIMARY_EPOCH_HEADER, "4".to_string()), (PRIMARY_MACHINE_HEADER, to)]);
}

#[tokio::test]
async fn refused_as_the_primary_without_a_command_or_with_the_primary_heard_from() {
    let n = node("claim-refused");
    let (calls, run) = restore_from(Some(n.replica.clone()), || {});
    let asked = |change: fn(&mut Claim)| {
        let (mut c, _) = claim(&n, run.clone());
        change(&mut c);
        c.run()
    };
    assert_eq!(code(&asked(|c| c.settings = ClaimSettings::default()).await), "no_restore_command");
    let alive = asked(|c| c.last_heard_ms = Some(NOW - 60_000)).await;
    assert_eq!((code(&alive), alive["error"].as_str().unwrap().contains("60 s ago")), ("primary_alive", true));
    assert_eq!(code(&asked(|c| c.read_secret = Box::new(|_| None)).await), "no_age_identity");
    assert_eq!(code(&asked(|c| c.last_heard_ms = None).await), "no_primary_signal");
    assert!(calls.lock().unwrap().is_empty());
    // `--force` is the person saying the primary is dead after all.
    let forced = asked(|c| {
        c.last_heard_ms = Some(NOW - 60_000);
        c.force = true;
    })
    .await;
    assert_eq!((forced["ok"].as_bool(), forced["epoch"].as_i64()), (Some(true), Some(4)), "{forced}");

    let p = node("claim-primary");
    p.role.adopt("m-node", 4).unwrap();
    let (c, _) = claim(&p, restore_from(Some(p.replica.clone()), || {}).1);
    assert_eq!(code(&c.run().await), "already_primary");
}

#[tokio::test]
async fn a_restore_that_writes_nothing_or_a_broken_copy_leaves_nothing_staged() {
    let n = node("claim-broken");
    let (empty, r1) = claim(&n, restore_from(None, || {}).1);
    assert_eq!(code(&empty.run().await), "restore_empty");
    let corrupt = n.c.root.join("corrupt.db");
    std::fs::write(&corrupt, "SQLite format 3\0 this is not a database").unwrap();
    let (bad, r2) = claim(&n, restore_from(Some(corrupt), || {}).1);
    assert_eq!(code(&bad.run().await), "integrity");
    assert!(!n.c.state.join(INCOMING_DIR).exists());
    assert_eq!((r1.load(Ordering::SeqCst) + r2.load(Ordering::SeqCst), n.role.epoch()), (0, 3));
}

#[tokio::test]
async fn a_failing_channels_command_is_a_warning() {
    let n = node("claim-channels");
    let (_, restore) = restore_from(Some(n.replica.clone()), || {});
    let run: CommandRunner = Arc::new(move |command, env| {
        if command == "channels" {
            return Box::pin(async { Some("exit 1, signal null".to_string()) });
        }
        restore(command, env)
    });
    let (mut c, _) = claim(&n, run);
    c.settings.channels = Some("channels".into());
    let report = c.run().await;
    assert_eq!(report["ok"], true, "{report}");
    assert!(report["warning"].as_str().unwrap().contains("channels command failed"));
}

#[tokio::test]
async fn the_real_runner_hands_the_environment_and_names_the_failure() {
    let n = node("claim-runner");
    let out = n.c.root.join("out.txt");
    let env = vec![(RESTORE_OUTPUT_ENV.to_string(), out.to_string_lossy().into_owned()), (AGE_IDENTITY_ENV.to_string(), IDENTITY.to_string())];
    let write = format!("printf %s \"${AGE_IDENTITY_ENV}\" > \"${RESTORE_OUTPUT_ENV}\"");
    assert_eq!((claim_command_runner())(write, env).await, None);
    assert_eq!(std::fs::read_to_string(&out).unwrap(), IDENTITY);
    assert_eq!((claim_command_runner())("exit 4".into(), Vec::new()).await.as_deref(), Some("exit 4, signal null"));
    let cut = run_claim_command("sleep 30".into(), Vec::new(), Duration::from_millis(100)).await;
    assert_eq!(cut.as_deref(), Some("exit null, signal SIGKILL"));
}

fn lease(bucket: &Arc<Bucket>, holders: &Arc<Mutex<Vec<String>>>) -> ClaimLease {
    let mut deps = bucket.claim_deps(&Machine::new(), "m-node");
    deps.nonce = Some("claimer".into());
    let holders = holders.clone();
    ClaimLease::new(deps, Box::new(move |nonce| holders.lock().unwrap().push(nonce.to_string())))
}

#[tokio::test]
async fn a_lease_that_refuses_changes_nothing() {
    let n = node("claim-lease-refused");
    let (calls, run) = restore_from(Some(n.replica.clone()), || {});
    let holders = Arc::default();
    let (mut c, restarts) = claim(&n, run);
    c.lease = Some(lease(&Arc::new(Bucket::default()), &holders));
    assert_eq!(code(&c.run().await), "lease_missing_object");
    assert!(calls.lock().unwrap().is_empty() && holders.lock().unwrap().is_empty());
    assert_eq!((restarts.load(Ordering::SeqCst), n.role.epoch()), (0, 3));
    assert!(!n.c.state.join(INCOMING_DIR).exists());
}

#[tokio::test]
async fn a_done_state_that_does_not_land_throws_the_restore_away() {
    let n = node("claim-lease-lost");
    let bucket = Arc::new(Bucket::holding(3, "m-mac", 0));
    // While the replica is restored, the old primary comes back.
    let back = bucket.clone();
    let (calls, run) = restore_from(Some(n.replica.clone()), move || back.put(Bucket::done(5, "m-mac", 7)));
    let holders = Arc::default();
    let (mut c, restarts) = claim(&n, run);
    c.lease = Some(lease(&bucket, &holders));
    assert_eq!(code(&c.run().await), "lease_lost");
    assert_eq!((calls.lock().unwrap().len(), restarts.load(Ordering::SeqCst)), (1, 0));
    assert!(holders.lock().unwrap().is_empty() && !n.c.state.join(INCOMING_DIR).exists());
}

#[tokio::test]
async fn a_claim_through_the_lease_takes_its_epoch_renews_and_records_the_holder() {
    let n = node("claim-lease-ok");
    // Behind the role: the claim lifts it.
    let bucket = Arc::new(Bucket::holding(1, "m-mac", 0));
    let (_, restore) = restore_from(Some(n.replica.clone()), || {});
    let slow: CommandRunner = Arc::new(move |command, env| {
        let restored = restore(command, env);
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            restored.await
        })
    });
    let holders = Arc::default();
    let (mut c, restarts) = claim(&n, slow);
    let mut taken = lease(&bucket, &holders);
    taken.renew_every = Duration::from_millis(30);
    c.lease = Some(taken);
    let report = c.run().await;
    assert_eq!((report["ok"].as_bool(), report["epoch"].as_i64()), (Some(true), Some(4)), "{report}");
    let held = bucket.object();
    assert_eq!((held.epoch, held.machine_id.as_str(), held.state.as_str(), held.nonce.as_deref()), (4, "m-node", "fatto", Some("claimer")));
    // The take, at least two renewals during the restore, and the done state.
    assert!(held.seq >= 4, "seq {}", held.seq);
    assert_eq!((holders.lock().unwrap().clone(), restarts.load(Ordering::SeqCst)), (vec!["claimer".to_string()], 1));
}
