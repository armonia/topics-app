//! The two floors under the board: disk and memory.
//!
//! The first one that bites writes the sentence. A full disk goes first because
//! it breaks (the database cannot write), short memory only slows down. The
//! memory floor reads the lowest value of a window, never one reading.

use serde::Serialize;

use super::num;
use crate::ports::{CapacityRules, HeldMemory, MemoryFamily, PortError, PressureCause, AGENT_COST_FLOOR_MEM_GB, MEM_WINDOW_MS};

/// GB kept free when each agent is a process of its own.
pub const DISPATCH_MEM_FLOOR_GB: f64 = 12.0;
/// GB kept free when the agents live inside the server.
pub const DISPATCH_MEM_FLOOR_NATIVE_GB: f64 = 6.0;

/// What the dispatcher knows and the reading cannot say yet.
#[derive(Clone, Debug, PartialEq)]
pub struct MemoryFloorHold {
    pub card_gb: f64,
    /// Kept for the local turns that just started.
    pub reserved_gb: f64,
    pub reserved_cards: f64,
    /// Is any of our work going to spend memory here that is not in the reading?
    pub spending_here: bool,
    /// Is any of our work alive here? With none, one card passes under the floor.
    pub our_work_running: bool,
    /// Replaces the floor for a caller that is not a card.
    pub floor_gb: Option<f64>,
}

impl Default for MemoryFloorHold {
    fn default() -> Self {
        Self { card_gb: AGENT_COST_FLOOR_MEM_GB, reserved_gb: 0.0, reserved_cards: 0.0, spending_here: false, our_work_running: false, floor_gb: None }
    }
}

/// Which floor wrote the sentence: it cannot be told from the words.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceFloorKind {
    Disk,
    Memory,
    MemoryWarmup,
    MemoryPressure,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceFloorVerdict {
    /// The sentence for the card, `None` when nothing holds.
    pub reason: Option<String>,
    pub kind: Option<ResourceFloorKind>,
    /// The memory floor would have held and let one card through.
    pub memory_first_card_exempt: bool,
    /// The memory line of the next local admission, when measurable.
    #[serde(rename = "startGB", skip_serializing_if = "Option::is_none")]
    pub start_gb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_pressure: Option<PressureCause>,
    /// What Topics' own Trash holds, only on a disk verdict: the page offers the way there.
    #[serde(rename = "removedFoldersGB", skip_serializing_if = "Option::is_none")]
    pub removed_folders_gb: Option<f64>,
}

/// Below this the removed folders free nothing worth a sentence.
const REMOVED_FOLDERS_WORTH_SAYING_GB: f64 = 0.1;

impl ResourceFloorVerdict {
    /// Adds to a disk verdict what the removed folders take, and where they are.
    pub(super) fn with_removed_folders(mut self, gb: f64) -> Self {
        if gb >= REMOVED_FOLDERS_WORTH_SAYING_GB {
            self.reason = self.reason.map(|reason| {
                format!(
                    "{reason} Le cartelle tolte occupano {} GB: le trovi in Impostazioni › Copie di lavoro, alla voce «Cartelle tolte».", // allow-italian: the sentence shown on the card
                    num::fixed(gb, 1)
                )
            });
            self.removed_folders_gb = Some(gb);
        }
        self
    }
}

/// The readings of one verdict.
pub struct FloorReadings<'a> {
    pub free_disk_gb: Option<f64>,
    pub disk_floor_gb: f64,
    /// A probe that failed reads as not measurable: it never blocks.
    pub memory: Result<HeldMemory, PortError>,
    pub agents_are_processes: bool,
    /// The apps outside Topics that hold the memory.
    pub foreign: &'a [MemoryFamily],
}

