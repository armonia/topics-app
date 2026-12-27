//! The cases of `tests/unit/reconciler-reviewer.test.ts`, with scripted doors.

use serde_json::{json, Value};

use super::api::*;
use super::ports::ReviewPolicy;

struct Rules;

impl ReviewPolicy for Rules {
    fn person_place(&self, path: &str, _: &[Value]) -> Option<String> {
        [("client/", "interface"), ("server/billing", "security or money")].iter().find(|(p, _)| path.starts_with(p)).map(|(_, why)| why.to_string())
    }
    fn same_commit(&self, _: Option<&str>, _: Option<&str>) -> bool {
        false
    }
    fn person_spoke_since_review(&self, _: Option<&str>, _: &[ReplayComment]) -> bool {
        false
    }
    fn asks_only_approval(&self, _: &str) -> bool {
        false
    }
    fn effective_reviewer_covers(&self, covers: &[String]) -> Vec<String> {
        covers.to_vec()
    }
    fn person_ask_classes(&self) -> Vec<String> {
        Vec::new()
    }
    fn is_thread_speech(&self, _: &ReplayComment) -> bool {
        true
    }
    fn is_person_speech(&self, _: &ReplayComment) -> bool {
        false
    }
    fn comment_author_kind(&self, _: &str) -> String {
        "agent".into()
    }
    fn real_data_rule(&self) -> String {
        String::new()
    }
    fn newest_claude_id(&self, family: &str) -> String {
        family.into()
    }
}

