//! Every protection that refuses or stops a land, and the guards of the rounds
//! and of the scheduled pass, over the scripted world of `testing::flow`.

use std::sync::Arc;

use serde_json::{json, Value};

use super::*;
use crate::api::LandOutcome;
use crate::ports::flow::ChecksLeg;
use crate::ports::{BeforeMerge, Thrown};
use crate::records::queue::LandResult;
use crate::testing::flow::World;

const COMMIT: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";

fn card(over: Value) -> Value {
    let mut card = json!({ "id": "t1", "projectId": "p1", "text": "A title", "status": "review", "deliveryBranch": "topics/x", "deliveryCommit": COMMIT, "checksState": "pass", "checksCommit": COMMIT, "checks": [{ "name": "unit", "cmd": "bun test", "ok": true }], "labels": [] });
    merge(&mut card, over);
    card
}

fn merge(into: &mut Value, from: Value) {
    let Value::Object(from) = from else { return };
    for (key, value) in from {
        into[key.as_str()] = value;
    }
}

fn merged() -> Value {
    json!({ "status": "merged", "commit": "d4d4", "branch": "topics/x", "repoPath": "/repo", "touchedClient": false, "touchedServer": false, "touchedNative": false, "landedNotLive": false, "checkoutBranch": "main", "deliveryDrift": null, "realigned": null })
}

struct Case {
    world: Arc<World>,
    flow: Arc<Flow>,
}

fn case(task: Value, answers: Value, rows: Value) -> Case {
    let mut all = json!({ "settings": { "reviewChecks": [{ "name": "unit", "cmd": "bun test" }], "dispatchAutoMerge": true }, "confirm": [true], "merge": [merged()] });
    merge(&mut all, answers);
    let world = World::new(&json!({ "task": card(task), "answers": all, "rows": rows })).unwrap();
    let flow = world.flow(World::quick(), LandingQueue::default());
    Case { world, flow }
}

impl Case {
    fn land(&self) -> Result<LandResult, String> {
        self.flow.land_task("p1", "t1", LandRunOpts::default())
    }
    fn called(&self, name: &str) -> usize {
        self.world.calls().iter().filter(|c| c[0] == name).count()
    }
    fn said(&self, part: &str) -> bool {
        self.world.calls().iter().any(|c| c[0] == "comment" && c[3].as_str().is_some_and(|t| t.contains(part)))
    }
    fn status(&self) -> String {
        self.world.task()["status"].as_str().unwrap_or("").to_owned()
    }
}

fn silent_ci() -> Value {
    json!({ "checksState": "unknown", "checks": [{ "cmd": "bun test", "ok": true }, { "cmd": "github-ci:unit", "ok": false, "notMeasured": true }] })
}

#[test]
fn a_ui_card_with_no_sight_ok_never_reaches_the_merge() {
    let c = case(json!({}), json!({ "sight": ["nobody looked"] }), json!({}));
    assert_eq!(c.land().unwrap_err(), "visual_ok_missing: nobody looked");
    assert_eq!(c.called("tryMerge"), 0);
}

#[test]
fn a_delivery_the_bar_did_not_clear_is_not_merged() {
    let cases = [
        (json!({ "checksState": "running" }), LandOutcome::Waiting),
        (silent_ci(), LandOutcome::Waiting),
        (json!({ "checksState": null, "checks": [] }), LandOutcome::Skipped),
        (json!({ "checks": [{ "cmd": "something else", "ok": true }] }), LandOutcome::Skipped),
    ];
    for (task, outcome) in cases {
        let c = case(task.clone(), json!({}), json!({}));
        assert_eq!(c.land().unwrap().outcome, Some(outcome), "{task}");
        assert_eq!(c.called("tryMerge"), 0, "{task}");
        assert_eq!(c.status(), "review", "{task}");
    }
}

