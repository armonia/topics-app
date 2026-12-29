//! The cases of Bun's `scheduled-review.test.ts`, with scripted doors.

use serde_json::{json, Value};

use super::driver::call;

const NOW: i64 = 1_795_608_000_000; // 2026-11-25T12:00:00Z
const EARLIER: &str = "2026-11-25T09:00:00.000Z";

fn card(over: Value) -> Value {
    merged(
        json!({ "id": "card-0001", "projectId": "p", "status": "review", "deliveryBranch": "topics/x", "deliveryCommit": "abcdef1234",
                "checksState": "pass", "checksCommit": "abcdef1234", "reviewAt": EARLIER }),
        over,
    )
}

fn script(over: Value) -> Value {
    merged(
        json!({ "files": { "ok": ["server/a.ts"] }, "inspect": { "ok": { "kind": "green", "tested": [] } }, "falseMainClaims": { "ok": [] },
                "onMain": { "ok": false }, "sense": [{ "ok": { "kind": "ok", "note": "does what the card asks" } }] }),
        over,
    )
}

fn merged(mut base: Value, over: Value) -> Value {
    if let (Some(base), Value::Object(over)) = (base.as_object_mut(), over) {
        base.extend(over);
    }
    base
}

fn pass(card: Value, script: Value) -> (String, Vec<Value>) {
    let policy = json!({ "places": { "client/src/App.tsx": "interface" }, "alwaysPerson": ["money", "people", "ci"] });
    let answer = call("review.pass", &json!({ "card": card, "script": script, "now": NOW, "policy": policy })).expect("a review operation");
    (answer["outcome"].as_str().unwrap_or("").to_string(), answer["trace"].as_array().cloned().unwrap_or_default())
}

fn said(trace: &[Value], door: &str) -> usize {
    trace.iter().filter(|entry| entry[0] == door).count()
}

#[test]
fn a_green_card_is_cleared_then_the_land_is_asked() {
    let (outcome, trace) = pass(card(json!({})), script(json!({})));
    assert_eq!(outcome, "landed");
    assert_eq!((said(&trace, "clear"), said(&trace, "land"), said(&trace, "bounce")), (1, 1, 0));
    assert_eq!(pass(card(json!({})), script(json!({ "land": false }))).0, "held");
}

#[test]
fn red_and_conflict_go_back_and_an_unmeasured_one_decides_nothing() {
    let red = json!({ "inspect": { "ok": { "kind": "red", "failures": [{ "file": "a.test.ts", "test": "adds" }] } } });
    let (outcome, trace) = pass(card(json!({})), script(red));
    assert_eq!(outcome, "bounced");
    assert!(trace.iter().any(|e| e[0] == "bounce" && e[1].as_str().unwrap_or("").contains("a.test.ts (test: adds)")));
    let (outcome, trace) = pass(card(json!({})), script(json!({ "inspect": { "ok": { "kind": "unmeasured", "why": "no checkout" } } })));
    assert_eq!((outcome.as_str(), said(&trace, "stamp"), said(&trace, "clear")), ("unmeasured", 1, 0));
}

#[test]
fn only_a_bar_cleared_on_the_delivered_commit_is_judged() {
    for over in [json!({ "checksState": "running" }), json!({ "checksState": null }), json!({ "checksCommit": "0000000999" })] {
        assert_eq!(pass(card(over), script(json!({}))).0, "skipped");
    }
}

#[test]
fn a_person_place_and_a_real_question_stay_with_a_person() {
    assert_eq!(pass(card(json!({})), script(json!({ "files": { "ok": ["client/src/App.tsx"] } }))).0, "person");
    let (outcome, trace) = pass(card(json!({ "humanAsk": "which layout do you prefer?" })), script(json!({})));
    assert_eq!((outcome.as_str(), said(&trace, "clear")), ("person", 0));
}

#[test]
fn covered_classes_pieces_and_splits() {
    let covered = json!({ "covers": ["decision"], "sense": [
        { "ok": { "kind": "person", "why": "a choice", "class": "decision" } }, { "ok": { "kind": "ok", "note": "fine" } }] });
    assert_eq!(pass(card(json!({})), script(covered)).0, "landed");
    let (outcome, trace) = pass(card(json!({})), script(json!({ "covers": ["decision"], "diffChunks": { "ok": 5 } })));
    assert_eq!((outcome.as_str(), said(&trace, "sense")), ("bounced", 0));
}

