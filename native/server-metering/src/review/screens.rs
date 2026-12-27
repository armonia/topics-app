//! The counts inside the log of "e2e screens"
//! (`server/services/reconciler-topics-e2e-screens.ts`): the job runs the touched
//! specs with `continue-on-error`, so its green mark hides failed tests.

use std::collections::BTreeSet;

use super::js::pattern;
use super::nocode::lines;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreensReading {
    /// No such job on the commit, skipped, or it had no spec to run.
    None,
    Running,
    Unreadable(String),
    Counted { passed: u64, failed: u64, flaky: u64, failures: Vec<String> },
}

pattern!(CONTROL, r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\^_])");
pattern!(STAMP, r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ");
pattern!(COUNT, r"^\s{2}([0-9]+) (passed|failed|flaky)(?-u:\b)");
pattern!(FAILURE, r"^\s+(?:[0-9]+\) )?\[[^\]]+\] › (\S+?):[0-9]+:[0-9]+ › (.+?)\s*─*$");
pattern!(NO_SPEC, "(?i)Nothing to run here|No touched spec");

/// The Playwright `line` summaries of a job log, summed: the specs can run in more than one batch.
pub fn parse_screens_log(log: &str) -> ScreensReading {
    let (mut passed, mut failed, mut flaky, mut summaries) = (0, 0, 0, 0);
    let mut failures = BTreeSet::new();
    for raw in lines(log) {
        let clean = CONTROL.replace_all(raw, "");
        let line = STAMP.replace(&clean, "");
        if let Some(count) = COUNT.captures(&line) {
            let n: u64 = count[1].parse().unwrap_or(0);
            match &count[2] {
                "passed" => passed += n,
                "failed" => failed += n,
                _ => flaky += n,
            }
            summaries += 1;
        } else if let Some(failure) = FAILURE.captures(&line) {
            failures.insert(format!("{} › {}", &failure[1], &failure[2]));
        }
    }
    if summaries > 0 {
        return ScreensReading::Counted { passed, failed, flaky, failures: failures.into_iter().take(20).collect() };
    }
    if NO_SPEC.is_match(log) {
        return ScreensReading::None;
    }
    ScreensReading::Unreadable("the log carries no count of passed or failed tests".into())
}
