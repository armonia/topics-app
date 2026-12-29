//! `primary switch` (`server/lib/primary-switch.test.ts`, MACHINE-07): two
//! computers in one process, the real staging and restore on the receiver.
//!
//! @covers MACHINE-07

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::ports::primary::Host;
use topics_server_fleet::primary::boot_hold::BootHold;
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase, RetiredState};
use topics_server_fleet::primary::switch::{
    free_bytes_of, CommitLocal, CommitVerdict, PendingChange, Switch, SwitchDirs, OUTGOING_DIR,
};
use topics_server_fleet::primary::switch_run::{
    CommitAnswer, ConfirmAnswer, PrimarySwitch, SwitchPorts, SwitchReport, SwitchTarget, WorkInFlight, PARK_NOTE,
};
use topics_server_fleet::primary::switch_transport::{encrypted_channel_error, resolve_switch_target, KnownMachine};

mod support;
use support::primary::{primary_db, switch, Computer, SESSION};

struct NoHost;

impl Host for NoHost {
    fn set_database_read_only(&self, _: bool) {}
    fn select_retired_database_file(&self, _: bool) {}
    fn restart_server(&self) {}
    fn primary_acquired(&self) {}
    fn quiet_mode(&self) -> bool {
        false
    }
}

/// How the receiver answers.
#[derive(Clone, Copy, PartialEq)]
enum Receiver {
    Takes,
    Refuses,
    LosesTheAnswer,
    CannotRestore { drops_it: bool },
    NeverRestores,
}

struct Rig {
    old: Computer,
    new: Computer,
    fence: Arc<Fence>,
    switch: Arc<Switch>,
    receiver: Receiver,
    /// What is still working, popped one look at a time; the last one stays.
    looks: Mutex<Vec<Vec<WorkInFlight>>>,
    calls: Mutex<Vec<String>>,
}

