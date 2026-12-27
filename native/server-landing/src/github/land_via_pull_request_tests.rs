//! Every stop of the land, each with the calls that must NOT have happened.

use super::*;
use crate::ports::{GithubJob, MergeGroupRun, OpenPull, PullStatus, RequeueFacts};
use serde_json::json;
use std::sync::Mutex;

const HEAD: &str = "hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh";
const BASE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

struct World {
    mode: QueueMode,
    open: Got<Option<OpenPull>>,
    states: Vec<Got<PullStatus>>,
    behind: Got<bool>,
    enable: Got<()>,
    forward: Got<()>,
    parent: String,
    last: Got<Option<QueuedPullRequest>>,
    facts: Got<RequeueFacts>,
    group: Got<Option<MergeGroupRun>>,
    contains: Got<bool>,
    fetch: Got<()>,
    push: Got<Pushed>,
    calls: Mutex<Vec<&'static str>>,
    read: Mutex<usize>,
    clock: Mutex<i64>,
}

fn green() -> PullStatus {
    PullStatus {
        checks_green: true,
        ..PullStatus::default()
    }
}

fn pull() -> QueuedPullRequest {
    QueuedPullRequest {
        number: 9,
        state: PullState::Open,
        merge_commit: None,
        head_ref_oid: Some(HEAD.into()),
        armed: false,
        dequeued: false,
        dequeues: 0,
        into_default: Some(true),
        base: Some("main".into()),
    }
}

fn world(mode: QueueMode) -> World {
    World {
        mode,
        open: Ok(Some(OpenPull {
            number: 7,
            head_ref_oid: Some(HEAD.into()),
            base_ref_oid: Some(BASE.into()),
        })),
        states: vec![Ok(green())],
        behind: Ok(true),
        enable: Ok(()),
        forward: Ok(()),
        parent: BASE.into(),
        last: Ok(Some(pull())),
        facts: Ok(RequeueFacts {
            id: "PR_9".into(),
            head_ref_oid: Some(HEAD.into()),
            mergeable: "MERGEABLE".into(),
            required_red: vec![],
        }),
        group: Ok(None),
        contains: Ok(false),
        fetch: Ok(()),
        push: Ok(Pushed::Pushed),
        calls: Mutex::default(),
        read: Mutex::default(),
        clock: Mutex::default(),
    }
}

impl World {
    fn log(&self, call: &'static str) {
        self.calls.lock().unwrap().push(call);
    }
    fn land(&self) -> (Land, Vec<&'static str>) {
        let input = LandInput {
            cwd: "/w",
            branch: "topics/card",
            merge_message: "merge task abc: title",
            expected_head: HEAD,
        };
        let land = land_via_pull_request(
            input,
            LandPorts {
                github: self,
                queue: self,
                main: self,
                pace: self,
            },
        );
        (land, self.calls.lock().unwrap().clone())
    }
}

impl GithubPulls for World {
    fn repo(&self, _: &str) -> Got<String> {
        Ok("o/r".into())
    }
    fn push(&self, _: &str, _: &str, _: &str, _: Option<&str>) -> Got<Pushed> {
        self.log("push");
        self.push.clone()
    }
    fn remote_head(&self, _: &str, _: &str) -> Got<Option<String>> {
        Ok(None)
    }
    fn contains(&self, _: &str, _: &str, _: &str) -> Got<bool> {
        self.contains.clone()
    }
    fn open_pull_request(&self, _: &str, _: &str, _: &str) -> Got<Option<OpenPull>> {
        self.open.clone()
    }
    fn draft_pull_request(&self, _: &str, _: &str, _: &str, _: &str, _: &str) -> Got<u64> {
        self.log("draft");
        Ok(11)
    }
    fn mark_ready(&self, _: &str, _: &str, _: u64) -> Got<()> {
        self.log("ready");
        Ok(())
    }
    fn enable_auto_merge(&self, _: &str, _: &str, _: u64, _: &str, _: bool) -> Got<()> {
        self.log("arm");
        self.enable.clone()
    }
    fn disable_auto_merge(&self, _: &str, _: &str, _: u64) -> Got<()> {
        self.log("off");
        Ok(())
    }
    fn pull_request_state(&self, _: &str, _: &str, _: u64) -> Got<PullStatus> {
        let mut read = self.read.lock().unwrap();
        let at = (*read).min(self.states.len() - 1);
        *read += 1;
        self.states[at].clone()
    }
}

