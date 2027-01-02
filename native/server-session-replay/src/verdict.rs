//! An arm against the bounds written for it: each number fails on its own.

use serde_json::{json, Value};

use crate::arms::Outcome;

/// Paths, versions and dates move the prompt by a few tokens from machine to machine.
const TOKEN_SLACK: f64 = 1.02;
/// A busy machine is slower and not worse: only a time out of all proportion is a fault.
const TIME_SLACK: f64 = 4.0;

const TOKENS: [&str; 3] = ["first_request", "input_tokens", "uncached_tokens"];
const TIMES: [&str; 2] = ["start_ms", "between_ms"];

fn numbers(outcome: &Outcome) -> Value {
    json!({
        "first_request": outcome.first_total(),
        "input_tokens": outcome.input,
        "uncached_tokens": outcome.uncached,
        "prefix_breaks": outcome.breaks.len(),
        "start_ms": outcome.start_ms.ceil(),
        "between_ms": outcome.between_ms.ceil(),
    })
}

/// The bounds file's entry for an arm measured now.
pub fn bounds(outcome: &Outcome) -> Value {
    numbers(outcome)
}

/// What is worse than its bound, in words; empty when nothing is.
pub fn worse(outcome: &Outcome, bounds: &Value) -> Vec<String> {
    let now = numbers(outcome);
    let mut found = Vec::new();
    let mut check = |key: &str, slack: f64| match (now[key].as_f64(), bounds[key].as_f64()) {
        (Some(value), Some(bound)) if value > bound * slack => found.push(format!("{key}: {value} against {bound}")),
        (Some(_), None) => found.push(format!("{key}: no bound written")),
        _ => {}
    };
    TOKENS.iter().for_each(|key| check(key, TOKEN_SLACK));
    check("prefix_breaks", 1.0);
    TIMES.iter().for_each(|key| check(key, TIME_SLACK));
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measured() -> Outcome {
        Outcome { requests: 3, first: [600, 300, 100], input: 6_000, uncached: 1_500, breaks: vec!["request 2: system block 0".into()], aside: 0, start_ms: 100.0, between_ms: 10.0 }
    }

    #[test]
    /// @covers SESSREPLAY-01
    fn each_number_fails_alone() {
        let bound = bounds(&measured());
        assert!(worse(&measured(), &bound).is_empty());
        type Change = fn(&mut Outcome);
        let changes: [(&str, Change); 6] = [
            ("first_request", |o| o.first[0] += 100),
            ("input_tokens", |o| o.input += 200),
            ("uncached_tokens", |o| o.uncached += 100),
            ("prefix_breaks", |o| o.breaks.push("request 3: tool a".into())),
            ("start_ms", |o| o.start_ms = 500.0),
            ("between_ms", |o| o.between_ms = 50.0),
        ];
        for (key, change) in changes {
            let mut outcome = measured();
            change(&mut outcome);
            let found = worse(&outcome, &bound);
            assert!(found.len() == 1 && found[0].starts_with(key), "{key}: {found:?}");
        }
    }

    #[test]
    fn a_few_tokens_and_a_busy_machine_are_not_a_fault() {
        let mut outcome = measured();
        outcome.input += 100;
        outcome.start_ms = 350.0;
        assert!(worse(&outcome, &bounds(&measured())).is_empty());
    }

    #[test]
    fn an_arm_without_bounds_is_a_fault() {
        assert_eq!(worse(&measured(), &Value::Null).len(), 6);
    }
}
