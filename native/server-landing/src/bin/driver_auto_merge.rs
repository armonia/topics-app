//! Runs the automatic merge for the parity tests: `parity/auto_merge-driver.ts`
//! is the other end. Not a server.
//!
//! One JSON message per line. `{id, op, instance, args}` asks for a call, that
//! runs in a thread of its own and ends with `{id, result}` or `{id, threw}`.
//! Whatever the library needs from the rest of the server is asked back as
//! `{call, instance, op, port, args}` and answered `{reply, value}` or
//! `{reply, threw}`; while a port that was given a closure is open,
//! `{callback: {call, id, name, args}}` runs it in the asking thread and
//! `{callbackDone, value}` or `{callbackDone, threw}` tells how it went.
//!
//! Two channels speak it: stdin and stdout, and the two named pipes of
//! `TOPICS_PARITY_SYNC_IN` and `TOPICS_PARITY_SYNC_OUT` for the calls that are
//! synchronous in Bun. A call keeps to the channel it came from.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use topics_server_landing::api::CommitStatus;
use topics_server_landing::auto_merge::*;
use topics_server_landing::conflict::git::BranchHead;
use topics_server_landing::ports::*;
use topics_server_landing::testing::LocalRunner;

/// A synchronous call blocks the whole of the other side: past this it is stuck
/// (typically on a lock that a call waiting for that side still holds).
const SYNC_CALL_LIMIT: Duration = Duration::from_secs(60);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

struct Channel {
    out: Mutex<Box<dyn Write + Send>>,
    /// The threads waiting for the answer of a port, by number of the call.
    asking: Mutex<HashMap<u64, Sender<Value>>>,
    sync: bool,
}

impl Channel {
    fn new(out: impl Write + Send + 'static, sync: bool) -> Arc<Self> {
        Arc::new(Self {
            out: Mutex::new(Box::new(out)),
            asking: Mutex::default(),
            sync,
        })
    }

    fn send(&self, message: &Value) {
        let mut out = lock(&self.out);
        // The other side is gone: so is the reason to run.
        if writeln!(out, "{message}")
            .and_then(|()| out.flush())
            .is_err()
        {
            std::process::exit(0);
        }
    }
}

#[derive(Clone)]
struct Asker {
    channel: Arc<Channel>,
    op: u64,
}

thread_local! {
    /// The call this thread runs; a thread of the library's own has none.
    static ASKER: RefCell<Option<Asker>> = const { RefCell::new(None) };
}

static MAIN: OnceLock<Arc<Channel>> = OnceLock::new();
static NEXT: AtomicU64 = AtomicU64::new(1);

fn thrown(message: impl Into<String>) -> Thrown {
    Thrown(message.into())
}

/// `{key: value}` with the outcome of a call.
fn outcome(key: &str, id: u64, field: &str, answer: Answer<Value>) -> Value {
    let mut message = Map::new();
    message.insert(key.into(), id.into());
    match answer {
        Ok(value) => message.insert(field.into(), value),
        Err(Thrown(why)) => message.insert("threw".into(), why.into()),
    };
    Value::Object(message)
}

fn decoded<T: DeserializeOwned>(value: Value, what: &str) -> Answer<T> {
    let shown = value.to_string();
    serde_json::from_value(value).map_err(|e| {
        thrown(format!(
            "driver: {what}: {e} in {}",
            shown.chars().take(300).collect::<String>()
        ))
    })
}

type Closures<'a> = &'a dyn Fn(&str, &Args) -> Answer<Value>;

/// Asks a port of the other side, running the closures it calls back meanwhile.
fn ask_with(instance: u64, port: &str, args: Value, closures: Closures<'_>) -> Answer<Value> {
    let asker = ASKER.with(|asker| asker.borrow().clone());
    let (line, op) = match &asker {
        Some(asker) => (Arc::clone(&asker.channel), Some(asker.op)),
        None => (
            Arc::clone(MAIN.get().ok_or_else(|| thrown("driver: no channel"))?),
            None,
        ),
    };
    let call = NEXT.fetch_add(1, Ordering::Relaxed);
    let (tell, told) = channel();
    lock(&line.asking).insert(call, tell);
    line.send(&json!({ "call": call, "instance": instance, "op": op, "port": port, "args": args }));
    let answer = loop {
        let Ok(mut message) = told.recv() else {
            break Err(thrown("driver: the other side is gone"));
        };
        if let Some(callback) = message.get_mut("callback").map(Value::take) {
            let id = callback["id"].as_u64().unwrap_or(0);
            let done = closures(
                callback["name"].as_str().unwrap_or(""),
                &Args::of(&callback),
            );
            line.send(&outcome("callbackDone", id, "value", done));
            continue;
        }
        break match message.get("threw").and_then(Value::as_str) {
            Some(why) => Err(thrown(why)),
            None => Ok(message
                .get_mut("value")
                .map(Value::take)
                .unwrap_or(Value::Null)),
        };
    };
    lock(&line.asking).remove(&call);
    answer
}

/// A `Got<T>` as Bun writes it: `{ok: true, value}` or `{ok: false, error}`.
#[derive(Deserialize)]
struct WireGot {
    ok: bool,
    #[serde(default)]
    value: Value,
    #[serde(default)]
    error: String,
}