impl QueuePort for World {
    fn mode(&self, _: &str, _: &str) -> QueueMode {
        self.mode
    }
    fn queue_state(&self, _: &str, _: &str, _: &str) -> Got<Option<QueuedPullRequest>> {
        self.last.clone()
    }
    fn requeue_state(&self, _: &str, _: &str, _: u64) -> Got<RequeueFacts> {
        self.facts.clone()
    }
    fn enqueue(&self, _: &str, _: &str, _: &str) -> Got<()> {
        self.log("enqueue");
        Ok(())
    }
    fn merge_group_run(&self, _: &str, _: &str, _: u64) -> Got<Option<MergeGroupRun>> {
        self.group.clone()
    }
    fn job_log_tail(&self, _: &str, _: &str, _: u64) -> Got<String> {
        Ok("tail".into())
    }
}

impl MainCheckout for World {
    fn origin_main(&self, _: &str) -> Got<OriginMain> {
        self.behind.clone().map(|behind| OriginMain {
            behind,
            tip: BASE.into(),
        })
    }
    fn fetch_merged(&self, _: &str, _: u64) -> Got<()> {
        self.fetch.clone()
    }
    fn fast_forward(&self, _: &str, _: &str) -> Got<()> {
        self.log("ff");
        self.forward.clone()
    }
    fn first_parent(&self, _: &str, _: &str) -> Option<String> {
        Some(self.parent.clone())
    }
}

impl Pace for World {
    fn now_ms(&self) -> i64 {
        *self.clock.lock().unwrap()
    }
    fn sleep(&self, time: Duration) {
        *self.clock.lock().unwrap() += time.as_millis() as i64;
    }
}

fn is_failed(land: &Land) -> bool {
    matches!(land, Land::Failed { .. })
}

#[test]
fn an_unknown_queue_neither_merges_nor_pushes() {
    let (land, calls) = world(QueueMode::Unknown).land();
    assert_eq!(
        land,
        Land::QueueUnknown {
            reason: QUEUE_UNKNOWN_REASON.into()
        }
    );
    assert!(calls.is_empty());
}

#[test]
fn a_head_that_is_not_the_commit_to_land_is_not_touched() {
    let mut w = world(QueueMode::Off);
    w.open = Ok(Some(OpenPull {
        number: 7,
        head_ref_oid: Some("other".into()),
        base_ref_oid: Some(BASE.into()),
    }));
    let (land, calls) = w.land();
    assert!(matches!(land, Land::HeadDiffers { .. }));
    assert!(calls.is_empty());
}

#[test]
fn a_failed_lookup_is_a_failure_and_a_missing_gh_is_the_local_path() {
    let mut w = world(QueueMode::Off);
    w.open = Err("gh: timeout".into());
    assert!(is_failed(&w.land().0));
    w.open = Err("gh pr list exited 127: spawn gh ENOENT".into());
    assert_eq!(w.land().0, Land::NoPr);
}

#[test]
fn a_local_main_ahead_of_origin_stops_before_github_is_asked() {
    let mut w = world(QueueMode::Off);
    w.behind = Ok(false);
    assert_eq!(w.land(), (Land::MainAhead, vec![]));
}

#[test]
fn a_base_nobody_tested_stops_before_github_is_asked() {
    let mut w = world(QueueMode::Off);
    w.open = Ok(Some(OpenPull {
        number: 7,
        head_ref_oid: Some(HEAD.into()),
        base_ref_oid: Some("old".into()),
    }));
    let (land, calls) = w.land();
    assert!(matches!(land, Land::BaseDiffers { .. }));
    assert!(calls.is_empty());
}

#[test]
fn pending_or_red_checks_never_arm_auto_merge() {
    let mut w = world(QueueMode::Off);
    w.states = vec![Ok(PullStatus {
        checks_pending: true,
        ..PullStatus::default()
    })];
    assert_eq!(w.land(), (Land::WaitingCi { pr: 7 }, vec![]));
    w.states = vec![Ok(PullStatus::default())];
    assert_eq!(w.land(), (Land::CiNotGreen { pr: 7 }, vec![]));
}