#[test]
fn land_anyway_lifts_the_silent_ci_and_nothing_else() {
    let anyway = LandRunOpts { force: true, ..LandRunOpts::default() };
    let c = case(silent_ci(), json!({}), json!({}));
    assert_eq!(c.flow.land_task("p1", "t1", anyway.clone()).unwrap().outcome, Some(LandOutcome::Landed));
    let c = case(json!({ "checksState": "running" }), json!({}), json!({}));
    assert_eq!(c.flow.land_task("p1", "t1", anyway).unwrap().outcome, Some(LandOutcome::Waiting));
    assert_eq!(c.called("tryMerge"), 0);
}

#[test]
fn a_wait_with_no_verdict_past_the_cap_goes_to_a_person() {
    let c = case(json!({ "checksState": "running" }), json!({}), json!({}));
    let mut options = World::quick();
    options.land_wait_cap_ms = 0;
    let flow = c.world.flow(options, LandingQueue::default());
    assert_eq!(flow.land_task("p1", "t1", LandRunOpts::default()).unwrap().outcome, Some(LandOutcome::Skipped));
    assert_eq!((c.called("ask"), c.world.task()["landIntent"].clone()), (1, Value::Null));
}

fn before_merge_stop(c: &Case) -> Value {
    c.world.calls().iter().find(|call| call[0] == "beforeMerge").map(|call| call[1].clone()).unwrap_or_default()
}

#[test]
fn a_red_main_stops_the_merge_of_every_card_but_the_repair() {
    let stopped = json!({ "redStop": ["main is red"] });
    let c = case(json!({}), stopped.clone(), json!({}));
    c.land().unwrap();
    assert_eq!(before_merge_stop(&c), "main is red");
    let repair = case(json!({}), stopped, json!({ "claude_task_id": "main-ci-red:abc" }));
    repair.land().unwrap();
    assert_eq!(before_merge_stop(&repair), Value::Null);
}

#[test]
fn a_recheck_that_stops_or_breaks_stops_the_merge() {
    let stop: BeforeMerge = Arc::new(|_: Option<&str>| Ok(Some("a person spoke".into())));
    let broken: BeforeMerge = Arc::new(|_: Option<&str>| Err(Thrown("broke".into())));
    for (recheck, said) in [(stop, "a person spoke"), (broken, "the recheck failed: Error: broke")] {
        let c = case(json!({}), json!({}), json!({}));
        c.flow.land_task("p1", "t1", LandRunOpts { recheck: Some(recheck), ..LandRunOpts::default() }).unwrap();
        assert_eq!(before_merge_stop(&c), said);
    }
}

/// The verdict says yes and the host says no: nothing is queued. With no
/// refusal the same card reaches the merge.
#[test]
fn what_the_host_refuses_the_automatic_land_never_merges() {
    let reviewed = json!([{ "name": "unit", "cmd": "bun test", "ok": true }, { "name": "review", "cmd": "scheduled-review:a1a1a1a1", "ok": true }]);
    let merged_times = |refusal: Value, checks: Value| {
        let invisible = json!({ "labels": [{ "label": "invisibile" }], "checks": checks });
        let c = case(invisible, json!({ "files": [["docs/note.md"]], "landRefusal": [refusal] }), json!({}));
        c.flow.auto_lander().unwrap().try_land("p1", "t1", false).unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while c.called("tryMerge") == 0 && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        c.called("tryMerge")
    };
    assert_eq!(merged_times(Value::Null, reviewed.clone()), 1);
    assert_eq!(merged_times(Value::Null, json!([{ "name": "unit", "cmd": "bun test", "ok": true }])), 0, "nobody but its author saw it");
    assert_eq!(merged_times(json!("not wired: the host cannot merge this one"), reviewed), 0);
}

