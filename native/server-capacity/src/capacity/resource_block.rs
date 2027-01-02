//! The floors and the macOS pressure gate as one answer for the round.

use super::floor::{dispatch_resource_verdict, FloorReadings, MemoryFloorHold, ResourceFloorKind, ResourceFloorVerdict};
use crate::ports::{CapacityRules, ResourceBlockSource};

/// A full disk speaks first. The pressure gate comes before the memory floor and
/// has no first-card exemption: there the kernel itself says memory is short.
pub fn dispatch_resource_block(source: &dyn ResourceBlockSource, rules: &dyn CapacityRules, hold: &MemoryFloorHold) -> ResourceFloorVerdict {
    let foreign = source.memory_owners();
    let readings = FloorReadings {
        free_disk_gb: source.free_disk_gb(&source.worktrees_path()),
        disk_floor_gb: source.disk_floor_gb(),
        memory: source.held_memory(),
        agents_are_processes: source.is_cli_runtime(),
        foreign: &foreign,
    };
    let verdict = dispatch_resource_verdict(readings, hold, rules);
    if verdict.kind == Some(ResourceFloorKind::Disk) {
        return verdict.with_removed_folders(source.removed_folders_gb());
    }
    match source.memory_pressure() {
        Ok(Some(pressure)) => ResourceFloorVerdict {
            reason: Some(pressure.reason),
            kind: Some(ResourceFloorKind::MemoryPressure),
            memory_first_card_exempt: false,
            start_gb: verdict.start_gb,
            memory_pressure: Some(pressure.cause),
            removed_folders_gb: None,
        },
        _ => verdict,
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::Rules;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::ports::{HeldMemory, PortError, PressureCause, PressureVerdict};

    struct Round {
        disk: f64,
        held: f64,
        pressure: Result<Option<PressureVerdict>, PortError>,
        removed: f64,
        removed_asked: AtomicUsize,
    }

    impl ResourceBlockSource for Round {
        fn worktrees_path(&self) -> String {
            "/w".into()
        }
        fn held_memory(&self) -> Result<HeldMemory, PortError> {
            Ok(HeldMemory { measurable: true, latest_gb: Some(self.held), held_gb: Some(self.held), covered_ms: 130_000.0 })
        }
        fn is_cli_runtime(&self) -> bool {
            true
        }
        fn free_disk_gb(&self, _path: &str) -> Option<f64> {
            Some(self.disk)
        }
        fn disk_floor_gb(&self) -> f64 {
            12.0
        }
        fn memory_pressure(&self) -> Result<Option<PressureVerdict>, PortError> {
            self.pressure.clone()
        }
        fn removed_folders_gb(&self) -> f64 {
            self.removed_asked.fetch_add(1, Ordering::Relaxed);
            self.removed
        }
    }

    #[test]
    fn the_pressure_gate_closes_even_for_the_first_card() {
        let closed = Ok(Some(PressureVerdict { cause: PressureCause::Swap, reason: "swap".into() }));
        let ask = |disk, held, pressure| {
            let round = Round { disk, held, pressure, removed: 0.0, removed_asked: AtomicUsize::new(0) };
            dispatch_resource_block(&round, &Rules, &MemoryFloorHold::default())
        };
        let verdict = ask(500.0, 4.0, closed.clone());
        assert_eq!((verdict.kind, verdict.memory_pressure, verdict.start_gb), (Some(ResourceFloorKind::MemoryPressure), Some(PressureCause::Swap), Some(12.0)));
        assert!(!verdict.memory_first_card_exempt);
        assert_eq!(ask(1.0, 20.0, closed).kind, Some(ResourceFloorKind::Disk));
        assert_eq!(ask(500.0, 20.0, Ok(None)).reason, None);
        assert!(ask(500.0, 4.0, Err("no sample".into())).memory_first_card_exempt);
    }

    /// @covers KANBAN-FULL-DISK-01
    #[test]
    fn a_short_disk_says_what_the_removed_folders_take() {
        let ask = |disk, removed| {
            let round = Round { disk, held: 20.0, pressure: Ok(None), removed, removed_asked: AtomicUsize::new(0) };
            let verdict = dispatch_resource_block(&round, &Rules, &MemoryFloorHold::default());
            (verdict, round.removed_asked.load(Ordering::Relaxed))
        };
        let plain = "Disco quasi pieno: 3.5 GB liberi, sotto il pavimento di 12 GB. Ogni agente apre una worktree (~0,9 GB), e un disco pieno fa fallire le scritture del DB. Riprendo appena si libera spazio: niente è andato perso."; // allow-italian: the sentence under test
        let told = format!("{plain} Le cartelle tolte occupano 4.2 GB: le trovi in Impostazioni › Copie di lavoro, alla voce «Cartelle tolte»."); // allow-italian: the sentence under test

        let (full, _) = ask(3.5, 4.2);
        assert_eq!((full.reason, full.removed_folders_gb), (Some(told), Some(4.2)));
        for nothing in [0.0, 0.09] {
            let (bare, _) = ask(3.5, nothing);
            assert_eq!((bare.reason.as_deref(), bare.removed_folders_gb), (Some(plain), None));
        }
        let (roomy, asked) = ask(500.0, 4.2);
        assert_eq!((roomy.reason, roomy.removed_folders_gb, asked), (None, None, 0));
    }
}