#[test]
fn every_failure_after_the_lookup_turns_auto_merge_off() {
    let mut unreadable = world(QueueMode::Off);
    unreadable.states = vec![Err("boom".into())];
    let mut no_fetch = world(QueueMode::Off);
    no_fetch.behind = Err("fetch".into());
    let mut no_arm = world(QueueMode::Off);
    no_arm.enable = Err("killed after 60 s".into());
    let mut no_poll = world(QueueMode::Off);
    no_poll.states = vec![Ok(green()), Err("poll".into())];
    let too_late = world(QueueMode::Off);
    for w in [unreadable, no_fetch, no_arm, no_poll, too_late] {
        let (land, calls) = w.land();
        assert!(is_failed(&land), "{land:?}");
        assert_eq!(calls.last(), Some(&"off"), "{land:?}");
    }
}

#[test]
fn a_merge_on_a_moved_base_says_so_and_a_failed_fast_forward_is_a_failure() {
    let mut w = world(QueueMode::Off);
    w.states = vec![
        Ok(green()),
        Ok(PullStatus {
            merged: true,
            merge_commit: Some("c".into()),
            ..green()
        }),
    ];
    w.parent = "new".into();
    assert!(matches!(
        w.land().0,
        Land::Merged {
            base_moved: Some(_),
            ..
        }
    ));
    w.forward = Err("not possible to fast-forward".into());
    *w.read.lock().unwrap() = 0;
    assert!(is_failed(&w.land().0));
}

#[test]
fn behind_a_queue_no_failure_allows_a_local_merge() {
    let mut closed = world(QueueMode::On);
    closed.last = Ok(Some(QueuedPullRequest {
        state: PullState::Closed,
        ..pull()
    }));
    let mut moved = world(QueueMode::On);
    moved.last = Ok(None);
    moved.push = Ok(Pushed::NonFastForward);
    let mut conflict = world(QueueMode::On);
    conflict.facts = conflict.facts.map(|f| RequeueFacts {
        mergeable: "CONFLICTING".into(),
        ..f
    });
    for w in [closed, moved, conflict] {
        let (land, calls) = w.land();
        assert!(
            matches!(
                land,
                Land::Failed {
                    no_local_merge: true,
                    ..
                }
            ),
            "{land:?}"
        );
        assert!(
            !calls.contains(&"arm") && !calls.contains(&"ff"),
            "{land:?} {calls:?}"
        );
    }
}

#[test]
fn behind_a_queue_a_red_head_is_not_armed() {
    let mut w = world(QueueMode::On);
    w.states = vec![Ok(PullStatus::default())];
    assert_eq!(w.land(), (Land::CiNotGreen { pr: 9 }, vec![]));
}

#[test]
fn an_unreadable_pull_request_waits_without_a_push() {
    let mut w = world(QueueMode::On);
    w.last = Err("502".into());
    let (land, calls) = w.land();
    assert!(matches!(land, Land::QueueUnknown { .. }));
    assert!(calls.is_empty());
}

#[test]
fn a_merged_pull_request_is_landed_only_when_it_holds_the_commit() {
    let merged = || QueuedPullRequest {
        state: PullState::Merged,
        merge_commit: Some("squash".into()),
        head_ref_oid: Some("old".into()),
        ..pull()
    };
    let mut w = world(QueueMode::On);
    w.last = Ok(Some(merged()));
    // Commits made after the merge are new work, on a new pull request.
    assert_eq!(w.land(), (queued(11), vec!["push", "draft", "arm"]));
    w.fetch = Err("offline".into());
    assert!(matches!(w.land().0, Land::QueueUnknown { .. }));
    w.fetch = Ok(());
    w.contains = Err("bad object".into());
    assert!(matches!(w.land().0, Land::QueueUnknown { .. }));
    w.contains = Ok(true);
    assert_eq!(
        w.land().0,
        Land::Merged {
            commit: "squash".into(),
            base_moved: None
        }
    );
}