#[test]
fn a_merge_main_does_not_hold_closes_nothing() {
    let c = case(json!({}), json!({ "confirm": [false] }), json!({}));
    assert_eq!(c.land().unwrap().outcome, Some(LandOutcome::Unlanded));
    assert_eq!((c.called("settle"), c.called("reap"), c.called("pushMain")), (0, 0, 0));
    assert_eq!(c.status(), "review");
    let unread = case(json!({}), json!({ "confirm": [{ "throw": "no main" }] }), json!({}));
    assert_eq!(unread.land().unwrap().outcome, Some(LandOutcome::Unverifiable));
    assert_eq!((unread.called("pushMain"), unread.called("sweepRemote")), (0, 0));
}

#[test]
fn a_failed_land_takes_a_card_out_of_done_but_never_one_a_person_closed() {
    let failures = [json!({ "status": "conflict", "branch": "b" }), json!({ "status": "skipped", "reason": "r", "code": "dirty-checkout" }), json!({ "throw": "git exploded" })];
    for merge in failures {
        for (actor, after) in [("system", "not done"), ("agent", "done"), ("human", "done")] {
            let c = case(json!({ "status": "done", "doneActor": actor }), json!({ "merge": [merge.clone()] }), json!({}));
            let _ = c.land();
            assert_eq!(c.status() == "done", after == "done", "{actor} {merge}");
        }
    }
}

#[test]
fn a_land_that_blows_up_says_so_and_hands_the_error_to_the_ticket() {
    let c = case(json!({}), json!({ "merge": [{ "throw": "git exploded" }] }), json!({}));
    assert_eq!(c.land().unwrap_err(), "git exploded");
    assert!(c.said("errore interno"));
    assert!(c.world.calls().iter().any(|call| call == &json!(["stampLanding", "t1", "unlanded"])));
}

#[test]
fn a_stale_base_is_retried_three_times_then_goes_to_a_person() {
    let c = case(json!({}), json!({ "merge": [{ "status": "skipped", "reason": "fetch failed", "code": "base-unrefreshed" }] }), json!({}));
    for round in 1..=3 {
        c.world.set_task(|t| t["status"] = "review".into());
        c.land().unwrap();
        assert_eq!(c.called("ask"), usize::from(round == 3), "round {round}");
    }
}

#[test]
fn reaching_done_does_not_merge_where_the_switch_is_off_or_unreadable() {
    for answers in [json!({ "settings": { "dispatchAutoMerge": false } }), json!({ "noSettings": true })] {
        let c = case(json!({ "status": "done" }), answers, json!({}));
        assert!(c.flow.enqueue_land_on_done("p1", "t1", "topics/x").is_none());
        assert_eq!(c.called("tryMerge"), 0);
        assert!(c.said("SENZA fondere"));
    }
}

/// @covers LAND-22
#[test]
fn a_drag_into_done_with_a_silent_ci_is_held() {
    let c = case(silent_ci(), json!({}), json!({}));
    assert!(c.flow.hold_done_for_silent_ci("p1", "t1"));
    assert_eq!(c.world.task()["landIntent"], "human");
    let repair = case(silent_ci(), json!({}), json!({ "claude_task_id": "main-ci-red:abc" }));
    assert!(!repair.flow.hold_done_for_silent_ci("p1", "t1"));
}

fn pass_answers(doors: &str) -> Value {
    json!({ "due": [true], "doors": [[doors]], "integrationRepo": ["/repo"], "rules": { "scheduledReviewMinutes": 10 } })
}

fn door(c: &Case) -> Value {
    c.world.calls().iter().find(|call| call[0] == "door").map(|call| call[2].clone()).unwrap_or_default()
}

