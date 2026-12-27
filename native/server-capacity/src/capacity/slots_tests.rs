use super::super::testing::{Machine, Rules};
use super::*;
use crate::ports::CheckRun;

const EPS: f64 = 1e-9;

fn on_12(ours: f64, running: f64) -> FleetSlots {
    fleet_slot_budget(12.0, ours, running, None)
}

fn fleet(core_units: f64, other: f64, at: Option<f64>) -> FleetReading {
    FleetReading { core_units, scripts_core_units: 0.0, other_core_units: Some(other), other_by_project: vec![], mem_gb: 0.0, at }
}

fn machine(cores: f64, gb: f64) -> Machine {
    Machine { platform: "darwin", cores, total_mem_bytes: gb * 1e9, cpu: Some(Ok(10.0)), ..Machine::default() }
}

fn meter(machine: Machine) -> CapacityMeter {
    let meter = CapacityMeter::new(Arc::new(machine), Arc::new(Rules));
    meter.set_available_mem_reader(Some(Box::new(|| Ok(Some(20.0)))));
    meter
}

fn measured(cores: f64, reading: FleetReading) -> CapacityMeter {
    meter(Machine { fleet: Mutex::new(Some(Ok(reading))), ..machine(cores, 34.0) })
}

fn resources(share: f64) -> BudgetKnob {
    BudgetKnob { share, resources: true, ..Default::default() }
}

#[test]
fn the_live_brake_is_a_credit() {
    assert_eq!(on_12(0.0, 0.0), FleetSlots { slots: 6.0, budget_cores: 6.0, free_cores: 6.0 });
    for n in [1.0, 2.0, 3.0] {
        assert_eq!(on_12(n, n).slots, 6.0);
    }
    assert_eq!((on_12(0.75, 0.0).slots, on_12(0.75, 0.0).free_cores), (5.0, 5.25));
    assert_eq!(on_12(5.0, 2.0).slots, 3.0);
    assert_eq!(on_12(6.0, 3.0).slots, 3.0);
    for (ours, running) in [(12.0, 1.0), (6.0, 1.0), (99.0, 0.0), (1e6, -3.0)] {
        assert_eq!(on_12(ours, running).slots, 2.0);
    }
    assert_eq!(on_12(-5.0, 0.0).free_cores, 6.0);
}

#[test]
fn the_share_is_of_what_the_others_leave_free() {
    let shared = fleet_slot_budget(12.0, 0.0, 0.0, Some(8.0));
    assert_eq!((shared.budget_cores, shared.slots), (2.0, 2.0));
    let full = fleet_slot_budget(12.0, 0.0, 0.0, Some(12.0));
    assert_eq!((full.budget_cores, full.slots), (1.0, 2.0));
}

#[test]
fn the_median_smooths_a_spike_but_not_a_load_that_lasts() {
    let mut other = OtherLoad::default();
    let readings = [1.0, 1.0, 1.0, 11.0, 1.0, 9.0, 9.0, 9.0];
    let held: Vec<f64> = readings.iter().enumerate().map(|(i, r)| other.smooth(Some(*r), i as f64 * 10_000.0, None).unwrap()).collect();
    assert_eq!(held, [1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 9.0, 9.0]);
    assert_eq!(other.smooth(None, 80_000.0, None), None);
    assert_eq!(other.smooth(Some(f64::NAN), 80_000.0, None), None);
    assert_eq!(other.samples.len(), 5);
}

#[test]
fn it_widens_only_when_the_whole_window_is_under() {
    let mut other = OtherLoad::default();
    for i in 0..5 {
        other.smooth(Some(9.0), f64::from(i) * 10_000.0, None);
    }
    for i in 5..9 {
        assert_eq!(other.smooth(Some(1.0), f64::from(i) * 10_000.0, None), Some(9.0));
    }
    assert_eq!(other.smooth(Some(1.0), 90_000.0, None), Some(1.0));
}