impl Rig {
    fn new(name: &str, receiver: Receiver) -> (Self, PrimarySwitch) {
        let old = Computer::new(&format!("{name}-old"));
        let new = Computer::new(&format!("{name}-new"));
        let db = primary_db(&old.db, 7);
        db.execute("INSERT INTO topics (id, session_key) VALUES ('topic-1', 'topic:topic-1')", []).unwrap();
        db.execute("INSERT INTO claude_code_sessions VALUES ('topic:topic-1', ?1)", [SESSION]).unwrap();
        let project = old.projects.join("-src-project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(format!("{SESSION}.jsonl")), "the context so far\n").unwrap();
        std::fs::create_dir_all(old.state.join("nodes")).unwrap();
        std::fs::write(old.state.join("nodes/m-new.token"), "node-token-value\n").unwrap();
        let role = old.role("m-old");
        role.adopt("m-old", 1).unwrap();
        let hold = Arc::new(BootHold::new(role.clone()));
        let fence = Arc::new(Fence::new(role.clone(), hold, Arc::new(NoHost), old.app.clone()));
        let shared = switch();
        let target = SwitchTarget { id: "m-new".into(), hostname: "new-host".into(), name: "server".into() };
        let dirs = SwitchDirs { state_dir: old.state.clone(), secrets_dir: old.secrets.clone(), app_data_dir: old.app.clone(), data_dir: old.state.join("data") };
        let mut run = PrimarySwitch::new(shared.clone(), old.db.clone(), dirs, role, "m-old".into(), target);
        run.projects_dir = old.projects.clone();
        run.poll = Duration::from_millis(1);
        run.confirm_timeout = Duration::ZERO;
        run.chunk_bytes = 4096;
        run.log = Box::new(|_| {});
        let rig = Self { old, new, fence, switch: shared, receiver, looks: Mutex::new(vec![Vec::new()]), calls: Mutex::default() };
        (rig, run)
    }

    fn said(&self, call: impl Into<String>) {
        self.calls.lock().unwrap().push(call.into());
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn marker(&self) -> Option<RetiredPhase> {
        read_retired(&self.old.app).map(|m| m.phase)
    }

    fn boot(&self, c: &Computer) {
        let checks = c.checks();
        self.switch
            .apply_pending_primary_change(&PendingChange {
                state_dir: c.state.clone(),
                secrets_dir: c.secrets.clone(),
                db_path: c.db.clone(),
                app_data_dir: c.app.clone(),
                projects_dir: c.projects.clone(),
                replica: checks.replica,
                holders_of: checks.holders_of,
                now: checks.now,
                log: Box::new(|_| {}),
            })
            .unwrap();
    }
}

impl SwitchPorts for Rig {
    async fn drain(&self, _: &str) {
        self.said("drain");
    }
    async fn undrain(&self, _: &str) {
        self.said("undrain");
    }
    async fn still_working(&self) -> Result<Vec<WorkInFlight>, String> {
        let mut looks = self.looks.lock().unwrap();
        Ok(if looks.len() > 1 { looks.remove(0) } else { looks[0].clone() })
    }
    async fn park(&self, work: &WorkInFlight, note: &str) -> Result<(), String> {
        assert_eq!(note, PARK_NOTE);
        self.said(format!("park {}", work.session_key));
        Ok(())
    }
    fn set_fence(&self, retired: Option<RetiredState>) -> Result<(), String> {
        self.said(format!("fence {}", retired.as_ref().map_or("off", |r| r.phase.as_str())));
        self.fence.set(retired);
        Ok(())
    }
    async fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> Result<(), String> {
        // Nothing may write once the copy is taken.
        assert!(self.fence.retired_refusal("/api/tasks", "POST").is_some());
        self.switch.write_incoming_chunk(&self.new.state, name, offset, &bytes).map(drop)
    }
    async fn commit(&self, manifest: &Value) -> CommitAnswer {
        assert_eq!(self.marker(), Some(RetiredPhase::Sent), "on disk before the commit leaves");
        if self.receiver == Receiver::Refuses {
            return CommitAnswer::Refused { code: "wrong_machine".into(), error: "not me".into() };
        }
        let checks = self.new.checks();
        let local = CommitLocal { hostname: "new-host", epoch: 0, free_bytes: &free_bytes_of, receive: Some(&checks) };
        match self.switch.commit_incoming(&self.new.state, manifest, &local).unwrap() {
            CommitVerdict::Committed(_) if self.receiver == Receiver::LosesTheAnswer => CommitAnswer::Unknown("socket closed".into()),
            CommitVerdict::Committed(counts) => CommitAnswer::Accepted(json!(counts)),
            CommitVerdict::Refused { code, error } => CommitAnswer::Refused { code: code.into(), error },
        }
    }
    async fn already_there(&self, _: &[Value]) -> (Vec<String>, Option<String>) {
        let mut have = vec!["topics.db".to_string()];
        if self.new.state.join("primary-precopy/state/nodes/m-new.token").exists() {
            have.push("state/nodes/m-new.token".into());
        }
        (have, Some("half a lookup".into()))
    }
    async fn confirm(&self, secret: &str) -> ConfirmAnswer {
        assert_eq!(secret.len(), 64);
        match self.receiver {
            Receiver::CannotRestore { .. } => ConfirmAnswer::Failed("disk".into()),
            Receiver::NeverRestores => ConfirmAnswer::Waiting,
            _ => {
                self.boot(&self.new);
                ConfirmAnswer::Restored { warning: None }
            }
        }
    }
    async fn abandon(&self, _: &str) -> bool {
        self.receiver == Receiver::CannotRestore { drops_it: true }
    }
    fn restart_self(&self) {
        self.said("restart");
    }
}

fn card(task: &str, session: &str) -> WorkInFlight {
    WorkInFlight { task_id: Some(task.into()), scheduled_job_id: None, session_key: session.into() }
}

fn outcome(report: &SwitchReport) -> (&str, &str) {
    (report.outcome, report.step)
}

#[tokio::test]
async fn moves_the_db_the_state_and_the_transcripts_then_retires() {
    let (rig, run) = Rig::new("moves", Receiver::Takes);
    // The pre-copied token is not shipped again; the DB always is.
    std::fs::create_dir_all(rig.new.state.join("primary-precopy/state/nodes")).unwrap();
    std::fs::write(rig.new.state.join("primary-precopy/state/nodes/m-new.token"), "node-token-value\n").unwrap();
    let report = run.run(&rig).await;
    assert_eq!(outcome(&report), ("switched", "retire"), "{:?}", report.error);
    assert_eq!((report.epoch, report.lookup_note.as_deref()), (Some(2), Some("half a lookup")));
    assert_eq!(json!(report.counts.unwrap()), json!({ "tasks": 1, "messages": 7, "topics": 1 }));
    assert_eq!(rig.calls(), ["drain", "fence fencing", "fence sent", "fence pending-set-aside", "restart"]);
    assert!(!rig.old.state.join(OUTGOING_DIR).exists() && !run.role.is_primary());

    let restored = Connection::open(&rig.new.db).unwrap();
    assert_eq!(restored.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0)).unwrap(), 7);
    drop(restored);
    assert_eq!(std::fs::read_to_string(rig.new.state.join("nodes/m-new.token")).unwrap(), "node-token-value\n");
    assert!(rig.new.projects.join("-src-project").join(format!("{SESSION}.jsonl")).exists());
    let new_role = rig.new.role("m-new");
    assert_eq!((new_role.is_primary(), new_role.epoch()), (true, 2));

    // The old one sets its DB aside at boot.
    rig.boot(&rig.old);
    assert!(rig.old.db.with_extension("db.prima-2").exists() && !rig.old.db.exists());
    assert_eq!(rig.marker(), Some(RetiredPhase::SetAside));
}

