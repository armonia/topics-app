//! The quality gate on a delivery written by a free model
//! (`server/services/free-gate.ts`). The free-model rules belong to the shared
//! module and come through a port.

use serde_json::Value;

use super::js;
use crate::ports::{FreeGateBoard, FreeModelRules, PaidRuntimes};

#[derive(Debug, Clone, PartialEq)]
pub struct FreeGateVerdict {
    pub approve: bool,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FreeGateTask {
    pub id: String,
    pub text: String,
    pub description: Option<String>,
    pub model: Option<String>,
}

/// Reads a diff with a paid model. `Ok(None)`: no paid model answered.
pub type Verifier<'a> = dyn Fn(&str, &str, &str, Option<&str>) -> Result<Option<FreeGateVerdict>, String> + 'a;

#[derive(Debug, PartialEq)]
pub struct FreeGateRun {
    pub pass: bool,
    pub reason: Option<String>,
    pub applies: bool,
}

/// `verify` gets `(task_id, cwd, title, description)`.
pub fn run_free_gate(
    task: &FreeGateTask,
    comments: &[Option<String>],
    checks_ok: bool,
    cwd: &str,
    rules: &dyn FreeModelRules,
    board: &dyn FreeGateBoard,
    verify: &Verifier<'_>,
) -> Result<FreeGateRun, String> {
    if !rules.is_free_task_model(task.model.as_deref()) {
        return Ok(FreeGateRun { pass: checks_ok, reason: None, applies: false });
    }
    if !checks_ok {
        return Ok(FreeGateRun { pass: false, reason: None, applies: true });
    }
    let verdict = verify(&task.id, cwd, &task.text, task.description.as_deref()).unwrap_or(None);
    let outcome = rules.free_gate_outcome(verdict.as_ref(), rules.count_free_gate_rejections(comments));
    for content in &outcome.comments {
        // The verdict counts more than its note.
        let _ = board.add_comment(&task.id, content);
    }
    if let Some(model) = &outcome.fallback_model {
        board.set_model(&task.id, model.as_deref())?;
    }
    let reason = if outcome.pass { None } else { outcome.comments.first().cloned() };
    Ok(FreeGateRun { pass: outcome.pass, reason, applies: true })
}

/// The prompt the paid verifier reads.
pub fn free_gate_prompt(title: &str, description: Option<&str>, diff: &str) -> String {
    let details = match description.filter(|d| !d.is_empty()) {
        Some(d) => format!("DETAILS: {}", js::head_units(d, 4000)),
        None => String::new(),
    };
    [
        "You are a strict code reviewer. A FREE model wrote the diff below for this card. Your job is to REFUTE it, not to agree.",
        "Reject if it does not do what the card asks, breaks behaviour, fakes tests, leaves placeholders, or touches files the card does not need.",
        "Answer with ONE line of JSON and nothing else: {\"approve\": true|false, \"reason\": \"<one sentence in Italian>\"}",
        "",
        &format!("CARD: {title}"),
        &details,
        "",
        "DIFF:",
        &js::head_units(diff, 60_000),
    ]
    .join("\n")
}

/// The verifier's one line; anything unreadable is `None`, and `None` rejects.
pub fn parse_free_gate_answer(text: &str) -> Option<FreeGateVerdict> {
    // The first brace pair with no brace inside that mentions "approve".
    let mut open = None;
    let mut found = None;
    for (i, c) in text.char_indices() {
        match c {
            '{' => open = Some(i),
            '}' => {
                if let Some(start) = open.take() {
                    if text[start..=i].contains("\"approve\"") {
                        found = Some(&text[start..=i]);
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    let parsed: Value = serde_json::from_str(found?).ok()?;
    let approve = parsed.get("approve")?.as_bool()?;
    let reason = parsed.get("reason").and_then(Value::as_str).unwrap_or_default().to_owned();
    Some(FreeGateVerdict { approve, reason })
}

/// How long one runtime may take to read the diff.
pub const VERIFIER_TIMEOUT_MS: u64 = 120_000;

/// The production verifier: the card's diff, read by the first paid runtime that answers.
pub fn billed_free_gate_verdict(
    runtimes: &dyn PaidRuntimes,
    cwd: &str,
    title: &str,
    description: Option<&str>,
) -> Result<Option<FreeGateVerdict>, String> {
    let diff = runtimes.diff(cwd)?;
    if js::trim(&diff).is_empty() {
        let reason = "il diff è vuoto: non c'è lavoro da verificare"; // allow-italian: thread note
        return Ok(Some(FreeGateVerdict { approve: false, reason: reason.into() }));
    }
    let prompt = free_gate_prompt(title, description, &diff);
    for (provider, model) in runtimes.billed_verifiers() {
        if runtimes.is_held(&provider) || !runtimes.is_connected(&provider) {
            continue;
        }
        match runtimes.complete(&provider, model.as_deref(), &prompt, VERIFIER_TIMEOUT_MS) {
            Ok(content) => {
                if let Some(verdict) = parse_free_gate_answer(&content) {
                    return Ok(Some(verdict));
                }
            }
            Err(error) => eprintln!("free gate: {provider} did not answer ({error})"),
        }
    }
    Ok(None)
}

#[derive(Debug, Clone, PartialEq)]
pub struct CheckRun {
    pub name: &'static str,
    pub cmd: &'static str,
    pub ok: bool,
    pub code: i32,
    pub ms: u64,
    pub timed_out: bool,
    pub tail: String,
}

/// The delivery round's side of the gate: a no-op unless the card ran on a free
/// model. `current` is the card and its comments, as the board answers them.
pub fn gate_free_delivery(
    current: Option<(&FreeGateTask, &[Option<String>])>,
    cwd: &str,
    runs: &mut Vec<CheckRun>,
    rules: &dyn FreeModelRules,
    board: &dyn FreeGateBoard,
    verify: &Verifier<'_>,
) -> Result<bool, String> {
    let Some((task, comments)) = current.filter(|c| rules.is_free_task_model(c.0.model.as_deref())) else { return Ok(true) };
    let started = std::time::Instant::now();
    let gate = run_free_gate(task, comments, true, cwd, rules, board, verify)?;
    runs.push(CheckRun {
        name: "paid verifier",
        cmd: "free-gate",
        ok: gate.pass,
        code: if gate.pass { 0 } else { 1 },
        ms: started.elapsed().as_millis() as u64,
        timed_out: false,
        tail: gate.reason.unwrap_or_default(),
    });
    Ok(gate.pass)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::FreeGateOutcome;
    use std::cell::RefCell;

    struct Rules;
    impl FreeModelRules for Rules {
        fn is_free_task_model(&self, m: Option<&str>) -> bool {
            m.is_some_and(|m| m.starts_with("free-"))
        }
        fn count_free_gate_rejections(&self, c: &[Option<String>]) -> usize {
            c.len()
        }
        fn free_gate_outcome(&self, v: Option<&FreeGateVerdict>, prior: usize) -> FreeGateOutcome {
            let pass = v.is_some_and(|v| v.approve);
            FreeGateOutcome {
                pass,
                comments: if pass { vec![] } else { vec![format!("no {}", prior + 1)] },
                fallback_model: (!pass && prior >= 1).then_some(None),
            }
        }
    }
    #[derive(Default)]
    struct Board(RefCell<Vec<String>>);
    impl FreeGateBoard for Board {
        fn add_comment(&self, _: &str, c: &str) -> Result<(), String> {
            self.0.borrow_mut().push(c.into());
            Err("note lost".into())
        }
        fn set_model(&self, _: &str, m: Option<&str>) -> Result<(), String> {
            self.0.borrow_mut().push(format!("model {m:?}"));
            Ok(())
        }
    }

    fn task(model: &str) -> FreeGateTask {
        FreeGateTask { id: "t".into(), text: "x".into(), description: None, model: Some(model.into()) }
    }

    #[test]
    fn a_paid_card_is_untouched_and_a_silent_verifier_rejects() {
        let board = Board::default();
        let mut runs = Vec::new();
        let silent = |_: &str, _: &str, _: &str, _: Option<&str>| Err("down".to_owned());
        assert_eq!(gate_free_delivery(Some((&task("sonnet"), &[])), "/", &mut runs, &Rules, &board, &silent), Ok(true));
        assert!(runs.is_empty());
        let comments = [Some("earlier".to_owned())];
        assert_eq!(gate_free_delivery(Some((&task("free-auto"), &comments)), "/", &mut runs, &Rules, &board, &silent), Ok(false));
        assert_eq!(*board.0.borrow(), vec!["no 2".to_owned(), "model None".to_owned()]);
        assert_eq!((runs[0].code, runs[0].tail.as_str()), (1, "no 2"));
        let red = run_free_gate(&task("free-auto"), &[], false, "/", &Rules, &board, &silent).map(|r| (r.pass, r.applies));
        assert_eq!(red, Ok((false, true)));
    }

    struct Runtimes(String);
    impl PaidRuntimes for Runtimes {
        fn diff(&self, _: &str) -> Result<String, String> {
            Ok(self.0.clone())
        }
        fn billed_verifiers(&self) -> Vec<(String, Option<String>)> {
            vec![("held".into(), None), ("broken".into(), None), ("ok".into(), Some("m".into()))]
        }
        fn is_held(&self, p: &str) -> bool {
            p == "held"
        }
        fn is_connected(&self, _: &str) -> bool {
            true
        }
        fn complete(&self, p: &str, _: Option<&str>, _: &str, _: u64) -> Result<String, String> {
            if p == "broken" { Err("boom".into()) } else { Ok("so {\"approve\": true, \"reason\": 3} ok".into()) }
        }
    }

    #[test]
    fn verifiers_in_order_and_the_one_line() {
        let got = billed_free_gate_verdict(&Runtimes("diff".into()), "/", "t", None);
        assert_eq!(got, Ok(Some(FreeGateVerdict { approve: true, reason: String::new() })));
        let empty = billed_free_gate_verdict(&Runtimes(" \n".into()), "/", "t", None);
        assert!(empty.is_ok_and(|v| v.is_some_and(|v| !v.approve)));
        assert_eq!(parse_free_gate_answer("{\"approve\":\"yes\"}"), None);
        assert_eq!(parse_free_gate_answer("{\"a\":{\"approve\":false}}").map(|v| v.approve), Some(false));
    }
}