#[test]
fn a_pull_request_thrown_out_goes_back_once_and_never_on_a_red_of_its_own() {
    let out = |dequeues| {
        Ok(Some(QueuedPullRequest {
            dequeued: true,
            dequeues,
            ..pull()
        }))
    };
    let mut w = world(QueueMode::On);
    w.last = out(1);
    let (land, calls) = w.land();
    assert!(matches!(
        land,
        Land::Queued {
            requeued: Some(_),
            ..
        }
    ));
    assert_eq!(calls, ["enqueue"]);

    let stop = |change: &dyn Fn(&mut World)| {
        let mut w = world(QueueMode::On);
        w.last = out(1);
        change(&mut w);
        let (land, calls) = w.land();
        assert!(calls.is_empty(), "{land:?} {calls:?}");
        land
    };
    let facts = |change: fn(&mut RequeueFacts)| {
        move |w: &mut World| {
            if let Ok(f) = &mut w.facts {
                change(f)
            }
        }
    };
    assert!(is_failed(&stop(&|w| w.last = out(2))));
    assert!(is_failed(&stop(&facts(
        |f| f.required_red = vec!["gates".into()]
    ))));
    assert!(is_failed(&stop(&facts(
        |f| f.mergeable = "CONFLICTING".into()
    ))));
    assert!(is_failed(&stop(&facts(|f| f.head_ref_oid = None))));
    assert!(matches!(
        stop(&facts(|f| f.mergeable = "UNKNOWN".into())),
        Land::QueueUnknown { .. }
    ));
    assert!(matches!(
        stop(&|w| w.facts = Err("502".into())),
        Land::QueueUnknown { .. }
    ));
    assert!(matches!(
        stop(&|w| w.group = Err("502".into())),
        Land::QueueUnknown { .. }
    ));
    let red: Vec<GithubJob> = serde_json::from_value(json!([{ "id": 1, "name": "gates", "status": "completed", "conclusion": "failure", "steps": [{ "name": "check:demo", "status": "completed", "conclusion": "failure" }] }])).unwrap();
    let own = stop(&move |w| {
        w.group = Ok(Some(MergeGroupRun {
            url: "u".into(),
            sha: "s".into(),
            jobs: red.clone(),
        }))
    });
    assert!(matches!(
        own,
        Land::Failed {
            own_red: true,
            no_local_merge: true,
            ..
        }
    ));
}

/// LAND-23: a pull request based on another branch is not the board's to merge.
#[test]
fn a_pull_request_on_another_base_fails_naming_it_and_writes_nothing() {
    let other = || QueuedPullRequest {
        into_default: Some(false),
        base: Some("topics/rust-port".into()),
        ..pull()
    };
    let merged = || QueuedPullRequest {
        state: PullState::Merged,
        merge_commit: Some("squash".into()),
        ..other()
    };
    let behind = |pr: QueuedPullRequest| QueuedPullRequest {
        head_ref_oid: Some("old".into()),
        ..pr
    };
    for last in [
        other(),
        QueuedPullRequest {
            armed: true,
            ..other()
        },
        behind(other()),
        merged(),
        behind(merged()),
    ] {
        let mut w = world(QueueMode::On);
        w.contains = Ok(true);
        w.last = Ok(Some(last.clone()));
        let (land, calls) = w.land();
        assert!(
            matches!(&land, Land::Failed { reason, .. } if reason.contains("'topics/rust-port'")),
            "{last:?}: {land:?}"
        );
        assert!(calls.is_empty(), "{last:?}: {calls:?}");
    }
}

/// A partial answer is unknown: never stopped as based elsewhere, never reported landed.
#[test]
fn an_unnamed_base_neither_stops_an_open_pull_request_nor_proves_a_merged_one() {
    let unnamed = || QueuedPullRequest {
        into_default: None,
        base: None,
        ..pull()
    };
    let mut w = world(QueueMode::On);
    w.last = Ok(Some(unnamed()));
    assert_eq!(w.land(), (queued(9), vec!["arm"]));

    w.last = Ok(Some(QueuedPullRequest {
        state: PullState::Merged,
        merge_commit: Some("squash".into()),
        ..unnamed()
    }));
    w.calls.lock().unwrap().clear();
    let (land, calls) = w.land();
    assert!(matches!(land, Land::QueueUnknown { .. }), "{land:?}");
    assert!(calls.is_empty(), "{calls:?}");

    // Merged between the lookup and the state.
    w.last = Ok(Some(unnamed()));
    w.states = vec![Ok(PullStatus {
        merged: true,
        merge_commit: Some("squash".into()),
        ..green()
    })];
    *w.read.lock().unwrap() = 0;
    assert!(matches!(w.land().0, Land::QueueUnknown { .. }));
}