#[test]
fn an_alternating_burst_moves_the_budget_once() {
    let mut other = OtherLoad::default();
    let usable: Vec<f64> = (0..12)
        .map(|i| {
            let units = other.smooth(Some(if i % 2 == 1 { 11.0 } else { 1.0 }), f64::from(i) * 10_000.0, None);
            let sample = BudgetSample { cores: 12.0, total_mem_gb: 32.0, our_core_units: 0.0, other_core_units: units, our_mem_gb: 0.0, available_mem_gb: Some(16.0), running: 0.0 };
            Rules.machine_budget(&sample, 0.8).usable_core_units
        })
        .collect();
    assert_eq!(usable.windows(2).filter(|w| (w[0] - w[1]).abs() > EPS).count(), 1);
}

#[test]
fn the_window_is_time_and_the_same_reading_counts_once() {
    let mut other = OtherLoad::default();
    other.smooth(Some(1.0), 0.0, None);
    for _ in 0..3 {
        other.smooth(Some(9.0), 80_000.0, None);
    }
    assert_eq!(other.samples.len(), 3);
    let mut stamped = OtherLoad::default();
    stamped.smooth(Some(1.0), 0.0, Some(7.0));
    assert_eq!(stamped.smooth(Some(9.0), 10.0, Some(7.0)), Some(1.0));
    assert_eq!(stamped.samples.len(), 1);
}

#[test]
fn the_structural_number_follows_cores_memory_and_runtime() {
    assert_eq!(structural_dispatch_capacity(&machine(12.0, 34.0), true), 4.0);
    assert_eq!(structural_dispatch_capacity(&machine(12.0, 8.0), true), 2.0);
    assert_eq!(structural_dispatch_capacity(&machine(12.0, 8.0), false), 4.0);
    assert_eq!(structural_dispatch_capacity(&machine(64.0, 1.0), true), 1.0);
}

#[test]
fn a_machine_busy_with_other_work_keeps_the_structural_cap() {
    let got = measured(12.0, fleet(0.1, 0.0, None)).compute(0.0, true, &BudgetKnob::default());
    assert_eq!((got.recommended, got.ours_cores), (4.0, Some(0.1)));
    assert_eq!(got.reason, "12 core → base 4; gli agent tengono 0.1 core sui 6 di quota"); // allow-italian: the line under test
    assert_eq!(measured(12.0, fleet(0.0, 0.0, None)).compute(99.0, true, &BudgetKnob::default()).recommended, 4.0);
}

#[test]
fn our_own_load_lowers_the_cap_and_the_line_says_why() {
    let got = measured(12.0, fleet(48.0, 0.0, None)).compute(1.0, true, &BudgetKnob::default());
    assert_eq!(got.recommended, 2.0);
    assert_eq!(got.reason, "12 core → base 4, ridotto a 2: gli agent tengono 48.0 core sui 6 di quota"); // allow-italian: the line under test
}

#[test]
fn without_a_fleet_the_load_average_decides() {
    for broken in [None, Some(Err("no ps".to_string()))] {
        let got = meter(Machine { load1: 11.0, fleet: Mutex::new(broken), ..machine(12.0, 8.0) }).compute(0.0, true, &BudgetKnob::default());
        assert_eq!((got.recommended, got.ours_cores, got.used_core_units, got.budget_cores), (1.0, None, None, 6.0));
        assert_eq!(got.reason, "12 core → base 4, limitato dalla RAM (8GB → 2), ridotto per carico (load 11.0)"); // allow-italian: the line under test
    }
}

#[test]
fn by_resources_every_term_enters_the_recommendation() {
    let ask = |running: f64, ours: f64, other: f64, share: f64, price: f64| {
        let machine = Machine { fleet: Mutex::new(Some(Ok(fleet(ours, other, Some(1.0))))), session_cores: vec![price], ..machine(12.0, 34.0) };
        meter(machine).compute(running, true, &resources(share))
    };
    let crowded = ask(3.0, 0.0, 12.0, 0.95, 0.5);
    assert_eq!((crowded.usable_core_units, crowded.recommended), (0.0, 3.0));
    assert!(crowded.budget_core_units > 0.0);
    assert_eq!(ask(3.0, 0.0, 0.0, 0.1, 4.0).recommended, 3.0);
    assert_eq!(ask(2.0, 11.4, 0.0, 0.95, 0.5).recommended, 2.0);
    assert_eq!(ask(20.0, 0.0, 0.0, 0.95, 0.5).recommended, 8.0);
    let open = ask(0.0, 0.0, 0.0, 0.95, 4.0);
    assert_eq!((open.recommended, open.budget_cores), (2.0, open.budget_core_units));
    assert!(open.reason.ends_with("core sui 11.4 utilizzabili")); // allow-italian: the line under test
}

