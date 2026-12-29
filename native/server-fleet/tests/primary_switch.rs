//! `bun run primary switch` in Rust: the cases of
//! `server/lib/primary-switch.test.ts` for the sending side. Two computers in
//! one process; the transport is the receiver's own staging functions, and the
//! fence is the real one over the real write freeze.

mod support;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_fleet::nodes::transport::{FetchRequest, FetchResponse, Transport};
use topics_server_fleet::ports::primary::Host;
use topics_server_fleet::primary::boot_hold::BootHold;
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase, RetiredState};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_fleet::primary::switch::{free_bytes_of, CommitLocal, CommitVerdict, Switch};
use topics_server_fleet::primary::switch_run::{
    run_primary_switch, CommitAnswer, ConfirmAnswer, SwitchHost, SwitchReport, SwitchRun, SwitchTarget, WorkInFlight, PARK_NOTE,
};
use topics_server_fleet::primary::transport::{encrypted_channel_error, PrimaryTransport};
use topics_server_fleet::primary::write_freeze::WriteFreeze;

use support::{say, Computer, Said};

const SESSION: &str = "0b7c2a52-6d1e-4a3f-9b58-1f2e3d4c5b6a";

/// The fence's side of the server: the real write freeze on the old database.
struct Frozen {
    freeze: WriteFreeze,
    database: PathBuf,
}

impl Host for Frozen {
    fn set_database_read_only(&self, on: bool) {
        if on {
            let _ = self.freeze.hold(&self.database);
        } else {
            self.freeze.release();
        }
    }
    fn select_retired_database_file(&self, _: bool) {}
    fn restart_server(&self) {}
    fn primary_acquired(&self) {}
    fn quiet_mode(&self) -> bool {
        false
    }
}

#[derive(Clone, Default, PartialEq)]
enum Commit {
    #[default]
    Taken,
    Refused,
    AnswerLost,
    NeverAnswers,
    OtherCounts,
}

#[derive(Clone, Default)]
struct Plan {
    commit: Commit,
    /// What the receiver says once it restarted; `None`: it restores and is the primary.
    confirm: Option<ConfirmAnswer>,
    abandons: bool,
    /// Work that never finishes on its own.
    stuck: Vec<WorkInFlight>,
    blind: bool,
    fence_fails: bool,
}

struct Rig {
    old: Computer,
    new: Computer,
    role: Arc<PrimaryRole>,
    fence: Arc<Fence>,
    server: Arc<Frozen>,
    plan: Plan,
    calls: Said,
    polls: AtomicUsize,
    restarts: AtomicUsize,
    sealed_before_commit: AtomicBool,
    /// What the receiver and the old server said while the DB was on its way.
    during_upload: Mutex<Vec<String>>,
}

fn rig(name: &str, plan: Plan) -> Rig {
    let old = Computer::new(&format!("{name}-old"));
    let new = Computer::new(&format!("{name}-new"));
    old.fill(5, 7);
    old.open()
        .execute(
            "INSERT INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES ('topic:topic-1', ?1, 'x', 'x')",
            [SESSION],
        )
        .unwrap();
    let folder = old.projects.join("-src-project");
    std::fs::create_dir_all(folder.join(SESSION).join("subagents")).unwrap();
    std::fs::write(folder.join(format!("{SESSION}.jsonl")), "the context so far\n").unwrap();
    std::fs::write(folder.join(SESSION).join("subagents/agent-1.jsonl"), "sub\n").unwrap();
    std::fs::create_dir_all(old.state.join("nodes")).unwrap();
    std::fs::write(old.state.join("nodes/m-new.token"), "node-token-value\n").unwrap();
    std::fs::write(old.state.join("license-token"), "licence\n").unwrap();
    // The licence is bound to it: the receiver's own gives way.
    for (computer, id) in [(&old, "installation-of-the-old"), (&new, "installation-of-the-new")] {
        std::fs::create_dir_all(&computer.secrets).unwrap();
        std::fs::write(computer.secrets.join("installation-id"), id).unwrap();
    }
    let role = old.role("m-old");
    role.adopt("m-old", 1).unwrap();
    let server = Arc::new(Frozen { freeze: WriteFreeze::default(), database: old.db.clone() });
    let fence = Arc::new(Fence::new(role.clone(), Arc::new(BootHold::new(role.clone())), server.clone(), old.app_data.clone()));
    Rig {
        old,
        new,
        role,
        fence,
        server,
        plan,
        calls: Said::default(),
        polls: AtomicUsize::new(0),
        restarts: AtomicUsize::new(0),
        sealed_before_commit: AtomicBool::new(false),
        during_upload: Mutex::default(),
    }
}