fn got<T: DeserializeOwned>(raw: Value, what: &str) -> Answer<Got<T>> {
    let read: WireGot = decoded(raw, what)?;
    if read.ok {
        decoded(read.value, what).map(Ok)
    } else {
        Ok(Err(read.error))
    }
}

fn wire_got<T: Serialize>(got: &Got<T>) -> Value {
    match got {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[derive(Deserialize)]
struct WireOutput {
    code: i32,
    #[serde(default)]
    stdout: String,
    #[serde(default)]
    stderr: String,
}

fn output(value: Value, what: &str) -> Answer<Output> {
    decoded::<WireOutput>(value, what).map(|o| Output {
        code: o.code,
        stdout: o.stdout,
        stderr: o.stderr,
    })
}

fn wire_output(o: &Output) -> Value {
    json!({ "code": o.code, "stdout": o.stdout, "stderr": o.stderr })
}

/// Every port, asked to the other side for one instance (0 = a call without one).
#[derive(Clone, Copy)]
struct Remote(u64);

impl Remote {
    fn raw(&self, port: &str, args: Value) -> Answer<Value> {
        ask_with(self.0, port, args, &|name, _| {
            Err(thrown(format!("driver: {name} is no closure of this port")))
        })
    }

    fn ask<T: DeserializeOwned>(&self, port: &str, args: Value) -> Answer<T> {
        decoded(self.raw(port, args)?, port)
    }

    /// For the ports whose trait has no way to fail: the call around it answers `threw`.
    fn sure<T: DeserializeOwned>(&self, port: &str, args: Value) -> T {
        self.ask(port, args)
            .unwrap_or_else(|Thrown(why)| panic!("{why}"))
    }

    fn output(&self, port: &str, args: Value) -> Answer<Output> {
        output(self.raw(port, args)?, port)
    }
}

fn extra_json(extra: GitExtra<'_>) -> Value {
    let mut out = Map::new();
    if !extra.env.is_empty() {
        out.insert(
            "env".into(),
            extra
                .env
                .iter()
                .map(|(k, v)| ((*k).to_owned(), Value::from(*v)))
                .collect::<Map<_, _>>()
                .into(),
        );
    }
    if let Some(text) = extra.stdin {
        out.insert("stdin".into(), text.into());
    }
    if out.is_empty() {
        Value::Null
    } else {
        out.into()
    }
}

impl LandGit for Remote {
    fn git_with(&self, cwd: &str, args: &[&str], extra: GitExtra<'_>) -> Answer<Output> {
        self.output("git.git_with", json!([cwd, args, extra_json(extra)]))
    }
}

impl GitIdentity for Remote {
    fn env_for(&self, cwd: &str) -> Vec<(String, String)> {
        self.sure("identity.env_for", json!([cwd]))
    }
}

impl MergeCard for Remote {
    fn resolve_task_merge(&self, task_id: &str) -> Answer<Option<TaskMergeTarget>> {
        self.ask("card.resolve_task_merge", json!([task_id]))
    }
    fn default_branch_of(&self, repo: &str) -> Answer<String> {
        self.ask("card.default_branch_of", json!([repo]))
    }
    fn declared_delivery(&self, task_id: &str) -> Answer<Option<DeclaredDelivery>> {
        self.ask("card.declared_delivery", json!([task_id]))
    }
    fn own_branches(&self, task_id: &str) -> Answer<Vec<String>> {
        self.ask("card.own_branches", json!([task_id]))
    }
    fn approved_at(&self, task_id: &str) -> Answer<Option<String>> {
        self.ask("card.approved_at", json!([task_id]))
    }
    fn forced_at(&self, task_id: &str) -> Answer<Option<String>> {
        self.ask("card.forced_at", json!([task_id]))
    }
}

impl Checkouts for Remote {
    fn landing_base(&self, repo: &str, main: &str) -> Answer<LandingBase> {
        self.ask("checkouts.landing_base", json!([repo, main]))
    }
    fn scratch_dir(&self, kind: &str) -> Answer<String> {
        self.ask("checkouts.scratch_dir", json!([kind]))
    }
    fn scratch_id(&self, parts: &[&str]) -> Answer<String> {
        self.ask("checkouts.scratch_id", json!([parts]))
    }
    fn discard(&self, repo: &str, path: &str) -> Answer<()> {
        self.raw("checkouts.discard", json!([repo, path]))
            .map(|_| ())
    }
    fn registration_lost(&self, path: &str) -> Answer<bool> {
        self.ask("checkouts.registration_lost", json!([path]))
    }
    fn has_no_git(&self, path: &str) -> Answer<bool> {
        self.ask("checkouts.has_no_git", json!([path]))
    }
    fn is_own_git_root(&self, path: &str) -> Answer<bool> {
        self.ask("checkouts.is_own_git_root", json!([path]))
    }
    fn real_dirt_paths(&self, porcelain: &str) -> Answer<Vec<String>> {
        self.ask("checkouts.real_dirt_paths", json!([porcelain]))
    }
}

impl CommitFacts for Remote {
    fn is_plain_branch(&self, name: &str) -> Answer<bool> {
        self.ask("commits.is_plain_branch", json!([name]))
    }
    fn carried_branch(
        &self,
        delivery: Option<&str>,
        prior: Option<&str>,
    ) -> Answer<Option<String>> {
        self.ask("commits.carried_branch", json!([delivery, prior]))
    }
    fn commit_is_in(&self, repo: &str, sha: &str, reference: &str) -> Answer<Option<bool>> {
        self.ask("commits.commit_is_in", json!([repo, sha, reference]))
    }
    fn commit_status(&self, repo: &str, sha: &str, main: &str) -> Answer<CommitStatus> {
        match self
            .ask::<String>("commits.commit_status", json!([repo, sha, main]))?
            .as_str()
        {
            "merged" => Ok(CommitStatus::Merged),
            "unmerged" => Ok(CommitStatus::Unmerged),
            "reverted" => Ok(CommitStatus::Reverted),
            "gone" => Ok(CommitStatus::Gone),
            "empty" => Ok(CommitStatus::Empty),
            other => Err(thrown(format!("driver: unknown commit status {other}"))),
        }
    }
    fn content_is_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool> {
        self.ask("commits.content_is_on_main", json!([repo, reference, main]))
    }
    fn content_was_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool> {
        self.ask(
            "commits.content_was_on_main",
            json!([repo, reference, main]),
        )
    }
    fn other_local_branches(
        &self,
        repo: &str,
        branch: &str,
        main: &str,
        own_refs: &[String],
        own_prefixes: &[String],
    ) -> Answer<Option<Vec<String>>> {
        self.ask(
            "commits.other_local_branches",
            json!([repo, branch, main, own_refs, own_prefixes]),
        )
    }
    fn count_own_commits(
        &self,
        repo: &str,
        branch: &str,
        main: &str,
        others: &[String],
    ) -> Answer<Option<i64>> {
        self.ask(
            "commits.count_own_commits",
            json!([repo, branch, main, others]),
        )
    }
    fn landed_merge_exists(&self, repo: &str, task_id: &str, main: &str) -> Answer<bool> {
        self.ask("commits.landed_merge_exists", json!([repo, task_id, main]))
    }
    fn migration_collision(&self, repo: &str, branch: &str, main: &str) -> Answer<Option<String>> {
        self.ask("commits.migration_collision", json!([repo, branch, main]))
    }
    fn spec_id_collision(&self, cwd: &str, reference: &str, main: &str) -> Answer<Option<String>> {
        self.ask("commits.spec_id_collision", json!([cwd, reference, main]))
    }
    fn manifest_out_of_order(&self, manifest: &str) -> Answer<bool> {
        self.ask("commits.manifest_out_of_order", json!([manifest]))
    }
}

impl SpecIds for Remote {
    fn plan_duplicate_ids(&self, merged: &str, main: Option<&str>) -> Answer<Vec<DuplicatePlan>> {
        self.ask("spec_ids.plan_duplicate_ids", json!([merged, main]))
    }
    fn apply_renumber(
        &self,
        text: &str,
        occurrence: &RequirementOccurrence,
        new_id: &str,
    ) -> Answer<String> {
        self.ask("spec_ids.apply_renumber", json!([text, occurrence, new_id]))
    }
    fn rewrite_references(
        &self,
        text: &str,
        old_id: &str,
        new_id: &str,
        owned: &[usize],
        collapsed: &[usize],
    ) -> Answer<Option<String>> {
        self.ask(
            "spec_ids.rewrite_references",
            json!([text, old_id, new_id, owned, collapsed]),
        )
    }
}

impl ProjectTools for Remote {
    fn missing_package_manager(&self, dir: &str) -> Answer<Option<String>> {
        self.ask("tools.missing_package_manager", json!([dir]))
    }
    fn run_script_argv(&self, dir: &str, args: &[&str]) -> Answer<Vec<String>> {
        self.ask("tools.run_script_argv", json!([dir, args]))
    }
    fn install_dependencies(&self, dir: &str) -> Answer<InstallOutcome> {
        self.ask("tools.install_dependencies", json!([dir]))
    }
    fn bundle_breakage(&self, dir: &str) -> Answer<Option<String>> {
        self.ask("tools.bundle_breakage", json!([dir]))
    }
}

impl RepoScripts for Remote {
    fn build_client(&self, cwd: &str) -> Answer<Output> {
        self.output("scripts.build_client", json!([cwd]))
    }
    fn regenerate_baseline(&self, cwd: &str, file: &str) -> Answer<Output> {
        self.output("scripts.regenerate_baseline", json!([cwd, file]))
    }
    fn regenerate_manifest(&self, cwd: &str) -> Answer<Output> {
        self.output("scripts.regenerate_manifest", json!([cwd]))
    }
    fn static_gates(&self, cwd: &str) -> Answer<Option<StaticGateVerdict>> {
        self.ask("scripts.static_gates", json!([cwd]))
    }
    fn verify_bundle(&self, public_dir: &str) -> Answer<Option<String>> {
        self.ask("scripts.verify_bundle", json!([public_dir]))
    }
}

impl MergeMessages for Remote {
    fn neutralize_refused(&self, cwd: &str, neutral: &str) -> Answer<bool> {
        self.ask("messages.neutralize_refused", json!([cwd, neutral]))
    }
    fn refused(&self, cwd: &str, parent: &str, message: &str) -> Answer<bool> {
        self.ask("messages.refused", json!([cwd, parent, message]))
    }
}

impl QueueDoor for Remote {
    fn requeue_state(&self, cwd: &str, pr: u64) -> Answer<Option<Got<RequeueFacts>>> {
        match self.raw("pulls.requeue_state", json!([cwd, pr]))? {
            Value::Null => Ok(None),
            read => got(read, "pulls.requeue_state").map(Some),
        }
    }
    fn enqueue(&self, cwd: &str, id: &str, head: &str) -> Answer<Got<String>> {
        got(
            self.raw("pulls.enqueue", json!([cwd, id, head]))?,
            "pulls.enqueue",
        )
    }
    fn merge_queue_hold(
        &self,
        repo: &str,
        branch: &str,
        tip: Option<&str>,
        rearm: &Rearm<'_>,
    ) -> Answer<Option<QueueHold>> {
        let stamps = json!({ "approvedAt": rearm.approved_at, "forcedAt": rearm.forced_at });
        let held = ask_with(
            self.0,
            "pulls.merge_queue_hold",
            json!([repo, branch, tip, stamps]),
            &|_, args| {
                Ok(
                    match (rearm.enqueue)(args.get(0)?, &args.get::<String>(1)?)? {
                        Ok(value) => json!({ "ok": true, "value": value }),
                        Err(refused) => {
                            json!({ "ok": false, "error": refused.error, "later": refused.later })
                        }
                    },
                )
            },
        )?;
        decoded(held, "pulls.merge_queue_hold")
    }
    fn merged_of(&self, cwd: &str, branch: &str) -> Answer<Got<Vec<QueuedPullRequest>>> {
        got(
            self.raw("pulls.merged_of", json!([cwd, branch]))?,
            "pulls.merged_of",
        )
    }
}

impl LandingSteps for Remote {
    fn undo_merge(&self, merge: LandMerge<'_>) -> Answer<Option<String>> {
        let LandMerge {
            cwd,
            branch,
            default_branch,
            before,
            live,
        } = merge;
        self.ask("steps.undo_merge", json!([{ "cwd": cwd, "branch": branch, "defaultBranch": default_branch, "before": before, "live": live }]))
    }
    fn attribution(
        &self,
        repo: &str,
        branch: &str,
        base: &str,
        exclude: &[String],
    ) -> Answer<AttributionReading> {
        self.ask("steps.attribution", json!([repo, branch, base, exclude]))
    }
    fn last_look(&self, look: LastLook<'_>) -> Answer<Option<LastLookStop>> {
        let asked = json!([{ "cwd": look.cwd, "branch": look.branch, "pinned": look.pinned, "beforeMerge": look.before_merge.is_some() }]);
        let stop = ask_with(
            self.0,
            "steps.last_look",
            asked,
            &|_, args| match look.before_merge {
                Some(before_merge) => {
                    before_merge(args.get::<Option<String>>(0)?.as_deref()).map(Value::from)
                }
                None => Ok(Value::Null),
            },
        )?;
        decoded(stop, "steps.last_look")
    }
    fn content_proof(
        &self,
        repo: &str,
        sha: &str,
        main: &str,
        task_id: &str,
    ) -> Answer<Option<OnMainProof>> {
        self.ask("steps.content_proof", json!([repo, sha, main, task_id]))
    }
    fn merged_pull_request_carries(
        &self,
        got: &Got<Vec<QueuedPullRequest>>,
        sha: &str,
        is_ancestor: IsAncestor<'_>,
    ) -> Answer<bool> {
        let carries = ask_with(
            self.0,
            "steps.merged_pull_request_carries",
            json!([wire_got(got), sha]),
            &|_, args| {
                is_ancestor(&args.get::<String>(0)?, &args.get::<String>(1)?).map(Value::from)
            },
        )?;
        decoded(carries, "steps.merged_pull_request_carries")
    }
    fn land_via_pull_request(&self, request: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        let LandViaPrRequest {
            cwd,
            branch,
            merge_message,
            expected_head,
        } = request;
        self.ask("steps.land_via_pull_request", json!([{ "cwd": cwd, "branch": branch, "mergeMessage": merge_message, "expectedHead": expected_head }]))
    }
    fn requeue_note(&self, pr: u64, requeued: &Requeued) -> Answer<String> {
        self.ask("steps.requeue_note", json!([pr, requeued]))
    }
    fn photograph_work(&self, cwd: &str, task_id: &str) -> Answer<Option<String>> {
        self.ask("steps.photograph_work", json!([cwd, task_id]))
    }
    fn precheck_live_checkout(&self, cwd: &str, theirs: &str) -> Answer<Advance> {
        self.ask("steps.precheck_live_checkout", json!([cwd, theirs]))
    }
    fn advance_live_checkout(&self, cwd: &str, target: &str) -> Answer<Advance> {
        self.ask("steps.advance_live_checkout", json!([cwd, target]))
    }
}

impl ThreadRules for Remote {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool {
        self.sure("rules.ask_needs_person", json!([text, class]))
    }
    fn agent_asks(&self, thread: &[ThreadComment]) -> bool {
        self.sure("rules.agent_asks", json!([thread]))
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        self.sure("rules.held_by_bounce_cap", json!([description]))
    }
    fn closes_alone(&self, labels: &[String], checks_state: Option<&str>) -> bool {
        self.sure("rules.closes_alone", json!([labels, checks_state]))
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        self.sure("rules.is_ci_evidence", json!([cmd]))
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        self.sure("rules.is_thread_speech", json!([comment]))
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        self.sure("rules.is_person_speech", json!([comment]))
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        self.sure("rules.author_kind", json!([author]))
    }
}

impl StallCounter for Remote {
    fn round(&self, task_id: &str, stalled: bool, now_ms: i64) -> StallRound {
        self.sure("stall.round", json!([task_id, stalled, now_ms]))
    }
    fn keep_only(&self, in_review: &[String]) {
        self.sure::<Value>("stall.keep_only", json!([in_review]));
    }
}

impl AutoLandDeps for Remote {
    fn read(&self, task_id: &str, project_id: &str) -> Answer<Option<CardReading>> {
        self.ask("deps.read", json!([task_id, project_id]))
    }
    fn board(&self, project_id: &str) -> Answer<AutoLandBoard> {
        self.ask("deps.board", json!([project_id]))
    }
    fn land(&self, project_id: &str, task_id: &str, recheck: BeforeMerge) -> Answer<()> {
        // It outlives this call: the other side runs it later, by number.
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        lock(state()).rechecks.insert(number, recheck);
        self.raw("deps.land", json!([project_id, task_id, number]))
            .map(|_| ())
    }
    fn note(&self, task_id: &str, text: &str) -> Answer<()> {
        self.raw("deps.note", json!([task_id, text])).map(|_| ())
    }
    fn note_stale_checks(
        &self,
        task_id: &str,
        checks_commit: Option<&str>,
        delivery_commit: &str,
    ) -> Answer<()> {
        self.raw(
            "deps.note_stale_checks",
            json!([task_id, checks_commit, delivery_commit]),
        )
        .map(|_| ())
    }
    /// `undefined` cannot travel: the other side says `"unknown"`.
    fn head(&self, task_id: &str) -> Answer<BranchHead> {
        Ok(
            match self.ask::<Option<String>>("deps.head", json!([task_id]))? {
                None => BranchHead::Unreadable,
                Some(said) if said == "unknown" => BranchHead::Unknown,
                Some(sha) => BranchHead::At(sha),
            },
        )
    }
    fn head_moved(&self, task_id: &str) {
        self.sure::<Value>("deps.head_moved", json!([task_id]));
    }
    fn left_to_person(&self, task_id: &str, commit: &str) {
        self.sure::<Value>("deps.left_to_person", json!([task_id, commit]));
    }
    fn files(&self, task_id: &str, commit: &str) -> Answer<Option<Vec<String>>> {
        self.ask("deps.files", json!([task_id, commit]))
    }
    fn referenced(
        &self,
        task_id: &str,
        commit: &str,
        files: &[String],
    ) -> Answer<Option<Vec<String>>> {
        self.ask("deps.referenced", json!([task_id, commit, files]))
    }
    fn live_turns(&self, inside_land: bool) -> Answer<Option<u64>> {
        self.ask("deps.live_turns", json!([inside_land]))
    }
    fn card_turn_live(&self, task_id: &str) -> Answer<bool> {
        self.ask("deps.card_turn_live", json!([task_id]))
    }
    fn sight_delegated(&self, task_id: &str, project_id: &str) -> Answer<bool> {
        self.ask("deps.sight_delegated", json!([task_id, project_id]))
    }
    fn person_paths(&self, project_id: &str) -> Answer<Vec<PersonPath>> {
        self.ask("deps.person_paths", json!([project_id]))
    }
    fn waits_for_turns(&self, task_id: &str) -> Answer<bool> {
        self.ask("deps.waits_for_turns", json!([task_id]))
    }
    fn log(&self, line: &str) {
        self.sure::<Value>("deps.log", json!([line]));
    }
}

#[derive(Default)]
struct State {
    merges: HashMap<u64, Arc<TaskAutoMerge>>,
    landers: HashMap<u64, AutoLander>,
    rechecks: HashMap<u64, BeforeMerge>,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Mutex::default)
}

/// The arguments of a call. One that is missing reads as `null`.
struct Args(Vec<Value>);

impl Args {
    fn of(message: &Value) -> Self {
        Self(message["args"].as_array().cloned().unwrap_or_default())
    }

    fn get<T: DeserializeOwned>(&self, at: usize) -> Answer<T> {
        decoded(
            self.0.get(at).cloned().unwrap_or(Value::Null),
            &format!("argument {at}"),
        )
    }

    fn text(&self, at: usize) -> Answer<String> {
        self.get(at)
    }
}

fn wire<T: Serialize>(value: T) -> Answer<Value> {
    serde_json::to_value(value).map_err(|e| thrown(format!("driver: {e}")))
}

/// A field that is absent, null or a text.
fn text_field(value: &Value, name: &str) -> Option<Option<String>> {
    value.get(name).map(|v| v.as_str().map(str::to_owned))
}

fn realign_outcome(outcome: RealignOutcome) -> Value {
    let mut out = Map::new();
    let mut put = |key: &str, value: Value| {
        out.insert(key.into(), value);
    };
    match outcome {
        RealignOutcome::Done { note, commit } => {
            put("ok", true.into());
            put("note", note.into());
            if let Some(commit) = commit {
                put("commit", commit.into());
            }
        }
        RealignOutcome::Blocked {
            reason,
            files,
            unmeasured,
            kept,
        } => {
            put("ok", false.into());
            put("reason", reason.into());
            if let Some(files) = files {
                put("files", files.into());
            }
            for (key, set) in [("unmeasured", unmeasured), ("kept", kept)] {
                if set {
                    put(key, true.into());
                }
            }
        }
    }
    out.into()
}

fn new_merge(instance: u64) -> TaskAutoMerge {
    let remote = Arc::new(Remote(instance));
    TaskAutoMerge::new(MergePorts {
        git: remote.clone(),
        card: remote.clone(),
        checkouts: remote.clone(),
        commits: remote.clone(),
        spec_ids: remote.clone(),
        scripts: remote.clone(),
        messages: remote.clone(),
        pulls: remote.clone(),
        steps: remote.clone(),
        log: Arc::new(move |line, error| {
            remote.sure::<Value>("log", json!([line, error.map(|Thrown(why)| why)]));
        }),
    })
}

fn delivery(instance: u64, args: &Args) -> Answer<Option<DeliverySnapshot>> {
    let given: Value = args.get(2)?;
    if given.is_null() {
        return Ok(None);
    }
    let asks = given["beforeMerge"].as_bool().unwrap_or(false);
    let before_merge: BeforeMerge =
        Arc::new(move |sha| Remote(instance).ask("delivery.before_merge", json!([sha])));
    Ok(Some(DeliverySnapshot {
        branch: text_field(&given, "branch").flatten(),
        commit: text_field(&given, "commit").flatten(),
        no_realign: given["noRealign"].as_bool().unwrap_or(false),
        before_merge: asks.then_some(before_merge),
    }))
}

fn merge_op(op: &str, instance: u64, args: &Args) -> Answer<Value> {
    if op == "new" {
        lock(state())
            .merges
            .insert(instance, Arc::new(new_merge(instance)));
        return Ok(Value::Null);
    }
    let merge = lock(state())
        .merges
        .get(&instance)
        .cloned()
        .ok_or_else(|| thrown("driver: no such merge"))?;
    let first = args.text(0)?;
    match op {
        "try_merge" => {
            wire(merge.try_merge(&first, &args.text(1)?, delivery(instance, args)?.as_ref())?)
        }
        "realign" => merge.realign(&first).map(realign_outcome),
        "build_client" => {
            let BuildOutcome {
                code,
                stdout,
                stderr,
                artifact,
            } = merge.build_client(&first)?;
            Ok(json!({ "code": code, "stdout": stdout, "stderr": stderr, "artifact": artifact }))
        }
        "resolve_repo_path" => wire(merge.resolve_repo_path(&first)?),
        "land_repo_path" => wire(merge.land_repo_path(&first)?),
        "landed_pull_request_proof" => {
            wire(merge.landed_pull_request_proof(&first, &args.text(1)?)?)
        }
        _ => Err(thrown(format!("driver: unknown call merge.{op}"))),
    }
}

/// `lander.try_land` takes its place on the thread that reads the calls: in the
/// order they were sent, which is the order Bun starts them in.
fn arrived(op: &str, instance: u64, args: &Args) -> Option<(AutoLander, Arrival)> {
    if op != "lander.try_land" {
        return None;
    }
    let lander = lock(state()).landers.get(&instance).cloned()?;
    let arrival = lander.arrive(&args.text(1).ok()?);
    Some((lander, arrival))
}

fn lander_op(op: &str, instance: u64, args: &Args) -> Answer<Value> {
    if op == "new" {
        let given: Value = args.get(0)?;
        let mut options = AutoLandOptions::default();
        if let Some(ms) = given["pollMs"].as_u64() {
            options.poll = Duration::from_millis(ms);
        }
        if let Some(ms) = given["maxWaitMs"].as_u64() {
            options.max_wait = Duration::from_millis(ms);
        }
        let remote = Arc::new(Remote(instance));
        lock(state()).landers.insert(
            instance,
            AutoLander::new(remote.clone(), remote.clone(), remote, options),
        );
        return Ok(Value::Null);
    }
    if op == "recheck" {
        let recheck = lock(state())
            .rechecks
            .get(&args.get::<u64>(0)?)
            .cloned()
            .ok_or_else(|| thrown("driver: no such recheck"))?;
        return wire(recheck(args.get::<Option<String>>(1)?.as_deref())?);
    }
    let lander = lock(state())
        .landers
        .get(&instance)
        .cloned()
        .ok_or_else(|| thrown("driver: no such lander"))?;
    match op {
        "try_land" => wire(lander.try_land(&args.text(0)?, &args.text(1)?, args.get(2)?)?),
        "forget_except" => {
            lander.forget_except(&args.get::<Vec<String>>(0)?);
            Ok(Value::Null)
        }
        "forget" => {
            lander.forget(&args.text(0)?);
            Ok(Value::Null)
        }
        "stale_base_round" => {
            wire(lander.stale_base_round(&args.text(0)?, args.get(1)?, args.get(2)?))
        }
        "is_waiting" => Ok(lander.is_waiting(&args.text(0)?).into()),
        _ => Err(thrown(format!("driver: unknown call lander.{op}"))),
    }
}

/// The defaults of the merge that are Rust too, on real programs.
fn project_op(op: &str, args: &Args) -> Answer<Value> {
    let remote = Remote(0);
    let scripts = ProjectScripts {
        runner: Arc::new(LocalRunner),
        tools: Arc::new(remote),
    };
    let cwd = args.text(0)?;
    match op {
        "build_client" => scripts.build_client(&cwd).map(|o| wire_output(&o)),
        "regenerate_baseline" => scripts
            .regenerate_baseline(&cwd, &args.text(1)?)
            .map(|o| wire_output(&o)),
        "regenerate_manifest" => scripts.regenerate_manifest(&cwd).map(|o| wire_output(&o)),
        "static_gates" => wire(scripts.static_gates(&cwd)?),
        "verify_bundle" => wire(scripts.verify_bundle(&cwd)?),
        "run_script" => {
            let line: Vec<String> = args.get(1)?;
            run_repo_script(&LocalRunner, &remote, &cwd, &refs(&line)).map(|o| wire_output(&o))
        }
        "git" => {
            let line: Vec<String> = args.get(1)?;
            let extra: Value = args.get(2)?;
            let env: Vec<(&str, &str)> = extra["env"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(k, v)| Some((k.as_str(), v.as_str()?)))
                .collect();
            let git = RunnerGit(Arc::new(SigningRunner {
                runner: Arc::new(LocalRunner),
                identity: Arc::new(remote),
            }));
            git.git_with(
                &cwd,
                &refs(&line),
                GitExtra {
                    env: &env,
                    stdin: extra["stdin"].as_str(),
                },
            )
            .map(|o| wire_output(&o))
        }
        _ => Err(thrown(format!("driver: unknown call project.{op}"))),
    }
}

fn refs(list: &[String]) -> Vec<&str> {
    list.iter().map(String::as_str).collect()
}

/// A code Rust does not know is the one Bun does not know either: `default`.
fn skip_code(value: Value) -> Option<LandSkipCode> {
    serde_json::from_value(value).ok()
}

fn free_op(op: &str, args: &Args) -> Answer<Value> {
    let remote = Remote(0);
    match op {
        "land_fallout" => {
            let given: Value = args.get(1)?;
            let context = FalloutContext {
                delivery_commit: text_field(&given, "deliveryCommit"),
                prior_branch: text_field(&given, "priorBranch").flatten(),
                reason: text_field(&given, "reason").flatten(),
            };
            wire(land_fallout(skip_code(args.get(0)?), &context))
        }
        "choose_merge_target" => {
            let declared: Option<DeclaredDelivery> = args.get(1)?;
            wire(choose_merge_target(
                args.get(0)?,
                declared.as_ref(),
                &|repo| remote.default_branch_of(repo),
            )?)
        }
        "declared_delivery_for" => wire(declared_delivery_for(
            &remote,
            &args.get::<DeclaredTask>(0)?,
            args.get(1)?,
        )?),
        "normalize_patch" => wire(normalize_patch(&args.text(0)?)),
        "worktree_dirt_probe" => wire(worktree_dirt_probe(&remote, &remote, &args.text(0)?)?),
        "worktree_real_dirt" => wire(worktree_real_dirt(&remote, &remote, &args.text(0)?)?),
        "amend_with_staged_rewrite" => {
            wire(amend_with_staged_rewrite(&remote, &remote, &args.text(0)?)?)
        }
        "run_static_gates" => {
            let run =
                |cwd: &str, line: &[&str]| remote.output("gates.run_script", json!([cwd, line]));
            let install = |cwd: &str| remote.ask::<InstallOutcome>("gates.install", json!([cwd]));
            wire(run_static_gates(&args.text(0)?, &run, &install)?)
        }
        "auto_land_verdict" => {
            let thread: Vec<ThreadComment> = args.get(2)?;
            Ok(
                match auto_land_verdict(
                    &remote,
                    &args.get(0)?,
                    &args.get(1)?,
                    &thread,
                    args.get(3)?,
                ) {
                    Ok(()) => json!({ "ok": true }),
                    Err(reason) => json!({ "ok": false, "reason": reason }),
                },
            )
        }
        "person_spoke_since_review" => {
            let thread: Vec<ThreadComment> = args.get(1)?;
            Ok(person_spoke_since_review(
                &remote,
                args.get::<Option<String>>(0)?.as_deref(),
                &thread,
            )
            .into())
        }
        "person_place" => wire(person_place(
            &args.text(0)?,
            &args.get::<Vec<PersonPath>>(1)?,
        )),
        "may_land_alone_by_place" => {
            Ok(may_land_alone_by_place(&args.text(0)?, &args.get::<Vec<PersonPath>>(1)?).into())
        }
        "classify_delivery" => {
            let judged: HashSet<String> = args.get(1)?;
            wire(classify_delivery(
                &args.get::<Vec<String>>(0)?,
                &judged,
                &args.get::<Vec<PersonPath>>(2)?,
            ))
        }
        "scheduled_review_cmd" => Ok(scheduled_review_cmd(&args.text(0)?).into()),
        "same_commit" => {
            let (a, b): (Option<String>, Option<String>) = (args.get(0)?, args.get(1)?);
            Ok(same_commit(a.as_deref(), b.as_deref()).into())
        }
        "touches_server" => {
            Ok(touches_server(args.get::<Option<Vec<String>>>(0)?.as_deref()).into())
        }
        _ => Err(thrown(format!("driver: unknown call {op}"))),
    }
}

fn run(op: &str, instance: u64, args: &Args) -> Answer<Value> {
    match op.split_once('.') {
        Some(("merge", op)) => merge_op(op, instance, args),
        Some(("lander", op)) => lander_op(op, instance, args),
        Some(("project", op)) => project_op(op, args),
        _ => free_op(op, args),
    }
}

/// Runs one call in its own thread and answers it on its channel.
fn begin(from: &Arc<Channel>, message: Value) {
    let Some(id) = message["id"].as_u64() else {
        return;
    };
    let (over, done) = channel::<()>();
    let answering = Arc::clone(from);
    let what = message["op"].as_str().unwrap_or("").to_owned();
    let op = what.clone();
    let arrival = arrived(
        &what,
        message["instance"].as_u64().unwrap_or(0),
        &Args::of(&message),
    );
    std::thread::spawn(move || {
        ASKER.with(|asker| {
            *asker.borrow_mut() = Some(Asker {
                channel: Arc::clone(&answering),
                op: id,
            })
        });
        let instance = message["instance"].as_u64().unwrap_or(0);
        let work = || match arrival {
            Some((lander, arrival)) => {
                let args = Args::of(&message);
                wire(lander.answer(arrival, &args.text(0)?, args.get(2)?)?)
            }
            None => run(&op, instance, &Args::of(&message)),
        };
        let answer = catch_unwind(AssertUnwindSafe(work)).unwrap_or_else(|panic| {
            let why = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|s| (*s).to_owned()));
            Err(thrown(why.unwrap_or_else(|| "driver: panic".into())))
        });
        answering.send(&outcome("id", id, "result", answer));
        let _ = over.send(());
    });
    if from.sync {
        std::thread::spawn(move || {
            if done.recv_timeout(SYNC_CALL_LIMIT) == Err(RecvTimeoutError::Timeout) {
                eprintln!("driver: {what} is synchronous and did not answer in {SYNC_CALL_LIMIT:?}: a lock held while a port is asked?");
                std::process::exit(3);
            }
        });
    }
}