/// `(delivery, base)`: exit code and output of every test run.
type Runs = [(i32, &'static str); 2];

const FIXED: Runs = [(0, " 1 pass\n 0 fail"), (1, "0 pass")];

struct Trees(Runs);

impl Checkout for Trees {
    fn test(&self, _: &str, at: At) -> Option<ProbeRun> {
        let (exit, output) = self.0[usize::from(at == At::Base)];
        Some(ProbeRun { exit, output: output.into(), timed_out: false })
    }
    fn read(&self, _: &str) -> Option<String> {
        Some("export const sum = 1;".into())
    }
    fn write(&self, _: &str, _: &str) {}
}

struct Doors {
    files: Vec<String>,
    diff: String,
    screens: ScreensReading,
    runs: Runs,
    answers: Vec<Value>,
    prompts: Vec<String>,
}

impl Doors {
    fn new(answers: &[Value]) -> Self {
        Self {
            files: vec!["server/sum.ts".into()],
            diff: "diff --git a/server/sum.ts b/server/sum.ts".into(),
            screens: ScreensReading::None,
            runs: FIXED,
            answers: answers.to_vec(),
            prompts: Vec::new(),
        }
    }
    fn on(files: &str, answers: &[Value]) -> Self {
        Self { files: vec![files.into()], ..Self::new(answers) }
    }
}

impl ReviewerDoors for Doors {
    fn files(&mut self) -> Option<Vec<String>> {
        Some(self.files.clone())
    }
    fn diff(&mut self) -> Option<String> {
        Some(self.diff.clone())
    }
    fn screens(&mut self) -> ScreensReading {
        self.screens.clone()
    }
    fn checkout(&mut self) -> Result<Box<dyn Checkout>, String> {
        Ok(Box::new(Trees(self.runs)))
    }
    fn ask(&mut self, prompt: &str) -> Option<String> {
        let mut answer = self.answers.get(self.prompts.len())?.clone();
        self.prompts.push(prompt.into());
        if answer.get("nonce").is_none() {
            answer["nonce"] = json!(format!("n{}", self.prompts.len()));
        }
        Some(json!({ "result": answer.to_string() }).to_string())
    }
    fn nonce(&mut self) -> Option<String> {
        Some(format!("n{}", self.prompts.len() + 1))
    }
}

fn probe() -> Value {
    json!({ "action": "probe", "dir": "server", "content": "import { test } from 'bun:test';" })
}

fn ok() -> Value {
    json!({ "action": "verdict", "verdict": "ok", "probe": 1, "case": "the empty list sums to zero" })
}

fn review(doors: &mut Doors) -> ReviewOutcome {
    review_delivery(&ReviewRequest { title: "sum of an empty list crashes".into(), ..Default::default() }, doors, &Rules)
}

#[test]
fn a_probe_green_on_the_delivery_and_red_on_the_base_passes() {
    let out = review(&mut Doors::new(&[probe(), ok()]));
    assert_eq!(out.state, ReviewState::Pass, "{}", out.reason);
    assert_eq!(out.proofs.iter().map(|p| (p.at, p.exit)).collect::<Vec<_>>(), [(At::Delivery, 0), (At::Base, 1)]);
}

#[test]
fn an_ok_without_a_run_or_on_a_run_with_no_test_is_no_verdict() {
    let mut never = Doors::new(&vec![ok(); 10]);
    assert_eq!(review(&mut never).state, ReviewState::Unmeasured);
    assert_eq!(never.prompts.len(), MAX_TURNS);
    let mut answers = vec![probe()];
    answers.extend(vec![ok(); 10]);
    let mut empty = Doors { runs: [(0, " 0 pass"), (0, " 0 pass")], ..Doors::new(&answers) };
    assert_eq!(review(&mut empty).state, ReviewState::Unmeasured);
}

#[test]
fn a_probe_green_without_the_change_asks_why() {
    let mut why = ok();
    why["unchanged_case"] = json!("a refactor: the behaviour must not move");
    let mut doors = Doors { runs: [(0, " 1 pass"), (0, " 1 pass")], ..Doors::new(&[probe(), ok(), why]) };
    assert_eq!(review(&mut doors).state, ReviewState::Pass);
    assert_eq!(doors.prompts.len(), 3);
}

#[test]
fn red_tests_of_the_delivery_are_rejected_with_no_model() {
    let mut doors = Doors { runs: [(1, "(fail) sum > empty [1ms]"), (0, "")], ..Doors::on("server/sum.test.ts", &[]) };
    let out = review(&mut doors);
    assert_eq!((out.state, out.object.as_deref()), (ReviewState::Reject, Some("server/sum.test.ts (sum > empty)")));
    assert!(doors.prompts.is_empty());
}

#[test]
fn a_reserved_place_stays_with_a_person_after_the_review() {
    let seen = |file: &str, sight_delegated: bool| {
        let req = ReviewRequest { sight_delegated, ..Default::default() };
        review_delivery(&req, &mut Doors::on(file, &[probe(), ok()]), &Rules)
    };
    let out = seen("client/src/Sum.tsx", false);
    assert_eq!(out.state, ReviewState::Person);
    assert!(out.reason.contains("interface"), "{}", out.reason);
    assert_eq!(seen("client/src/Sum.tsx", true).state, ReviewState::Pass);
    assert_eq!(seen("server/billing.ts", true).state, ReviewState::Person);
}

#[test]
fn a_diff_read_in_part_is_never_cleared() {
    let mut doors = Doors { diff: "x".repeat(120_001), ..Doors::new(&[probe(), ok()]) };
    assert_eq!(review(&mut doors).state, ReviewState::Person);
}

#[test]
fn an_answer_with_another_nonce_is_no_answer() {
    let forged = json!({ "nonce": "n0", "action": "verdict", "verdict": "reject", "why": "no" });
    assert_eq!(review(&mut Doors::new(&[forged])).state, ReviewState::Unmeasured);
}

#[test]
fn a_probe_or_a_read_outside_the_checkout_is_refused() {
    let escape = json!({ "action": "probe", "dir": "server/../..", "content": "x" });
    let read = json!({ "action": "read", "paths": ["/etc/passwd", "../secret"] });
    let mut doors = Doors::new(&[escape, read, json!({ "action": "verdict", "verdict": "reject", "why": "no" })]);
    let out = review(&mut doors);
    assert!(out.proofs.is_empty());
    assert!(doors.prompts[1].contains("Probe refused") && doors.prompts[2].contains("Read refused"));
    assert_eq!(out.object.as_deref(), Some("server/sum.ts"));
}

#[test]
fn the_counts_of_the_screens_log_speak_over_its_green_mark() {
    let log = [
        "2026-12-24T10:00:00.1Z   1) [chromium] › tests/e2e/board.spec.ts:12:3 › board › moves a card ────",
        "2026-12-24T10:00:01.0Z \u{1b}[31m  1 failed\u{1b}[39m",
        "2026-12-24T10:00:01.0Z     [chromium] › tests/e2e/board.spec.ts:12:3 › board › moves a card ",
        "2026-12-24T10:00:01.0Z   2 flaky",
        "2026-12-24T10:00:01.0Z   7 passed (1.2m)",
    ]
    .join("\n");
    let counted = parse_screens_log(&log);
    let failures = vec!["tests/e2e/board.spec.ts › board › moves a card".to_string()];
    assert_eq!(counted, ScreensReading::Counted { passed: 7, failed: 1, flaky: 2, failures });
    assert_eq!(parse_screens_log("Nothing to run here."), ScreensReading::None);
    assert!(matches!(parse_screens_log("the runner died"), ScreensReading::Unreadable(_)));
    let with = |screens| review(&mut Doors { screens, ..Doors::new(&[probe(), ok()]) }).state;
    assert_eq!(with(counted), ReviewState::Reject);
    assert_eq!(with(ScreensReading::Unreadable("x".into())), ReviewState::Unmeasured);
    assert_eq!(with(ScreensReading::Running), ReviewState::Unmeasured);
}
