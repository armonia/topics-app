//! A terminal no window shows is parked at the second sighting. The real rule
//! behind the real runner: a round that parks by mistake stops somebody's work.

use std::collections::HashSet;
use std::sync::Mutex;

use topics_server_fleet::api::nodes::{format_orphan_park_plan, plan_orphan_park};
use topics_server_fleet::api::processes::OrphanCensusRunner;
use topics_server_fleet::ports::processes::{Census, OrphanScan, OrphanScanInput, ParkPlan};

/// What a round sees: the orphans, and how many layout rows it could read.
#[derive(Default)]
struct Rounds {
    now: Mutex<(Vec<String>, usize)>,
    parked: Mutex<Vec<String>>,
    log: Mutex<Vec<String>>,
}

impl Census for &Rounds {
    fn sessions(&self) -> Vec<(String, bool, bool)> {
        self.now.lock().unwrap().0.iter().map(|id| (id.clone(), false, false)).collect()
    }
    fn ui_state_values(&self) -> Vec<String> {
        vec!["{}".into(); self.now.lock().unwrap().1]
    }
    fn referenced_session_ids(&self, _: &str) -> HashSet<String> {
        HashSet::new()
    }
    fn scan(&self, input: OrphanScanInput) -> OrphanScan {
        OrphanScan { examined: input.live_session_ids.len(), orphans: input.live_session_ids, spared_reasons: Vec::new() }
    }
    /// As the server wires it.
    fn plan_park(&self, now: &[String], before: &HashSet<String>, rows: usize, enabled: bool) -> ParkPlan {
        let plan = plan_orphan_park(now, before, rows as i64, enabled);
        let line = Some(format_orphan_park_plan(&plan));
        ParkPlan { park: plan.park, remember: plan.remember, line }
    }
    fn park(&self, ids: &[String]) {
        self.parked.lock().unwrap().extend_from_slice(ids);
    }
    fn log(&self, line: &str) {
        self.log.lock().unwrap().push(line.into());
    }
}

/// Runs the rounds; what the last one parked, and what it said.
fn after(enabled: bool, rounds: &[(&[&str], usize)]) -> (Vec<String>, String) {
    let world = Rounds::default();
    let mut runner = OrphanCensusRunner::new(&world, enabled);
    for (i, (orphans, rows)) in rounds.iter().enumerate() {
        *world.now.lock().unwrap() = (orphans.iter().map(|id| id.to_string()).collect(), *rows);
        world.parked.lock().unwrap().clear();
        runner.run_once();
        assert!(i > 0 || world.parked.lock().unwrap().is_empty(), "parked at the first sighting");
    }
    let parked = world.parked.lock().unwrap().clone();
    let said = world.log.lock().unwrap().last().cloned().unwrap();
    (parked, said)
}

/// @covers RETIRE-09
/// @covers RETIRE-05
#[test]
fn orphan_terminals_are_parked_at_the_second_sighting_in_a_row() {
    let (parked, said) = after(true, &[(&["terminal-1"], 5)]);
    assert!(parked.is_empty() && said.contains("1 in attesa della seconda conferma"), "{said}"); // allow-italian: the log line
    // Only the one seen twice, and the line names it.
    let (parked, said) = after(true, &[(&["terminal-1"], 5), (&["terminal-1", "new-one"], 5)]);
    assert_eq!(parked, ["terminal-1"]);
    assert!(said.contains("parcheggio 1: terminal"), "{said}"); // allow-italian: the log line
    // Shown again in between: the count starts over.
    assert!(after(true, &[(&["terminal-1"], 5), (&[], 5), (&["terminal-1"], 5)]).0.is_empty());
}

/// @covers RETIRE-09
/// @covers RETIRE-05
#[test]
fn orphan_terminals_are_left_alone_when_nothing_was_read_or_the_switch_is_off() {
    // No layout row read is "did not look", for any number of rounds.
    let (parked, said) = after(true, &[(&["terminal-1"], 5), (&["terminal-1"], 0)]);
    assert!(parked.is_empty() && said.contains("nessuna riga di ui_state letta"), "{said}"); // allow-italian: the log line
    // Nor does a blind round count as a sighting for the next one.
    assert!(after(true, &[(&["terminal-1"], 0), (&["terminal-1"], 5)]).0.is_empty());
    let (parked, said) = after(false, &[(&["terminal-1"], 5), (&["terminal-1"], 5)]);
    assert!(parked.is_empty() && said.contains("TOPICS_ORPHAN_PARK"), "{said}");
}