#[test]
fn the_scheduled_pass_yields_to_the_memory_brake_and_to_the_day_cap() {
    let brake = case(json!({}), json!({ "due": [true], "memoryBrake": [true], "rules": { "scheduledReviewMinutes": 10 } }), json!({}));
    brake.flow.sweep_auto_land().unwrap();
    assert_eq!(brake.called("review"), 0);
    let capped = case(json!({}), pass_answers("none"), json!({}));
    for _ in 0..scheduled::MAX_SENSE_CALLS_PER_DAY {
        let now = topics_server_core::js::now_ms();
        capped.flow.ports.store.with(&mut |db| {
            db.execute("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [now]).unwrap();
        });
    }
    capped.flow.sweep_auto_land().unwrap();
    assert_eq!(capped.called("review"), 0);
}

#[test]
fn a_diff_the_reviewer_could_not_read_whole_is_never_cleared() {
    let mut answers = pass_answers("sense");
    merge(&mut answers, json!({ "diff": ["long"], "clipped": [true], "sense": [{ "kind": "ok" }] }));
    let c = case(json!({}), answers, json!({}));
    c.flow.sweep_auto_land().unwrap();
    assert_eq!(door(&c)["kind"], "person");
}

#[test]
fn the_pass_does_not_close_a_card_that_waits_for_a_person() {
    for (task, rows) in [(json!({ "humanAsk": "which?" }), json!({})), (json!({}), json!({ "archived": 1 }))] {
        let c = case(task, pass_answers("closeWithProof"), rows);
        let card = c.world.task();
        c.flow.start_scheduled_pass(&card, true);
        // An archived card gets no pass at all.
        assert_ne!(door(&c), Value::Bool(true));
        assert_eq!(c.called("approve"), 0);
    }
}

fn round_answers(more: Value) -> Value {
    let mut answers = json!({ "settings": { "reviewChecks": [{ "name": "unit", "cmd": "bun test" }, { "name": "ci", "cmd": "github-ci:unit" }] }, "checkout": [{ "cwd": "/wt", "commit": COMMIT }] });
    merge(&mut answers, more);
    answers
}

fn leg(c: &Case) -> Option<ChecksLeg> {
    c.flow.run_checks_gate(&LegRequest::new("t1", "p1", 1))
}

fn red(leg: Option<ChecksLeg>) -> bool {
    matches!(leg, Some(ChecksLeg::Verdict(v)) if !v.ok)
}

#[test]
fn a_realign_that_fails_is_the_verdict_and_no_command_runs() {
    let c = case(json!({ "status": "in_progress" }), round_answers(json!({ "realign": [{ "ok": false, "reason": "conflict" }] })), json!({}));
    assert!(red(leg(&c)));
    assert_eq!((c.called("run"), c.called("leg")), (0, 0));
}

#[test]
fn a_server_on_its_way_out_starts_no_round() {
    let c = case(json!({ "status": "in_progress" }), round_answers(json!({ "stopping": [true], "realign": [{ "ok": true }] })), json!({}));
    assert_eq!(leg(&c), Some(ChecksLeg::Interrupted(None)));
    assert_eq!((c.called("realign"), c.called("run")), (0, 0));
}

/// @covers KANBAN-SAME-RED-01
#[test]
fn the_same_red_with_no_new_commit_is_refused_before_any_command() {
    let task = json!({ "status": "in_progress", "checksState": "fail", "checksCommit": "0000000", "checks": [{ "cmd": "github-ci:unit", "ok": false, "tail": "(fail) x\n  at server/a.ts:1:1" }] });
    let c = case(task, round_answers(json!({ "commitsSince": [[]] })), json!({}));
    assert!(red(leg(&c)));
    assert_eq!(c.called("run"), 0);
}

#[test]
fn with_an_own_commit_on_other_files_the_ci_of_the_new_head_decides() {
    let red_row = json!({ "name": "ci", "cmd": "github-ci:unit", "ok": false, "tail": "(fail) x\n  at server/a.ts:1:1" });
    let task = json!({ "status": "in_progress", "checksState": "fail", "checksCommit": "0000000", "checks": [red_row] });
    let own = json!({ "commitsSince": [[{ "files": ["server/b.ts"] }]] });
    // Green on the new commit: the refusal is lifted.
    let mut answers = round_answers(own.clone());
    answers["ci"] = json!(["green"]);
    let c = case(task.clone(), answers, json!({}));
    assert!(!red(leg(&c)));
    assert_eq!(c.world.task()["checksCommit"], json!(COMMIT));
    // No verdict there: refused, and the old red stays on the card.
    let mut answers = round_answers(own);
    answers["ci"] = json!(["silent"]);
    let c = case(task, answers, json!({}));
    assert!(red(leg(&c)));
    assert_eq!((c.world.task()["checksState"].clone(), c.world.task()["checksCommit"].clone()), (json!("fail"), json!("0000000")));
    assert!(c.said("e la CI del commit nuovo non dà verde"));
}

#[test]
fn a_missing_or_red_ci_is_not_a_green_round_and_the_heavy_test_does_not_run() {
    // `None`: no reader on this server.
    for ci in [None, Some("red"), Some("silent"), Some("conflict")] {
        let mut answers = round_answers(json!({ "touched": [true] }));
        if let Some(ci) = ci {
            answers["ci"] = json!([ci]);
        }
        let c = case(json!({ "status": "in_progress" }), answers, json!({}));
        assert!(red(leg(&c)), "{ci:?}");
        assert_eq!(c.called("run"), 1, "{ci:?}");
    }
}

/// Cards 7c73f4b8 and 0516776a: a CI run cancelled by hand came back as «i check sono rossi (3 di 3)».
/// @covers KANBAN-15
#[test]
fn a_cancelled_ci_run_lets_every_delivery_into_review_unmeasured() {
    let c = case(json!({ "status": "in_progress" }), round_answers(json!({ "touched": [true], "ci": ["cancelled"] })), json!({}));
    for delivery in 1..=3 {
        let leg = c.flow.run_checks_gate(&LegRequest { fresh: true, ..LegRequest::new("t1", "p1", 1) });
        assert!(matches!(leg, Some(ChecksLeg::Verdict(v)) if v.ok), "delivery {delivery}");
        assert_eq!(c.world.task()["checksState"], json!("unknown"), "delivery {delivery}");
    }
    // The local check each time, never the heavy test.
    assert_eq!(c.called("run"), 3);
    assert!(c.said("Entrata in review con la CI senza esito"));
}

#[test]
fn a_boot_resumes_only_a_delivering_card_and_at_most_three_times() {
    for (status, rounds, patched) in [("in_progress", 0, 1), ("in_progress", 3, 0), ("backlog", 0, 0), ("review", 0, 0)] {
        let c = case(json!({ "status": status }), json!({}), json!({}));
        c.flow.ports.store.with(&mut |db| {
            db.execute("INSERT INTO pending_deliveries (task_id, pathname, body_json, rounds) VALUES ('t1', '/api/x', '{}', ?)", [rounds]).unwrap();
        });
        c.flow.resume_pending_deliveries();
        c.world.run_later();
        assert_eq!(c.called("patch"), patched, "{status} {rounds}");
    }
}

#[test]
fn a_delivery_waits_for_every_gate_before_it_is_sent_again() {
    let c = case(json!({ "status": "in_progress" }), json!({}), json!({}));
    let busy = Arc::new(std::sync::atomic::AtomicUsize::new(3));
    let left = busy.clone();
    c.flow.register_delivery_gate(Arc::new(move |_| left.fetch_update(std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst, |n| n.checked_sub(1)).is_ok()));
    c.flow.remember_delivery("t1", "/api/x", serde_json::Map::new());
    c.flow.settle_delivery("t1");
    c.world.run_later();
    assert_eq!((c.called("patch"), busy.load(std::sync::atomic::Ordering::SeqCst)), (1, 0));
}

#[test]
fn lanes_follow_the_setting_then_the_machine() {
    assert_eq!((checks_lanes(None, 8), checks_lanes(None, 12), checks_lanes(Some("3.7"), 4), checks_lanes(Some("0"), 16)), (1, 2, 3, 2));
}

#[test]
fn a_decided_land_is_asked_about_its_conflict_before_the_measure() {
    let intent = json!({ "landIntent": "human", "checksState": "unknown" });
    let c = case(intent.clone(), json!({ "unmeasured": [true], "freeSlot": [true], "conflictProbe": [true] }), json!({}));
    c.flow.sweep_auto_land().unwrap();
    assert_eq!((c.called("remeasure"), c.called("returnToCiPhase")), (0, 0));
    // With no conflict it is measured as before.
    let c = case(intent, json!({ "unmeasured": [true], "freeSlot": [true], "conflictProbe": [false] }), json!({}));
    c.flow.sweep_auto_land().unwrap();
    assert_eq!(c.called("remeasure"), 1);
}

fn judged_case(answers: Value, comments: Value) -> Case {
    let mut all = json!({ "settings": { "reviewChecks": [{ "name": "unit", "cmd": "bun test" }], "dispatchAutoMerge": true }, "confirm": [true], "mergeVerdict": [true] });
    merge(&mut all, answers);
    let world = World::new(&json!({ "task": card(json!({ "reviewAt": "2026-12-29T00:00:00.000Z" })), "comments": comments, "answers": all, "rows": {} })).unwrap();
    let flow = world.flow(World::quick(), LandingQueue::default());
    Case { world, flow }
}

/// LAND-35: a node has no checkout here, so the land's own reading of the repository is the proof.
#[test]
fn an_empty_node_delivery_with_a_standing_verdict_closes_on_the_automatic_land() {
    let nothing = json!({ "status": "nothing", "branch": "topics/x", "deliveryDrift": null, "emptyAgainstMain": true });
    let c = judged_case(json!({ "merge": [nothing] }), json!([]));
    let recheck: BeforeMerge = Arc::new(|_| Ok(None));
    c.flow.land_task("p1", "t1", LandRunOpts { recheck: Some(recheck), ..LandRunOpts::default() }).unwrap();
    assert_eq!(c.status(), "done");
    assert!(c.said("Niente da fondere"));
}

/// LAND-35: a commit judged and found empty of work to merge is not reviewed again.
#[test]
fn a_judged_delivery_with_nothing_to_land_gets_no_second_review() {
    let note = json!([{ "content": "Niente da atterrare: nothing (commit `a1a1a1a1a1`).", "createdAt": "2026-12-29T01:00:00.000Z" }]);
    let mut answers = pass_answers("sense");
    merge(&mut answers, json!({ "sense": [{ "kind": "person", "why": "again" }] }));
    let c = judged_case(answers, note);
    c.flow.start_scheduled_pass(&c.world.task(), true);
    assert_eq!(c.called("review"), 0);
    assert_eq!(c.called("door"), 0);
}

/// LAND-35: the CI phase asks an automatic land without a last look, and the card's intent says so.
#[test]
fn an_automatic_land_asked_by_the_ci_phase_reads_the_verdict_again() {
    let nothing = json!({ "status": "nothing", "branch": "topics/x", "deliveryDrift": null, "emptyAgainstMain": true });
    let c = case(json!({ "landIntent": "auto" }), json!({ "merge": [nothing], "mergeVerdict": [false] }), json!({}));
    c.land().unwrap();
    assert_eq!(c.status(), "review");
    assert!(!c.said("approvata da una persona"));
}

#[test]
fn a_reverted_delivery_stays_in_review() {
    let nothing = json!({ "status": "nothing", "branch": "topics/x", "deliveryDrift": null, "undoneOnMain": true });
    let c = judged_case(json!({ "merge": [nothing] }), json!([]));
    c.land().unwrap();
    assert_eq!(c.status(), "review");
    assert!(c.said("annullato"));
}

/// LAND-35: the empty land of an older commit says nothing about the one delivered after it.
#[test]
fn the_empty_land_of_another_commit_does_not_spare_the_new_one_its_review() {
    let note = json!([{ "content": "Niente da atterrare: nothing (commit `0000000000`).", "createdAt": "2026-12-29T01:00:00.000Z" }]);
    let mut answers = pass_answers("sense");
    merge(&mut answers, json!({ "sense": [{ "kind": "person", "why": "again" }] }));
    let c = judged_case(answers, note);
    c.flow.start_scheduled_pass(&c.world.task(), true);
    assert!(c.called("review") + c.called("door") > 0);
}

/// LAND-35: a proof that the work arrived does not outlive the revert that took it back.
#[test]
fn a_proof_on_main_of_work_taken_back_keeps_the_card_in_review() {
    let c = case(json!({}), json!({ "repoPath": ["/repo"], "alreadyProof": ["c0ffee1234"], "workThere": [false] }), json!({}));
    c.land().unwrap();
    assert_eq!(c.status(), "review");
    assert!(c.said("annullato"));
    assert_eq!(c.called("merge"), 0);
}

/// The measure of a node delivery ends by offering the card to the land. A
/// land that cannot be made now is the land's answer, not a failed measure.
#[test]
fn a_land_refused_after_a_node_measure_is_not_a_failed_measure() {
    let measured = |refusal: Value| {
        let why = "a turn of this card may be live";
        let c = case(json!({}), json!({ "nodeCheckout": [true], "afterDelivery": [{ "throw": why }], "landRefusal": [refusal] }), json!({}));
        c.flow.node_meter().unwrap().measure("t1");
        assert_eq!(c.called("afterDelivery"), 1, "the measured card is offered to the land");
        c.said("misura fallita")
    };
    assert!(!measured(json!("a turn of this card may be live")), "the refusal was told as a failed measure");
    assert!(measured(Value::Null), "a failure nobody explains is still said");
}

/// LAND-35: the hourly pass asks more than ancestry, which outlives a revert.
#[test]
fn the_hourly_pass_hears_that_work_on_mains_history_was_taken_back_or_cannot_be_read() {
    for (there, said) in [(json!(true), "Some(Yes)"), (json!(false), "Some(Undone)"), (json!("unclear"), "Some(Unclear)")] {
        let mut answers = pass_answers("onMain");
        merge(&mut answers, json!({ "onMain": [true], "workThere": [there] }));
        let c = judged_case(answers, json!([]));
        c.flow.start_scheduled_pass(&c.world.task(), true);
        assert_eq!(door(&c), json!(said));
        // Taken back is written in the thread, not only in the table of outcomes.
        assert_eq!(c.said("annullato"), said == "Some(Undone)");
    }
}

/// LAND-35: the reminder of a waiting land lasts until the land is queued.
#[test]
fn a_sweep_that_cannot_queue_the_land_keeps_the_reminder() {
    let proof = json!({ "repoPath": ["/repo"], "alreadyProof": ["c0ffee1234"], "workThere": ["unclear", true], "returnOrLand": ["no", "land"] });
    let c = case(json!({}), proof, json!({}));
    assert_eq!(c.land().unwrap().outcome, Some(LandOutcome::Waiting));
    c.flow.sweep_auto_land().unwrap();
    c.flow.sweep_auto_land().unwrap();
    assert_eq!((c.called("returnOrLand"), c.called("returnToCiPhase")), (2, 0));
    c.world.run_later();
    assert!(c.said("Land accodato"));
}

/// LAND-37: a person's land sent back to its checks is asked again by the sweep, also after a
/// restart, when only the thread remembers it. One that failed since is not.
#[test]
fn a_land_waiting_for_its_checks_is_asked_again_by_the_sweep() {
    let wait = json!({ "status": "skipped", "code": "checks-on-new-base", "reason": "main moved" });
    let c = case(json!({}), json!({ "repoPath": ["/repo"], "merge": [wait], "returnOrLand": ["land"] }), json!({}));
    assert_eq!(c.land().unwrap().outcome, Some(LandOutcome::Waiting));
    assert_eq!((c.status().as_str(), c.world.task()["landIntent"].clone()), ("review", json!("human")));
    assert!(c.said("Land in attesa: main moved") && !c.said("NON riuscito"));
    c.flow.sweep_auto_land().unwrap();
    c.world.run_later();
    assert!(c.said("Land accodato"));

    let waiting = json!({ "author": "system", "kind": "service", "content": "Land in attesa: main moved" });
    let failed = json!({ "author": "system", "kind": "service", "content": "⚠️ Land NON riuscito: a conflict" });
    for (thread, asked) in [(json!([waiting]), 1), (json!([waiting, failed]), 0), (json!([]), 0)] {
        let answers = json!({ "settings": { "reviewChecks": [], "dispatchAutoMerge": true }, "repoPath": ["/repo"], "returnOrLand": ["land"] });
        let world = World::new(&json!({ "task": card(json!({ "landIntent": "human" })), "comments": thread, "answers": answers, "rows": {} })).unwrap();
        world.flow(World::quick(), LandingQueue::default()).sweep_auto_land().unwrap();
        assert_eq!(world.calls().iter().filter(|call| call[0] == "returnOrLand").count(), asked);
    }
}

/// LAND-35: a main that cannot be read closes nothing and drops no decision.
#[test]
fn a_land_that_cannot_read_main_waits_and_the_sweep_asks_it_again() {
    let proof = json!({ "repoPath": ["/repo"], "alreadyProof": ["c0ffee1234"], "workThere": ["unclear", true], "returnOrLand": ["land"] });
    let c = case(json!({}), proof, json!({}));
    let landed = c.land().unwrap();
    assert_eq!(landed.outcome, Some(LandOutcome::Waiting));
    assert_eq!((c.status().as_str(), c.world.task()["landIntent"].clone()), ("review", json!("human")));
    assert!(c.said("Land in attesa") && !c.said("annullato"));
    c.flow.sweep_auto_land().unwrap();
    assert_eq!((c.called("returnOrLand"), c.called("returnToCiPhase")), (1, 0));
    c.world.run_later();
    assert!(c.said("Land accodato"));
}

/// LAND-05: git or GitHub not answering about the rest of the branch is a wait, never a lost decision.
#[test]
fn a_branch_git_cannot_read_keeps_the_land_decision_and_waits() {
    let answers = json!({ "repoPath": ["/repo"], "alreadyProof": ["c0ffee1234"], "workThere": [true], "outside": [{ "throw": "no git" }] });
    let c = case(json!({ "landIntent": "human" }), answers, json!({}));
    assert_eq!(c.land().unwrap().outcome, Some(LandOutcome::Waiting));
    assert_eq!((c.status().as_str(), c.world.task()["landIntent"].clone()), ("review", json!("human")));
    assert_eq!((c.called("settle"), c.said("non si chiude")), (0, false));
}

/// LAND-05: the hourly pass asks about the whole branch, and says why a card delivered by half stays open.
#[test]
fn the_hourly_pass_hears_what_of_the_branch_is_not_on_main() {
    for (outside, said) in [(json!("a11fee0000aa"), "Commit(\"a11fee0000aa\")"), (json!({ "throw": "no git" }), "Unknown"), (Value::Null, "Nothing")] {
        let mut answers = pass_answers("outsideMain");
        merge(&mut answers, json!({ "outside": [outside] }));
        let c = judged_case(answers, json!([]));
        c.flow.start_scheduled_pass(&c.world.task(), true);
        assert_eq!(door(&c), json!(said));
        assert_eq!(c.said("a11fee0000"), said.starts_with("Commit"));
    }
}