/// Reads a channel to its end: new calls start, answers go to who asked.
fn serve(channel: &Arc<Channel>, from: impl BufRead) {
    for line in from.lines() {
        let Ok(line) = line else { return };
        let message: Value = match serde_json::from_str(&line) {
            Ok(message) => message,
            Err(error) => {
                eprintln!(
                    "driver: unreadable line ({error}): {}",
                    line.chars().take(300).collect::<String>()
                );
                std::process::exit(4);
            }
        };
        match message["reply"]
            .as_u64()
            .or_else(|| message["callback"]["call"].as_u64())
        {
            Some(call) => {
                if let Some(asker) = lock(&channel.asking).get(&call) {
                    let _ = asker.send(message);
                }
            }
            None => begin(channel, message),
        }
    }
}

fn open_pipes() -> std::io::Result<Option<(File, File)>> {
    let (Some(asks), Some(answers)) = (
        std::env::var_os("TOPICS_PARITY_SYNC_IN"),
        std::env::var_os("TOPICS_PARITY_SYNC_OUT"),
    ) else {
        return Ok(None);
    };
    // In this order: the other side opens the first one without waiting, then waits on the second.
    Ok(Some((
        File::open(asks)?,
        OpenOptions::new().write(true).open(answers)?,
    )))
}

fn main() -> std::io::Result<()> {
    let main = Channel::new(std::io::stdout(), false);
    let _ = MAIN.set(Arc::clone(&main));
    std::thread::spawn(|| match open_pipes() {
        Ok(Some((asks, answers))) => serve(&Channel::new(answers, true), BufReader::new(asks)),
        Ok(None) => {}
        Err(error) => {
            eprintln!("driver: synchronous channel: {error}");
            std::process::exit(5);
        }
    });
    serve(&main, std::io::stdin().lock());
    // The other side closed: calls still waiting for it will never end.
    std::process::exit(0);
}