impl Rig {
    fn run(&self) -> SwitchRun {
        SwitchRun {
            database: self.old.db.clone(),
            state_dir: self.old.state.clone(),
            secrets_dir: self.old.secrets.clone(),
            app_data_dir: self.old.app_data.clone(),
            projects_dir: self.old.projects.clone(),
            data_dir: self.old.data.clone(),
            home: self.old.root.to_string_lossy().into_owned(),
            switch: support::switch(),
            role: self.role.clone(),
            local_machine_id: "m-old".into(),
            target: SwitchTarget { id: "m-new".into(), hostname: "new-host".into(), name: "server".into() },
            drain_timeout: Duration::from_millis(50),
            confirm_timeout: Duration::ZERO,
            poll: Duration::from_millis(1),
            chunk_bytes: 64 * 1024,
            log: Box::new(|_| {}),
        }
    }

    async fn switch(&self) -> SwitchReport {
        run_primary_switch(&self.run(), self).await
    }

    fn refused(&self, path: &str, method: &str) -> bool {
        self.fence.retired_refusal(path, method).is_some()
    }

    /// Nothing changed: the old server is the primary and writes again.
    fn assert_untouched(&self) {
        assert!(self.role.is_primary());
        assert_eq!(self.role.epoch(), 1);
        assert!(read_retired(&self.old.app_data).is_none());
        assert!(self.fence.state().is_none() && !self.server.freeze.is_held());
        assert!(!self.old.state.join("primary-outgoing").exists());
        assert_eq!(self.restarts.load(Ordering::SeqCst), 0);
        say(&self.old.open(), "after", "2026-11-28T12:00:00.000Z");
    }

    /// The process ends and starts again: nothing in memory survives, the boot alone decides.
    fn reboot_old(&self) -> (Arc<PrimaryRole>, Fence) {
        self.server.freeze.release();
        self.old.boot().unwrap();
        self.old.ensure_db();
        let role = self.old.role("m-old");
        let server = Arc::new(Frozen { freeze: WriteFreeze::default(), database: self.old.db.clone() });
        let fence = Fence::new(role.clone(), Arc::new(BootHold::new(role.clone())), server, self.old.app_data.clone());
        fence.set(read_retired(&self.old.app_data));
        fence.hold_retired_role(&|_| {});
        (role, fence)
    }
}

