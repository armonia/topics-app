//! The cases of Bun's `scheduled-review.test.ts`, with scripted doors.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::api::delivery_pr_body;
use super::driver::call;
use super::ports::{GitResult, ProcessRequest, ProcessResult, ReviewSystem};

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

fn prompt(input: Value) -> String {
    call("review.prompt", &json!({ "input": input, "policy": { "rule": "RULE" } })).expect("a review operation").as_str().unwrap_or("").to_string()
}

// @covers KANBAN-REVIEW-REQUESTS-01
#[test]
fn the_prompt_asks_one_line_per_request_and_sends_back_only_for_what_blocks() {
    let plain = prompt(json!({ "title": "decide and write it in the PR", "nonce": "n", "prBody": "  <!-- hidden -->  " }));
    for asked in ["elenca ogni richiesta esplicita", "Fai reject SOLO per", "decidere e scriverlo", "l'USCITA da quello stato", "<<<PR-BODY-n\n\nPR-BODY-n>>>"] {
        assert!(plain.contains(asked), "{asked}");
    }
    assert!(!plain.contains("non è stata letta") && !plain.contains("non visto qui") && !plain.contains("hidden"));
    let unread = prompt(json!({ "nonce": "n", "options": { "chunk": { "index": 1, "of": 2 } } }));
    assert!(unread.contains("non è stata letta") && unread.contains("non visto qui") && !unread.contains("<<<PR-BODY"));
    assert!(!prompt(json!({ "nonce": "n", "options": { "mustAnswer": true } })).contains("elenca ogni richiesta"));
    let long = prompt(json!({ "nonce": "n", "prBody": "x".repeat(8_001) }));
    assert!(long.contains(&format!("\n{}\n[...cut]\nPR-BODY-n>>>", "x".repeat(8_000))));
}

// @covers KANBAN-REVIEW-REQUESTS-01
#[test]
fn a_list_of_requests_is_read_and_kept_whole() {
    let read = |v: Value| call("review.parseSense", &json!({ "raw": v.to_string(), "nonce": "n" })).expect("a review operation");
    assert_eq!(read(json!({ "nonce": "n", "verdict": "ok", "note": ["fatta: a", "minore: b"] }))["note"], "fatta: a\nminore: b");
    assert_eq!(read(json!({ "nonce": "n", "verdict": "reject", "why": ["fix it", "non fatta: a"] }))["why"], "fix it\nnon fatta: a");
    let why = format!("fix it\n{}", "non fatta: a\n".repeat(100));
    let (outcome, trace) = pass(card(json!({})), script(json!({ "sense": [{ "ok": { "kind": "reject", "why": why, "mark": "[pr:unread]" } }] })));
    assert_eq!(outcome, "bounced");
    let sent = trace.iter().find(|e| e[0] == "bounce").and_then(|e| e[1].as_str()).unwrap_or("");
    assert!(sent.ends_with(&format!("{why}\n\n[pr:unread]")));
    let recorded = trace.iter().find(|e| e[0] == "record").and_then(|e| e[1]["reason"].as_str()).unwrap_or("");
    assert_eq!(recorded, why);
}

// @covers KANBAN-REVIEW-REQUESTS-01
#[test]
fn a_sense_send_back_stands_until_the_pr_body_changes_or_the_agent_writes() {
    let marker = "Ripasso a orario su `abcdef12`";
    let mark = |body: Value| call("review.prMark", &json!({ "body": body })).expect("a review operation").as_str().unwrap_or("").to_string();
    let old = mark(json!("old body"));
    // `createHash("sha1")` of the same words: a mark Bun wrote is read back here.
    assert_eq!((mark(json!(" abc\n")), mark(Value::Null)), ("[pr:a9993e364706]".to_string(), "[pr:unread]".to_string()));
    let bounce = |tail: &str| json!({ "author": "system", "kind": "comment", "content": format!("Sent back\n\n{marker}: write the reason{tail}") });
    let sense = bounce(&format!("\n\n{old}"));
    let reply = json!({ "author": "agent:tp1", "kind": "comment", "content": "the reason is X" });
    let standing = |comments: Vec<Value>, body: Value| {
        let policy = json!({ "kinds": { "system": "system" } });
        call("review.earlierSendBack", &json!({ "comments": comments, "marker": marker, "body": body, "policy": policy })).expect("a review operation")
    };
    let kept = format!("write the reason {old}");
    assert_eq!(standing(vec![sense.clone()], json!("old body")), kept.as_str());
    assert_eq!(standing(vec![sense.clone()], Value::Null), kept.as_str());
    assert!(standing(vec![sense.clone()], json!("old body, and why")).is_null());
    assert!(standing(vec![sense, reply.clone()], json!("old body")).is_null());
    // A red carries no mark: only a new commit moves it.
    assert_eq!(standing(vec![bounce(""), reply], json!("new body")), "write the reason");
    let again = call("review.messages", &json!({ "commit": "abcdef12", "earlier": kept })).expect("a review operation")[1].as_str().unwrap_or("").to_string();
    assert!(again.ends_with(&format!("scrivi nella PR ciò che manca, prima di rimettere in review.\n\n{old}")) && again.contains("write the reason Cambia"));
}

// @covers KANBAN-REVIEW-REQUESTS-01
#[cfg(unix)]
#[test]
fn a_pr_that_cannot_be_read_is_not_an_empty_one() {
    struct Gh(i32, &'static str, std::cell::RefCell<Vec<String>>);
    impl ReviewSystem for Gh {
        fn run_git(&self, _: &Path, _: &[&str], _: u64, _: &[(&str, &str)]) -> GitResult {
            GitResult::default()
        }
        fn run(&self, request: ProcessRequest) -> ProcessResult {
            self.2.borrow_mut().push(request.argv.join(" "));
            ProcessResult { exit_code: Some(self.0), stdout: self.1.to_string(), ..Default::default() }
        }
        fn claude_bin(&self) -> Option<String> {
            None
        }
        fn scratch_dir(&self, _: &str) -> Result<PathBuf, String> {
            Err("none".into())
        }
    }
    let read = |code, out, branch| delivery_pr_body(Path::new("."), branch, &Gh(code, out, Default::default()));
    assert_eq!(read(0, r#"{"body":""}"#, "topics/x"), Some(String::new()));
    assert_eq!([read(1, r#"{"body":"x"}"#, "topics/x"), read(0, "no json", "topics/x"), read(0, "{}", "topics/x")], [None, None, None]);
    let gh = Gh(0, r#"{"body":"why"}"#, Default::default());
    assert_eq!(delivery_pr_body(Path::new("."), "--web", &gh), None);
    assert_eq!(delivery_pr_body(Path::new("."), "topics/x", &gh).as_deref(), Some("why"));
    assert_eq!(*gh.2.borrow(), ["gh pr view topics/x --json body"]);
}