#[tokio::test]
async fn work_is_waited_for_and_what_is_left_is_parked() {
    let (rig, mut run) = Rig::new("waits", Receiver::Takes);
    *rig.looks.lock().unwrap() = vec![vec![card("t1", "topic:card-1")], Vec::new()];
    run.drain_timeout = Duration::from_secs(10);
    let report = run.run(&rig).await;
    assert_eq!((report.outcome, report.parked.len()), ("switched", 0), "{:?}", report.error);

    let (rig, mut run) = Rig::new("parks", Receiver::Takes);
    let job = WorkInFlight { task_id: None, scheduled_job_id: Some("job-a".into()), session_key: "scheduled-run:r1".into() };
    *rig.looks.lock().unwrap() = vec![vec![card("t3", "topic:card-3"), job]];
    run.drain_timeout = Duration::ZERO;
    let report = run.run(&rig).await;
    assert_eq!(report.parked, ["t3", "scheduled-run:r1"]);
    assert_eq!(&rig.calls()[..3], ["drain", "park topic:card-3", "park scheduled-run:r1"]);
}

#[tokio::test]
async fn refused_without_being_the_primary_or_toward_itself() {
    let (rig, mut run) = Rig::new("check", Receiver::Takes);
    run.target.id = "m-old".into();
    let report = run.run(&rig).await;
    assert_eq!((outcome(&report), report.error.as_deref()), (("refused", "check"), Some("the target is this computer")));
    run.role.adopt("m-other", 2).unwrap();
    let report = run.run(&rig).await;
    assert_eq!(report.error.as_deref(), Some("this server is not the primary"));
    assert!(rig.calls().is_empty());
}

#[tokio::test]
async fn a_refused_commit_undoes_everything() {
    let (rig, run) = Rig::new("refused", Receiver::Refuses);
    let report = run.run(&rig).await;
    assert_eq!((outcome(&report), report.error.as_deref()), (("refused", "commit"), Some("wrong_machine: not me")));
    assert_eq!(rig.calls(), ["drain", "fence fencing", "fence sent", "fence off", "undrain"]);
    assert_eq!((run.role.is_primary(), run.role.epoch(), rig.marker()), (true, 1, None));
    assert!(!rig.old.state.join(OUTGOING_DIR).exists());
}

#[tokio::test]
async fn a_failed_restore_that_is_dropped_leaves_this_server_the_primary() {
    let (rig, run) = Rig::new("abandon", Receiver::CannotRestore { drops_it: true });
    let report = run.run(&rig).await;
    assert_eq!(outcome(&report), ("refused", "abandon"));
    assert_eq!((run.role.is_primary(), rig.marker()), (true, None));
}

#[tokio::test]
async fn whatever_may_have_been_taken_stays_fenced_and_gives_up_the_role() {
    for (name, receiver, step) in [
        ("lost", Receiver::LosesTheAnswer, "commit"),
        ("kept", Receiver::CannotRestore { drops_it: false }, "abandon"),
        ("never", Receiver::NeverRestores, "confirm"),
    ] {
        let (rig, run) = Rig::new(name, receiver);
        let report = run.run(&rig).await;
        assert_eq!(outcome(&report), ("uncertain", step), "{name}");
        assert_eq!((run.role.is_primary(), run.role.epoch(), rig.marker()), (false, 2, Some(RetiredPhase::Uncertain)), "{name}");
        assert!(!rig.calls().contains(&"undrain".to_string()) && !rig.calls().contains(&"restart".to_string()));
        assert!(rig.old.db.exists() && !rig.old.state.join(OUTGOING_DIR).exists());
        // The way out, after a person checked.
        assert_eq!(rig.fence.reclaim(), Ok(3));
        assert!(run.role.is_primary());
    }
}

#[test]
fn the_bundle_leaves_only_over_an_encrypted_channel() {
    for fine in ["https://node.example:3333", "http://127.0.0.1:43001", "http://[::1]:43001", "http://localhost:1"] {
        assert_eq!(encrypted_channel_error(fine), None, "{fine}");
    }
    for plain in ["http://192.168.1.20:3333", "http://node.tailnet.example:3333", "not a url"] {
        assert!(encrypted_channel_error(plain).is_some(), "{plain}");
    }
}

#[test]
fn the_target_is_a_paired_node_named_once() {
    let machine = |id: &str, name: &str, url: &str| KnownMachine { id: id.into(), name: name.into(), hostname: format!("{id}-host"), base_url: url.into() };
    let machines = [
        machine("m-local", "local", ""),
        machine("m-a", "twin", "https://a.example"),
        machine("m-b", "twin", "https://b.example"),
        machine("m-c", "plain", "http://10.0.0.2:3333"),
        machine("m-d", "unpaired", ""),
    ];
    let token = |id: &str| (id != "m-d").then(|| "token".to_string());
    let asked = |wanted: &str| resolve_switch_target("m-local", &machines, wanted, &token).map(|r| r.target.id).map_err(|e| e.0);
    assert_eq!(asked(" m-a "), Ok("m-a".to_string()));
    assert_eq!(asked("m-b-host"), Ok("m-b".to_string()));
    for unknown in ["twin", "local", "m-local", "unpaired", "nobody"] {
        assert_eq!(asked(unknown), Err("unknown_machine"), "{unknown}");
    }
    assert_eq!(asked("plain"), Err("plain_channel"));
}