impl SwitchHost for Rig {
    fn drain(&self, _: &str) {
        self.calls.push("drain");
    }
    fn undrain(&self, _: &str) {
        self.calls.push("undrain");
    }
    async fn still_working(&self) -> Result<Vec<WorkInFlight>, String> {
        if self.plan.blind {
            return Err("not wired".into());
        }
        if !self.plan.stuck.is_empty() {
            return Ok(self.plan.stuck.clone());
        }
        // The card still running writes its last message during the drain, then finishes.
        if self.polls.fetch_add(1, Ordering::SeqCst) == 0 {
            say(&self.old.open(), "drained", "2026-11-28T12:00:00.000Z");
            return Ok(vec![WorkInFlight { task_id: Some("t1".into()), scheduled_job_id: None, session_key: "topic:card-1".into() }]);
        }
        Ok(Vec::new())
    }
    async fn park(&self, work: &WorkInFlight, note: &str) -> Result<(), String> {
        self.calls.push(format!("park {} {note}", work.task_id.as_deref().unwrap_or(&work.session_key)));
        Ok(())
    }
    fn set_fence(&self, retired: Option<RetiredState>) -> Result<(), String> {
        if self.plan.fence_fails && retired.is_some() {
            return Err("the database could not be made read-only".into());
        }
        self.fence.set(retired);
        Ok(())
    }
    async fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> Result<(), String> {
        if name == "topics.db" && offset == 0 {
            let mut seen = self.during_upload.lock().unwrap();
            for (path, method) in [("/api/auth/devices/d1", "DELETE"), ("/api/nodes/runs/r1", "POST"), ("/ws", "GET"), ("/uploads/x", "PUT")] {
                seen.push(format!("{method} {path} {}", self.refused(path, method)));
            }
            seen.push(format!("reads {}", !self.refused("/api/tasks", "GET")));
            // Neither an internal writer that asks the role nor one that does not can write.
            seen.push(format!("internal {}", self.role.is_this_server_primary(&*self.server)));
            let wrote = self.old.open().execute("UPDATE tasks SET text = 'written during upload'", []);
            seen.push(format!("write {}", wrote.is_ok()));
        }
        support::switch().write_incoming_chunk(&self.new.state, name, offset, &bytes).map(drop)
    }
    async fn commit(&self, manifest: &Value) -> CommitAnswer {
        self.sealed_before_commit.store(read_retired(&self.old.app_data).is_some_and(|r| r.phase == RetiredPhase::Sent), Ordering::SeqCst);
        match self.plan.commit {
            Commit::Refused => return CommitAnswer::Refused { code: "wrong_machine".into(), error: "not me".into() },
            Commit::NeverAnswers => std::future::pending().await,
            _ => {}
        }
        let checks = self.new.receive();
        let local = CommitLocal { hostname: "new-host", epoch: 0, free_bytes: &free_bytes_of, receive: Some(&checks) };
        match support::switch().commit_incoming(&self.new.state, manifest, &local).unwrap() {
            CommitVerdict::Refused { code, error } => CommitAnswer::Refused { code: code.into(), error },
            CommitVerdict::Committed(counts) => match self.plan.commit {
                Commit::AnswerLost => CommitAnswer::Unknown { error: "socket closed".into() },
                Commit::OtherCounts => CommitAnswer::Accepted { counts: json!({ "tasks": 0, "messages": 0, "topics": 0 }) },
                _ => CommitAnswer::Accepted { counts: serde_json::to_value(counts).unwrap() },
            },
        }
    }
    async fn already_there(&self, _: &[Value]) -> (Vec<String>, Option<String>) {
        (Vec::new(), None)
    }
    async fn confirm(&self, _: &str) -> ConfirmAnswer {
        if let Some(answer) = &self.plan.confirm {
            return answer.clone();
        }
        self.new.boot().unwrap();
        ConfirmAnswer::Restored { warning: None }
    }
    async fn abandon(&self, _: &str) -> bool {
        self.calls.push("abandon");
        if self.plan.abandons {
            Switch::discard_incoming(&self.new.state).unwrap();
        }
        self.plan.abandons
    }
    fn restart_self(&self) {
        self.restarts.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn moves_the_database_the_state_and_the_transcripts_behind_the_fence() {
    let r = rig("moves", Plan::default());
    let report = r.switch().await;
    assert_eq!(report.outcome, "switched", "{report:?}");
    assert_eq!((report.epoch, r.restarts.load(Ordering::SeqCst)), (Some(2), 1));
    assert_eq!(
        *r.during_upload.lock().unwrap(),
        [
            "DELETE /api/auth/devices/d1 true", "POST /api/nodes/runs/r1 true", "GET /ws true", "PUT /uploads/x true",
            "reads true", "internal false", "write false",
        ]
    );
    assert!(r.sealed_before_commit.load(Ordering::SeqCst));
    // The write made during the drain is in the copy, and the new computer is the primary at epoch+1.
    assert_eq!(r.new.count("SELECT COUNT(*) FROM messages"), 8);
    assert_eq!(report.counts.map(|c| (c.tasks, c.messages, c.topics)), Some((5, 8, 1)));
    let new = r.new.role("m-new");
    assert!(new.is_primary());
    assert_eq!(new.epoch(), 2);
    assert_eq!(std::fs::read_to_string(r.new.state.join("nodes/m-new.token")).unwrap(), "node-token-value\n");
    let transcripts = r.new.projects.join("-src-project");
    assert_eq!(std::fs::read_to_string(transcripts.join(format!("{SESSION}.jsonl"))).unwrap(), "the context so far\n");
    assert!(transcripts.join(SESSION).join("subagents/agent-1.jsonl").exists());
    assert_eq!(std::fs::read_to_string(r.new.secrets.join("installation-id")).unwrap(), "installation-of-the-old");
    // Secrets and the database arrive owner-only.
    #[cfg(unix)]
    for path in [r.new.db.clone(), r.new.state.join("nodes/m-new.token"), r.new.secrets.join("installation-id")] {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600, "{}", path.display());
    }

    // The old one: no longer the primary, refusing writes before and after its restart.
    assert!(!r.role.is_primary());
    assert!(r.refused("/api/tasks", "POST") && !r.refused("/api/tasks", "GET"));
    assert_eq!(read_retired(&r.old.app_data).unwrap().phase, RetiredPhase::PendingSetAside);
    let (role, fence) = r.reboot_old();
    assert!(!role.is_primary());
    assert!(fence.retired_refusal("/api/tasks", "POST").is_some() && fence.retired_refusal("/api/auth/pair/request", "POST").is_none());
    assert_eq!(read_retired(&r.old.app_data).unwrap().phase, RetiredPhase::SetAside);
    assert!(PathBuf::from(format!("{}.prima-2", r.old.db.display())).exists());
    assert!(!r.old.state.join("nodes").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_commit_undoes_everything() {
    let r = rig("refused", Plan { commit: Commit::Refused, ..Plan::default() });
    let report = r.switch().await;
    assert_eq!((report.outcome, report.step, report.error.as_deref()), ("refused", "commit", Some("wrong_machine: not me")));
    assert_eq!(r.calls.list(), ["drain", "undrain"]);
    r.assert_untouched();
    let (role, fence) = r.reboot_old();
    assert!(role.is_primary() && fence.retired_refusal("/api/tasks", "POST").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_commit_whose_answer_never_came_leaves_one_primary() {
    for (name, commit) in [("lost", Commit::AnswerLost), ("counts", Commit::OtherCounts)] {
        let r = rig(name, Plan { commit, ..Plan::default() });
        let report = r.switch().await;
        assert_eq!(report.outcome, "uncertain", "{report:?}");
        assert_eq!(r.restarts.load(Ordering::SeqCst), 0);
        assert!(!r.role.is_primary() && r.server.freeze.is_held());
        assert!(!r.old.state.join("primary-outgoing").exists());
        let (role, fence) = r.reboot_old();
        assert!(!role.is_primary() && fence.retired_refusal("/api/tasks", "POST").is_some());
        r.new.boot().unwrap();
        let new = r.new.role("m-new");
        assert!(new.is_primary());
        assert_eq!(new.epoch(), 2);
        // Uncertain keeps the data where it is: nobody knows yet which copy is the live one.
        assert!(r.old.db.exists() && !PathBuf::from(format!("{}.prima-2", r.old.db.display())).exists());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_while_the_commit_is_in_flight_boots_fenced_and_a_secondary() {
    let r = rig("crash", Plan { commit: Commit::NeverAnswers, ..Plan::default() });
    assert!(tokio::time::timeout(Duration::from_secs(3), r.switch()).await.is_err());
    assert_eq!(read_retired(&r.old.app_data).unwrap().phase, RetiredPhase::Sent);
    assert!(r.role.is_primary(), "the role had not moved yet");
    let (role, fence) = r.reboot_old();
    assert!(!role.is_primary());
    assert_eq!(role.epoch(), 2);
    assert!(fence.retired_refusal("/api/auth/devices/d1", "DELETE").is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn reclaim_is_only_out_of_an_uncertain_switch() {
    let r = rig("reclaim", Plan { commit: Commit::AnswerLost, ..Plan::default() });
    r.switch().await;
    assert_eq!(r.fence.reclaim(), Ok(3));
    assert!(r.role.is_primary() && !r.server.freeze.is_held());
    assert!(read_retired(&r.old.app_data).is_none() && !r.refused("/api/tasks", "POST"));
    say(&r.old.open(), "after", "2026-11-28T12:00:00.000Z");
    // The role file is the record of what the frozen database could not take.
    assert_eq!(r.old.role("m-old").epoch(), 3);

    let done = rig("reclaim-done", Plan::default());
    done.switch().await;
    assert_eq!(done.fence.reclaim().unwrap_err().0, "not_uncertain");
    assert!(!done.role.is_primary());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restore_that_failed_there_is_dropped_and_an_unconfirmed_one_is_uncertain() {
    let failed = Some(ConfirmAnswer::Failed { error: "disk full".into() });
    let r = rig("failed", Plan { confirm: failed.clone(), abandons: true, ..Plan::default() });
    let report = r.switch().await;
    assert_eq!((report.outcome, report.step), ("refused", "abandon"), "{report:?}");
    r.assert_untouched();

    for (name, confirm, step) in [("kept", failed, "abandon"), ("silent", Some(ConfirmAnswer::Waiting), "confirm")] {
        let r = rig(name, Plan { confirm, ..Plan::default() });
        let report = r.switch().await;
        assert_eq!((report.outcome, report.step), ("uncertain", step), "{report:?}");
        assert!(!r.role.is_primary() && r.refused("/api/tasks", "POST"));
        assert_eq!(read_retired(&r.old.app_data).unwrap().phase, RetiredPhase::Uncertain);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn work_still_running_when_the_drain_is_over_is_parked_with_a_note() {
    let stuck = vec![WorkInFlight { task_id: Some("t3".into()), scheduled_job_id: None, session_key: "topic:card-3".into() }];
    let r = rig("park", Plan { stuck, ..Plan::default() });
    let report = r.switch().await;
    assert_eq!((report.outcome, report.parked.clone()), ("switched", vec!["t3".to_string()]), "{report:?}");
    assert_eq!(r.calls.list(), ["drain".to_string(), format!("park t3 {PARK_NOTE}")]);
}

#[tokio::test(flavor = "multi_thread")]
async fn refused_before_anything_moves() {
    let blind = rig("blind", Plan { blind: true, ..Plan::default() });
    assert_eq!(blind.switch().await.step, "drain");
    blind.assert_untouched();

    let unfenced = rig("unfenced", Plan { fence_fails: true, ..Plan::default() });
    let report = unfenced.switch().await;
    assert_eq!((report.outcome, report.step), ("refused", "fence"), "{report:?}");
    assert!(!unfenced.new.state.join("primary-incoming").exists(), "nothing left this computer");
    unfenced.assert_untouched();

    let r = rig("check", Plan::default());
    let mut run = r.run();
    run.target.id = "m-old".into();
    assert_eq!(run_primary_switch(&run, &r).await.error.as_deref(), Some("the target is this computer"));
    r.role.adopt("m-other", 2).unwrap();
    assert_eq!(r.switch().await.error.as_deref(), Some("this server is not the primary"));
    assert!(r.calls.list().is_empty(), "not even a drain");
}

#[test]
fn the_bundle_leaves_only_over_an_encrypted_channel() {
    for good in ["https://node.example:3333", "http://127.0.0.1:43001", "http://[::1]:43001", "http://localhost:1"] {
        assert_eq!(encrypted_channel_error(good), None, "{good}");
    }
    for bad in ["http://192.168.1.20:3333", "http://node.tailnet.example:3333", "http://127.0.0.1.attacker.example", "not a url"] {
        assert!(encrypted_channel_error(bad).is_some(), "{bad}");
    }
}

#[derive(Clone, Default)]
struct Wire {
    answer: Arc<Mutex<Option<(u16, Value)>>>,
    asked: Arc<Mutex<Vec<FetchRequest>>>,
}

impl Transport for Wire {
    async fn fetch(&self, request: FetchRequest) -> Result<FetchResponse, String> {
        self.asked.lock().unwrap().push(request);
        let (status, body) = self.answer.lock().unwrap().clone().ok_or("connection refused")?;
        Ok(FetchResponse { status, headers: Vec::new(), body: Ok(body.to_string().into_bytes()) })
    }
}

/// Only an explicit no is safe to undo: every other answer to a commit leaves the switch uncertain.
#[tokio::test(flavor = "multi_thread")]
async fn only_an_explicit_refusal_of_the_commit_is_a_no() {
    let old = Computer::new("wire");
    let role = old.role("m-old");
    role.adopt("m-old", 1).unwrap();
    let wire = Wire::default();
    let transport =
        PrimaryTransport { transport: wire.clone(), base_url: "https://node".into(), token: "tok".into(), role, user_agent: "Topics/1 (h)".into() };
    let says = |status: u16, body: Value| *wire.answer.lock().unwrap() = Some((status, body));
    let manifest = json!({});
    assert!(matches!(transport.commit(&manifest).await, CommitAnswer::Unknown { .. }));
    for (status, body) in [(500, json!({ "code": "x" })), (502, json!("proxy")), (403, json!({})), (200, json!({ "ok": true }))] {
        says(status, body);
        assert!(matches!(transport.commit(&manifest).await, CommitAnswer::Unknown { .. }), "{status}");
    }
    says(409, json!({ "code": "stale_epoch", "error": "old" }));
    assert_eq!(transport.commit(&manifest).await, CommitAnswer::Refused { code: "stale_epoch".into(), error: "old".into() });
    says(200, json!({ "ok": true, "counts": { "tasks": 1 } }));
    assert_eq!(transport.commit(&manifest).await, CommitAnswer::Accepted { counts: json!({ "tasks": 1 }) });

    let headers = wire.asked.lock().unwrap()[0].headers.clone();
    for header in [("Cookie", "topics_device=tok"), ("x-topics-primary-epoch", "1"), ("x-topics-primary-machine", "m-old")] {
        assert!(headers.contains(&(header.0.to_string(), header.1.to_string())), "{headers:?}");
    }

    // The restore is confirmed by the commit's secret alone, and only a primary counts.
    says(200, json!({ "state": "restored", "primary": false }));
    assert_eq!(transport.confirm("s").await, ConfirmAnswer::Waiting);
    says(200, json!({ "state": "restored", "primary": true, "warning": "replica" }));
    assert_eq!(transport.confirm("s").await, ConfirmAnswer::Restored { warning: Some("replica".into()) });
    says(404, json!({ "state": "failed" }));
    assert_eq!(transport.confirm("s").await, ConfirmAnswer::Waiting);
    assert!(!transport.abandon("s").await);
    let last = wire.asked.lock().unwrap().last().unwrap().headers.clone();
    assert!(last.iter().all(|(n, _)| n != "Cookie"), "{last:?}");
    // A lookup the receiver refuses ships everything, and says why.
    let (have, note) = transport.already_there(&[json!({ "name": "topics.db" })]).await;
    assert!(have.is_empty() && note.unwrap().contains("HTTP 404"));
}
