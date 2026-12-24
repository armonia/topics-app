//! `services/orphan-census.ts`: count the sessions no interface shows, then
//! let the park rule decide.

use std::collections::HashSet;

use crate::ports::processes::{Census, OrphanScan, OrphanScanInput};

/// `censusOnce`: looks and reports. The second value is how many `ui_state` rows
/// were read: zero means "not looked", not "nobody shows them".
pub fn census_once(ports: &impl Census) -> (OrphanScan, usize) {
    let sessions = ports.sessions();
    let values = ports.ui_state_values();
    let referenced_ids: HashSet<String> = values.iter().flat_map(|v| ports.referenced_session_ids(v)).collect();
    let scan = ports.scan(OrphanScanInput {
        live_session_ids: sessions.iter().map(|s| s.0.clone()).collect(),
        referenced_ids,
        attached_ids: sessions.iter().filter(|s| s.1).map(|s| s.0.clone()).collect(),
        sub_agent_ids: sessions.iter().filter(|s| s.2).map(|s| s.0.clone()).collect(),
    });
    (scan, values.len())
}

/// `formatCensus` (the log line stays in Italian, as Bun writes it).
pub fn format_census(scan: &OrphanScan, ui_state_rows: usize) -> String {
    let spared = scan.spared_reasons.iter().map(|(why, n)| format!("{n} {why}")).collect::<Vec<_>>().join(", ");
    let mut line = format!("[orphan-census] {} sessioni esaminate su {ui_state_rows} righe di ui_state, {} candidate al parcheggio", scan.examined, scan.orphans.len());
    if !scan.orphans.is_empty() {
        line.push_str(&format!(" → {}", scan.orphans.join(", ")));
    }
    if !spared.is_empty() {
        line.push_str(&format!(" · risparmiate: {spared}"));
    }
    line
}

/// `createOrphanCensusRunner`: census, decide, park. Call [`Self::run_once`] per round.
pub struct Runner<C: Census> {
    pub ports: C,
    /// `TOPICS_ORPHAN_PARK`.
    pub enabled: bool,
    /// The orphans of the previous round: the rule's second sighting.
    before: HashSet<String>,
}

impl<C: Census> Runner<C> {
    pub fn new(ports: C, enabled: bool) -> Self {
        Self { ports, enabled, before: HashSet::new() }
    }

    pub fn run_once(&mut self) {
        let (scan, rows) = census_once(&self.ports);
        self.ports.log(&format_census(&scan, rows));
        let plan = self.ports.plan_park(&scan.orphans, &self.before, rows, self.enabled);
        self.before = plan.remember.into_iter().collect();
        if let Some(line) = &plan.line {
            self.ports.log(line);
        }
        if !plan.park.is_empty() {
            self.ports.park(&plan.park);
        }
    }
}
