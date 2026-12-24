//! `CapacityRules`: each one is the translation the owning crate already has.

use topics_server_capacity::ports::{BudgetSample, CapacityRules, MachineBudget, MemoryFamily};
use topics_server_fleet::nodes::mem_signal::{parse_swap_total_mb, parse_swap_used_mb};
use topics_server_metering::machine::budget::{estimated_agent_cost, estimated_agent_mem_cost, machine_budget, MachineBudgetSample};
use topics_server_prompt::memory_gate::{self as gate};
use topics_server_system_around::integrations::remote_check::runs_remotely;
use topics_server_tasks::pure::board_contract::{clamp_global_cap, is_ci_evidence_check};

pub(super) struct Rules;

impl CapacityRules for Rules {
    fn machine_budget(&self, sample: &BudgetSample, share: f64) -> MachineBudget {
        let budget = machine_budget(
            &MachineBudgetSample {
                cores: sample.cores,
                total_mem_gb: sample.total_mem_gb,
                our_core_units: sample.our_core_units,
                other_core_units: sample.other_core_units,
                our_mem_gb: sample.our_mem_gb,
                available_mem_gb: sample.available_mem_gb,
                running: sample.running,
                reserved_core_units: None,
                reserved_mem_gb: None,
            },
            share,
        );
        MachineBudget {
            cpu_core_units: budget.cpu_core_units,
            usable_core_units: budget.usable_core_units,
            free_quota_mem_gb: budget.free_quota_mem_gb,
        }
    }

    fn agent_core_cost(&self, recent: &[f64]) -> f64 {
        estimated_agent_cost(recent)
    }

    fn agent_mem_cost(&self, recent: &[f64]) -> f64 {
        estimated_agent_mem_cost(recent)
    }

    fn clamp_global_cap(&self, max: f64) -> f64 {
        clamp_global_cap(max)
    }

    fn checks_mem_floor_gb(&self, written: Option<f64>) -> f64 {
        gate::checks_mem_floor_gb(written)
    }

    fn is_ci_evidence(&self, cmd: &str) -> bool {
        is_ci_evidence_check(cmd)
    }

    fn runs_remotely(&self, template: &str, cmd: &str) -> bool {
        runs_remotely(template, cmd)
    }

    fn format_memory_owners(&self, families: &[MemoryFamily]) -> Option<String> {
        let families: Vec<gate::MemoryFamily> =
            families.iter().map(|f| gate::MemoryFamily { name: f.name.clone(), gb: f.gb, procs: u64::from(f.procs) }).collect();
        gate::format_memory_owners(&families)
    }

    fn swap_used_mb(&self, out: &str) -> Option<f64> {
        parse_swap_used_mb(out)
    }

    fn swap_total_mb(&self, out: &str) -> Option<f64> {
        parse_swap_total_mb(out)
    }

    fn pressure_level(&self, out: &str) -> Option<f64> {
        gate::parse_pressure_level(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_rules_answer_as_their_owners_do() {
        let sample = BudgetSample {
            cores: 10.0,
            total_mem_gb: 64.0,
            our_core_units: 1.0,
            other_core_units: Some(2.0),
            our_mem_gb: 3.0,
            available_mem_gb: Some(20.0),
            running: 1.0,
        };
        let budget = Rules.machine_budget(&sample, 0.5);
        assert_eq!((budget.cpu_core_units, budget.usable_core_units, budget.free_quota_mem_gb), (5.0, 4.0, Some(10.0)));
        assert_eq!(Rules.agent_mem_cost(&[]), 4.0);
        assert_eq!(Rules.clamp_global_cap(999.0), 20.0);
        assert!(Rules.is_ci_evidence("github-ci:unit") && !Rules.is_ci_evidence("bun test"));
        assert_eq!(Rules.swap_used_mb("total = 4096.00M  used = 12.50M"), Some(12.5));
        assert_eq!(Rules.format_memory_owners(&[]), None);
    }
}