#[test]
fn the_wire_carries_prices_quota_frozen_and_queue() {
    let machine = Machine {
        fleet: Mutex::new(Some(Ok(FleetReading {
            other_by_project: vec![ProjectLoad { project_path: "/p".into(), process_count: 2.0, memory_mb: 10.0, core_units: 1.26 }],
            ..fleet(0.2, 0.0, None)
        }))),
        card_peaks: vec![5.0],
        runs: vec![CheckRun { task_id: Some("peak-2".into()), queued: true }],
        ..machine(12.0, 34.0)
    };
    let meter = meter(machine);
    meter.set_available_mem_reader(Some(Box::new(|| Ok(Some(0.3)))));
    let got = meter.compute(4.0, false, &BudgetKnob { share: 0.8, frozen: 1.0, swap_frozen: 2.0, resources: false });
    assert_eq!((got.agent_cost_mem_gb, got.free_quota_mem_gb, got.frozen), (5.0, Some(0.2), 3.0));
    assert_eq!((got.other_by_project[0].core_units, got.check_queue.waiting_mem_mb), (1.3, 2048.0));
    let keys: Vec<String> = serde_json::to_value(&got).unwrap().as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys[12], "otherByProject");
    assert_eq!(keys[keys.len() - 4..], ["machineCpuPct", "machineMemPct", "reason", "running"]);
}

#[test]
fn the_plugged_sample_wins_and_a_failed_one_is_not_measured() {
    let meter = meter(Machine { vm_stat: Some("page size of 1000000 bytes Pages free: 9. Pages speculative: 0. Pages purgeable: 0. File-backed pages: 0.".into()), ..machine(12.0, 34.0) });
    let read = |meter: &CapacityMeter| meter.compute(0.0, true, &BudgetKnob::default()).available_mem_gb;
    assert_eq!(read(&meter), Some(20.0));
    for mute in [Ok(None), Err("gone".to_string())] {
        meter.set_available_mem_reader(Some(Box::new(move || mute.clone())));
        assert_eq!(read(&meter), None);
    }
    meter.set_available_mem_reader(None);
    assert_eq!(meter.available_mem_gb(), Some(0.009));
}

#[test]
fn the_two_percentages_of_the_machine() {
    assert_eq!(machine_percents(None, Some(8.0), 12.0, 32.0, |_| Ok(Some(41.0))), MachineShares { machine_cpu_pct: Some(41.0), machine_mem_pct: Some(75.0) });
    assert_eq!(machine_percents(None, None, 12.0, 32.0, |_| Err("x".into())), MachineShares { machine_cpu_pct: None, machine_mem_pct: None });
    let busy = FleetReading { scripts_core_units: 2.0, ..fleet(1.0, 3.0, None) };
    assert_eq!(machine_percents(Some(&busy), None, 12.0, 32.0, Ok).machine_cpu_pct, Some(50.0));
    assert_eq!(meter(machine(12.0, 40.0)).machine_shares(), MachineShares { machine_cpu_pct: Some(10.0), machine_mem_pct: Some(50.0) });
}

#[test]
fn the_governor_reads_the_cpu_stamped_with_its_reading() {
    let ours = FleetReading { scripts_core_units: 1.5, ..fleet(1.0, 2.0, Some(42.0)) };
    let got = meter(machine(12.0, 34.0)).governor_read(&ours, 0.5, Some(9.0), 12.0, 34.0, 1.0);
    assert_eq!(got, GovernorReading { used: 2.5, budget: 5.0, at: Some(42.0) });
}