#[test]
fn a_card_with_no_delivery_closes_only_on_proof() {
    let empty = card(json!({ "deliveryBranch": null, "deliveryCommit": null, "checksState": null, "checksCommit": null, "title": "Ricerca" }));
    let thread = |content: &str| json!({ "covers": ["decision"], "closeWithProof": true, "thread": { "ok": [{ "role": "agent", "content": content, "at": EARLIER }] } });
    assert_eq!(pass(empty.clone(), script(thread("Prova: `bun run bench` exit 0"))).0, "closed");
    assert_eq!(pass(empty, script(thread("Ho guardato, mi sembra a posto."))).0, "bounced");
}

#[test]
fn a_pass_queued_before_the_ci_phase_writes_nothing() {
    let (outcome, trace) = pass(card(json!({})), script(json!({ "decidedAfter": 0 })));
    assert_eq!((outcome.as_str(), trace.len()), ("skipped", 0));
}

#[test]
fn the_prompt_compiles_every_pattern_and_the_verdict_needs_the_nonce() {
    let parse = |raw: &str| call("review.parseSense", &json!({ "raw": raw, "nonce": "n" })).expect("a review operation")["kind"].clone();
    assert_eq!(parse(r#"{"nonce":"n","verdict":"ok"}"#), "ok");
    assert_eq!(parse(r#"{"verdict":"ok"}"#), "unmeasured");
    let words = call("review.nocode", &json!({ "input": { "title": "Scrivere ai clienti" }, "content": "commit 9ccd9091a2 su main" })).expect("a review operation");
    assert_eq!(words["touches"], "people");
    assert_eq!(words["proof"], "commit 9ccd9091a2 su main");
}

#[test]
fn a_reviewer_is_not_started_on_a_red_or_running_pull_request() {
    let (outcome, trace) = pass(card(json!({})), script(json!({ "prCi": { "red": "e2e" } })));
    assert_eq!((outcome.as_str(), said(&trace, "inspect"), said(&trace, "sense")), ("bounced", 0, 0));
    let (outcome, trace) = pass(card(json!({})), script(json!({ "prCi": { "held": "running" } })));
    assert_eq!((outcome.as_str(), said(&trace, "inspect"), said(&trace, "sense")), ("held", 0, 0));
}

/// @covers KANBAN-REVIEW-REQUESTS-02
/// The table Bun's `request-audit.test.ts` reads: the two servers take the same "ok".
#[test]
fn an_ok_answers_each_request_or_is_no_verdict() {
    let cases: Vec<(Value, String)> = serde_json::from_str(include_str!("card-ok-cases.json")).expect("cases");
    for (answer, kind) in cases {
        let mut verdict = json!({ "kind": "ok", "note": "il diff fa ciò che chiede la card" }); // allow-italian: the default note
        for (key, value) in answer.as_object().expect("an answer") {
            verdict[key] = value.clone();
        }
        let read = call("review.cardVerdict", &json!({ "verdict": verdict })).expect("a review operation");
        assert_eq!(read["kind"], kind.as_str(), "{answer}");
    }
}

/// @covers KANBAN-REVIEW-REQUESTS-01
#[test]
fn a_send_back_refused_at_the_cap_is_a_persons_and_asks_nothing_more() {
    let reject = json!({ "sense": [{ "ok": { "kind": "reject", "why": "the export is missing" } }], "bounce": false, "roundsSpent": true });
    let (outcome, trace) = pass(card(json!({})), script(reject));
    assert_eq!(outcome, "person");
    assert!(trace.iter().any(|e| e[0] == "sayCapped" && e[1] == "the export is missing"));
    let (outcome, trace) = pass(card(json!({})), script(json!({ "leftAtCap": true })));
    assert_eq!((outcome.as_str(), said(&trace, "sense"), said(&trace, "record")), ("skipped", 0, 0));
}
