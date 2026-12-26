//! One card of a board with no local checks may start under the memory floor.

use std::collections::HashSet;

use super::num;
use super::slots::{CLI_AGENT_PEAK_GB, NATIVE_NO_LOCAL_CHECK_RESERVATION_GB};
use crate::ports::CapacityRules;

/// What must stay free even with the exemption.
pub const NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB: f64 = 2.0;

pub fn reservation_for_runtime(is_cli_runtime: bool) -> f64 {
    if is_cli_runtime {
        CLI_AGENT_PEAK_GB
    } else {
        NATIVE_NO_LOCAL_CHECK_RESERVATION_GB
    }
}

/// Every check is evidence of the pull request or goes to the remote queue.
pub fn board_has_no_local_checks<S: AsRef<str>>(commands: &[S], remote_template: &str, rules: &dyn CapacityRules) -> bool {
    commands.iter().map(AsRef::as_ref).all(|cmd| rules.is_ci_evidence(cmd) || rules.runs_remotely(remote_template, cmd))
}

pub fn can_start_no_check_exemption(board_has_no_local_checks: bool, held_gb: Option<f64>, reservation_gb: f64) -> bool {
    board_has_no_local_checks
        && reservation_gb.is_finite()
        && reservation_gb > 0.0
        && num::finite(held_gb)
            .is_some_and(|held| held >= NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB && held - reservation_gb >= NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB)
}

/// The exemption in use: one card at a time.
#[derive(Default)]
pub struct NoCheckLedger(Option<(String, f64)>);

impl NoCheckLedger {
    pub fn has_any(&self) -> bool {
        self.0.is_some()
    }

    pub fn reservation_gb(&self) -> f64 {
        self.0.as_ref().map_or(0.0, |(_, gb)| *gb)
    }

    /// False when the seat is taken, by the same card too.
    pub fn reserve(&mut self, task_id: &str, gb: f64) -> bool {
        if self.has_any() {
            return false;
        }
        self.0 = Some((task_id.to_string(), gb));
        true
    }

    pub fn release(&mut self, task_id: &str) -> bool {
        self.0.take_if(|(id, _)| id == task_id).is_some()
    }

    pub fn has(&self, task_id: &str) -> bool {
        self.get(task_id).is_some()
    }

    pub fn get(&self, task_id: &str) -> Option<f64> {
        self.0.as_ref().filter(|(id, _)| id == task_id).map(|(_, gb)| *gb)
    }

    pub fn task_ids(&self) -> Vec<String> {
        self.0.iter().map(|(id, _)| id.clone()).collect()
    }

    pub fn untracked_count(&self, tracked: &HashSet<String>) -> usize {
        self.0.iter().filter(|(id, _)| !tracked.contains(id)).count()
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::Rules;
    use super::*;

    #[test]
    fn a_board_has_no_local_checks_when_none_runs_here() {
        assert!(board_has_no_local_checks::<&str>(&[], "", &Rules));
        assert!(board_has_no_local_checks(&["github-ci:unit", " github-ci:e2e"], "", &Rules));
        assert!(!board_has_no_local_checks(&["github-ci:unit", "bun test"], "", &Rules));
        assert!(!board_has_no_local_checks(&["bun test"], "  ", &Rules));
        assert!(board_has_no_local_checks(&["bun test"], "queue {cwd}", &Rules));
        assert!(!board_has_no_local_checks(&["bun run lint"], "queue {cwd}", &Rules));
    }

    #[test]
    fn two_gigabytes_stay_free_before_and_after() {
        assert!(can_start_no_check_exemption(true, Some(3.0), 1.0));
        for (none, held, gb) in [
            (false, Some(9.0), 1.0),
            (true, None, 1.0),
            (true, Some(f64::NAN), 1.0),
            (true, Some(2.99), 1.0),
            (true, Some(1.9), 0.1),
            (true, Some(9.0), 0.0),
            (true, Some(9.0), f64::INFINITY),
        ] {
            assert!(!can_start_no_check_exemption(none, held, gb), "{held:?} {gb}");
        }
        assert_eq!((reservation_for_runtime(true), reservation_for_runtime(false)), (0.42, 1.0));
    }

    #[test]
    fn the_ledger_has_one_seat() {
        let mut ledger = NoCheckLedger::default();
        assert!(ledger.reserve("a", 1.0));
        assert!(!ledger.reserve("a", 1.0) && !ledger.reserve("b", 1.0));
        assert_eq!((ledger.get("a"), ledger.get("b"), ledger.reservation_gb()), (Some(1.0), None, 1.0));
        assert_eq!((ledger.untracked_count(&HashSet::new()), ledger.untracked_count(&HashSet::from(["a".to_string()]))), (1, 0));
        assert!(!ledger.release("b") && ledger.release("a") && !ledger.has_any());
        assert_eq!(ledger.reservation_gb(), 0.0);
    }
}