pub fn dispatch_resource_verdict(readings: FloorReadings<'_>, hold: &MemoryFloorHold, rules: &dyn CapacityRules) -> ResourceFloorVerdict {
    let gb = |n: f64| num::fixed(n, 1);
    let disk_floor = readings.disk_floor_gb;
    if let Some(free) = readings.free_disk_gb.filter(|free| *free < disk_floor) {
        return ResourceFloorVerdict {
            reason: Some(format!(
                "Disco quasi pieno: {} GB liberi, sotto il pavimento di {} GB. \
                 Ogni agente apre una worktree (~0,9 GB), e un disco pieno fa fallire le scritture del DB. \
                 Riprendo appena si libera spazio: niente è andato perso.", // allow-italian: the sentence shown on the card
                gb(free),
                num::text(disk_floor)
            )),
            kind: Some(ResourceFloorKind::Disk),
            ..Default::default()
        };
    }
    let Ok(memory) = readings.memory else { return ResourceFloorVerdict::default() };
    if !memory.measurable {
        return ResourceFloorVerdict::default();
    }
    let processes = readings.agents_are_processes;
    let floor = hold.floor_gb.unwrap_or(if processes { DISPATCH_MEM_FLOOR_GB } else { DISPATCH_MEM_FLOOR_NATIVE_GB });
    let card = num::max(0.0, hold.card_gb);
    let reserved = num::max(0.0, hold.reserved_gb);
    let line = if hold.spending_here { floor + card + reserved } else { floor };
    let exempt = || ResourceFloorVerdict { memory_first_card_exempt: true, start_gb: Some(line), ..Default::default() };

    let Some(low) = memory.held_gb else {
        if !hold.our_work_running {
            return exempt();
        }
        let window = num::round(MEM_WINDOW_MS / 1000.0);
        let seconds = num::min(window, num::max(0.0, num::round(memory.covered_ms / 1000.0)));
        return ResourceFloorVerdict {
            reason: Some(format!(
                "Memoria: la sto misurando da {} s su {}, e non parto su una lettura sola. Niente è andato perso.", // allow-italian: the sentence shown on the card
                num::text(seconds),
                num::text(window)
            )),
            kind: Some(ResourceFloorKind::MemoryWarmup),
            start_gb: Some(line),
            ..Default::default()
        };
    };
    if low >= line {
        return ResourceFloorVerdict { start_gb: Some(line), ..Default::default() };
    }
    if !hold.our_work_running {
        return exempt();
    }

    let cards = num::max(0.0, hold.reserved_cards);
    let kept = if reserved > 0.0 {
        let whom = if cards == 1.0 { "l'agente al lavoro".to_string() } else { format!("i {} agenti al lavoro", num::text(cards)) }; // allow-italian: the sentence shown on the card
        format!(" (il pavimento, il prezzo di una card e {} GB tenuti per {whom})", gb(reserved)) // allow-italian: the sentence shown on the card
    } else {
        String::new()
    };
    let (low_gb, line_gb, floor_gb) = (gb(low), gb(line), num::text(floor));
    let head = if low < floor {
        format!("Memoria quasi finita: la lettura più bassa degli ultimi 2 minuti è {low_gb} GB, sotto il pavimento di {floor_gb} GB.") // allow-italian: the sentence shown on the card
    } else {
        format!("Memoria in risalita: la lettura più bassa degli ultimi 2 minuti è {low_gb} GB, sopra il pavimento di {floor_gb} GB ma sotto i {line_gb} GB che servono per una card in più{kept}.") // allow-italian: the sentence shown on the card
    };
    let cost = if processes {
        "Ogni agente costa ~240 MB fermo e fino a 420 MB al lavoro".to_string() // allow-italian: the sentence shown on the card
    } else {
        format!("Con il runtime nativo la sessione pesa 2,3 MB, ma una card nei suoi check si prezza {} GB", gb(card)) // allow-italian: the sentence shown on the card
    };
    let tail = format!("Parto quando la memoria resta sopra {line_gb} GB per 2 minuti di fila: una lettura sola sopra la riga non basta. Niente è andato perso."); // allow-italian: the sentence shown on the card
    let who = rules.format_memory_owners(readings.foreign).filter(|who| !who.is_empty()).map_or(String::new(), |who| format!(" {who}"));
    ResourceFloorVerdict {
        reason: Some(format!("{head} {cost}, e sotto questa riga la macchina va in swap. {tail}{who}")), // allow-italian: the sentence shown on the card
        kind: Some(ResourceFloorKind::Memory),
        start_gb: Some(line),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::Rules;
    use super::*;

    fn held(gb: f64) -> HeldMemory {
        HeldMemory { measurable: true, latest_gb: Some(gb), held_gb: Some(gb), covered_ms: 120_000.0 }
    }

    fn unmeasured() -> HeldMemory {
        HeldMemory { measurable: false, latest_gb: None, held_gb: None, covered_ms: 0.0 }
    }

    fn filling() -> HeldMemory {
        HeldMemory { measurable: true, latest_gb: Some(20.0), held_gb: None, covered_ms: 40_000.0 }
    }

    fn working() -> MemoryFloorHold {
        MemoryFloorHold { card_gb: 0.0, spending_here: true, our_work_running: true, ..Default::default() }
    }

    fn ask(disk: Option<f64>, memory: HeldMemory, processes: bool, hold: &MemoryFloorHold) -> ResourceFloorVerdict {
        ask_with(disk, memory, processes, hold, &[])
    }

    fn ask_with(disk: Option<f64>, memory: HeldMemory, processes: bool, hold: &MemoryFloorHold, foreign: &[MemoryFamily]) -> ResourceFloorVerdict {
        let readings = FloorReadings { free_disk_gb: disk, disk_floor_gb: 12.0, memory: Ok(memory), agents_are_processes: processes, foreign };
        dispatch_resource_verdict(readings, hold, &Rules)
    }

    fn said(verdict: &ResourceFloorVerdict) -> &str {
        verdict.reason.as_deref().unwrap_or("")
    }

    #[test]
    fn a_disk_under_the_floor_blocks_and_says_the_number() {
        let hold = MemoryFloorHold::default();
        let tight = ask(Some(3.5), held(20.0), true, &hold);
        assert_eq!(tight.kind, Some(ResourceFloorKind::Disk));
        assert!(said(&tight).contains("3.5 GB liberi, sotto il pavimento di 12 GB")); // allow-italian: the sentence under test
        assert!(ask(Some(12.0), held(20.0), true, &hold).reason.is_none());
        assert!(ask(Some(11.9), held(20.0), true, &hold).reason.is_some());
        assert!(ask(None, unmeasured(), true, &hold).reason.is_none());
    }

    #[test]
    fn the_disk_floor_is_a_setting() {
        let hold = MemoryFloorHold::default();
        let at = |floor| dispatch_resource_verdict(FloorReadings { free_disk_gb: Some(20.0), disk_floor_gb: floor, memory: Ok(held(20.0)), agents_are_processes: true, foreign: &[] }, &hold, &Rules);
        assert!(said(&at(30.0)).contains("sotto il pavimento di 30 GB")); // allow-italian: the sentence under test
        assert!(at(15.0).reason.is_none());
    }

    #[test]
    fn the_disk_speaks_before_the_memory_and_has_no_exemption() {
        for processes in [true, false] {
            let verdict = ask(Some(1.0), held(0.5), processes, &MemoryFloorHold::default());
            assert!(said(&verdict).starts_with("Disco quasi pieno")); // allow-italian: the sentence under test
            assert!(!verdict.memory_first_card_exempt);
        }
    }

    #[test]
    fn the_memory_floor_follows_the_runtime() {
        let cli = ask(Some(500.0), held(8.7), true, &working());
        assert!(said(&cli).contains("pavimento di 12 GB") && said(&cli).contains("240 MB")); // allow-italian: the sentence under test
        assert!(ask(Some(500.0), held(8.7), false, &working()).reason.is_none());
        assert!(ask(Some(500.0), held(6.01), false, &working()).reason.is_none());
        assert!(ask(Some(500.0), held(5.99), false, &working()).reason.is_some());
        let native = ask(Some(500.0), held(1.5), false, &MemoryFloorHold { card_gb: 5.2, ..working() });
        assert!(said(&native).contains("si prezza 5.2 GB") && !said(&native).contains("240 MB")); // allow-italian: the sentence under test
    }

    #[test]
    fn a_probe_that_fails_never_blocks() {
        let readings = FloorReadings { free_disk_gb: Some(500.0), disk_floor_gb: 12.0, memory: Err("no vm_stat".into()), agents_are_processes: true, foreign: &[] };
        assert_eq!(dispatch_resource_verdict(readings, &working(), &Rules), ResourceFloorVerdict::default());
        assert_eq!(ask(Some(500.0), unmeasured(), true, &working()), ResourceFloorVerdict::default());
    }

    #[test]
    fn with_none_of_our_work_one_card_passes_and_the_verdict_says_it() {
        let idle = MemoryFloorHold::default();
        for memory in [held(4.8), filling()] {
            let verdict = ask(Some(500.0), memory, false, &idle);
            assert_eq!((verdict.reason, verdict.kind, verdict.memory_first_card_exempt), (None, None, true));
        }
        assert!(!ask(Some(500.0), held(20.0), false, &idle).memory_first_card_exempt);
    }

    #[test]
    fn a_window_not_yet_full_holds_and_says_how_long_it_measured() {
        let verdict = ask(Some(500.0), filling(), false, &working());
        assert_eq!(verdict.kind, Some(ResourceFloorKind::MemoryWarmup));
        assert!(said(&verdict).contains("la sto misurando da 40 s su 120")); // allow-italian: the sentence under test
    }

    #[test]
    fn the_line_grows_with_the_price_and_the_memory_kept() {
        let spending = MemoryFloorHold { spending_here: true, our_work_running: true, ..Default::default() };
        let climbing = ask(Some(500.0), held(9.9), false, &spending);
        assert!(said(&climbing).contains("Memoria in risalita") && said(&climbing).contains("sotto i 10.0 GB che servono per una card in più.")); // allow-italian: the sentence under test
        assert!(ask(Some(500.0), held(10.0), false, &spending).reason.is_none());
        let one = MemoryFloorHold { reserved_gb: 4.0, reserved_cards: 1.0, ..spending.clone() };
        assert!(said(&ask(Some(500.0), held(13.9), false, &one)).contains("4.0 GB tenuti per l'agente al lavoro")); // allow-italian: the sentence under test
        assert!(ask(Some(500.0), held(14.0), false, &one).reason.is_none());
        let two = MemoryFloorHold { reserved_cards: 2.0, ..one };
        assert!(said(&ask(Some(500.0), held(8.0), false, &two)).contains("i 2 agenti al lavoro")); // allow-italian: the sentence under test
    }

    #[test]
    fn cards_parked_on_the_ci_remove_the_exemption_but_not_the_room() {
        let parked = MemoryFloorHold { our_work_running: true, ..Default::default() };
        for gb in [7.0, 8.0, 9.9] {
            assert_eq!(ask(Some(500.0), held(gb), false, &parked).reason, None);
        }
        let under = ask(Some(500.0), held(4.8), false, &parked);
        assert!(said(&under).contains("sotto il pavimento di 6 GB") && !under.memory_first_card_exempt); // allow-italian: the sentence under test
    }

    #[test]
    fn the_sentence_names_who_holds_the_memory_only_when_it_is_someone_else() {
        let who = [MemoryFamily { name: "Browser".into(), gb: 8.1, procs: 12 }, MemoryFamily { name: "next-server".into(), gb: 2.9, procs: 1 }];
        let verdict = ask_with(Some(500.0), held(4.1), false, &working(), &who);
        assert!(said(&verdict).ends_with("Fuori da Topics la memoria la tengono: Browser 8.1 GB, next-server 2.9 GB.")); // allow-italian: the sentence under test
        assert!(!said(&ask(Some(500.0), held(4.1), false, &working())).contains("Fuori da Topics")); // allow-italian: the sentence under test
        assert!(!said(&ask_with(Some(1.0), held(4.1), false, &working(), &who)).contains("Fuori da Topics")); // allow-italian: the sentence under test
    }

    #[test]
    fn a_caller_that_is_not_a_card_brings_its_own_floor() {
        let child = MemoryFloorHold { floor_gb: Some(1.5), card_gb: 0.5, ..working() };
        assert!(ask(Some(500.0), held(2.0), false, &child).reason.is_none());
        assert!(ask(Some(500.0), held(1.9), false, &child).reason.is_some());
    }
}
