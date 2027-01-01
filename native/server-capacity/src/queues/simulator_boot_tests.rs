use std::sync::{Arc, Mutex};

use crate::ports::HeavySlotMachine;
use crate::queues::heavy_slot::{HeavyPressure, HeavySlotAnswer, HeavySlotBroker, HEAVY_SLOT_DEFAULTS};
use crate::queues::simulator_boot::{parse_etime, parse_simulator_rows, SimulatorBootWatch, SimulatorRow, SimulatorSystem};

const AGENT: &str = "11111111-1111-1111-1111-111111111111";
const PERSON: &str = "22222222-2222-2222-2222-222222222222";

#[derive(Default)]
struct Table {
    rows: Vec<SimulatorRow>,
    lowered: Vec<i64>,
    clock: i64,
    lookup_ms: i64,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<Table>>);

impl SimulatorSystem for Fake {
    fn now_ms(&self) -> i64 {
        1_000 + self.0.lock().unwrap().clock
    }
    fn rows(&self) -> Option<Vec<SimulatorRow>> {
        Some(self.0.lock().unwrap().rows.clone())
    }
    fn udids_named(&self, name: &str) -> Vec<String> {
        let mut table = self.0.lock().unwrap();
        table.clock += table.lookup_ms;
        if name == "trial" { vec![AGENT.to_string()] } else { Vec::new() }
    }
    fn background(&self, pid: i64) {
        self.0.lock().unwrap().lowered.push(pid);
    }
}

struct Machine(Arc<SimulatorBootWatch<Fake>>);

impl HeavySlotMachine for Machine {
    fn now_ms(&self) -> i64 {
        self.0.system.now_ms()
    }
    fn pressure(&self) -> HeavyPressure {
        HeavyPressure::UNMEASURED
    }
    fn alive(&self, _pid: i64) -> bool {
        true
    }
    fn is_simulator_boot(&self, label: &str) -> bool {
        self.0.is_boot(label)
    }
    fn simulator_start(&self, id: &str, label: &str, placeless: bool) {
        self.0.start(id, label, placeless);
    }
    fn simulator_ended(&self, id: &str) {
        self.0.ended(id);
    }
    fn simulator_booting(&self, id: &str) -> bool {
        self.0.booting(id)
    }
}

fn row(pid: i64, ppid: i64, cpu_pct: f64, age_sec: i64, command: &str) -> SimulatorRow {
    SimulatorRow { pid, ppid, cpu_pct, age_sec, command: command.to_string() }
}

fn launchd_sim(pid: i64, udid: &str, age_sec: i64) -> SimulatorRow {
    row(pid, 1, 5.0, age_sec, &format!("launchd_sim /x/CoreSimulator/Devices/{udid}/data/var/run/launchd_bootstrap.plist"))
}

/// @covers KANBAN-164
/// KANBAN-164: one boot at a time, the agent's tree goes to the background and
/// the place outlives the command until the boot settles.
#[test]
fn a_boot_holds_its_place_until_settled_and_leaves_the_persons_simulator_alone() {
    let fake = Fake::default();
    let watch = Arc::new(SimulatorBootWatch::new(fake.clone()));
    let mut broker = HeavySlotBroker::new(Machine(Arc::clone(&watch)), HEAVY_SLOT_DEFAULTS);
    let boot = r#"simctl boot "trial": xcrun simctl boot trial"#;
    let HeavySlotAnswer::Granted { id, .. } = broker.request(boot, None, None) else { panic!("waited") };
    let HeavySlotAnswer::Waiting { reason, .. } = broker.request(boot, None, None) else { panic!("admitted") };
    assert_eq!(reason, "another simulator is booting");
    assert!(matches!(broker.request("cargo test", None, None), HeavySlotAnswer::Granted { .. }));

    fake.0.lock().unwrap().rows = vec![launchd_sim(10, AGENT, 0), row(11, 10, 300.0, 0, "SpringBoard"), launchd_sim(20, PERSON, 0), row(21, 20, 300.0, 0, "SpringBoard")];
    watch.tick();
    assert_eq!(fake.0.lock().unwrap().lowered, vec![10, 11]);
    assert!(broker.release(&id));
    assert!(broker.status().held.iter().any(|l| l.id == id));

    fake.0.lock().unwrap().rows[1].cpu_pct = 1.0;
    watch.tick();
    watch.tick();
    assert!(!broker.status().held.iter().any(|l| l.id == id));
}

#[test]
fn a_simulator_already_on_is_never_touched() {
    let fake = Fake::default();
    let watch = SimulatorBootWatch::new(fake.clone());
    fake.0.lock().unwrap().rows = vec![launchd_sim(10, AGENT, 600)];
    watch.start("h1", "xcrun simctl boot trial", false);
    watch.tick();
    assert!(fake.0.lock().unwrap().lowered.is_empty());
}

/// The command is over while a loaded Mac still looks its device up: the place is
/// held, and the simulator that shows meanwhile goes to the background.
#[test]
fn a_slow_lookup_does_not_let_a_simulator_through() {
    let fake = Fake::default();
    let watch = SimulatorBootWatch::new(fake.clone());
    watch.start("h1", "xcrun simctl boot trial", false);
    watch.ended("h1");
    fake.0.lock().unwrap().lookup_ms = 20_000;
    watch.tick();
    assert!(watch.booting("h1"));
    fake.0.lock().unwrap().rows = vec![launchd_sim(10, AGENT, 5)];
    watch.tick();
    assert_eq!(fake.0.lock().unwrap().lowered, vec![10]);
}

/// A boot that never shows a simulator frees its place.
#[test]
fn a_boot_that_shows_nothing_is_given_up_on() {
    let fake = Fake::default();
    let watch = SimulatorBootWatch::new(fake.clone());
    watch.start("h1", "xcrun simctl boot trial", false);
    watch.ended("h1");
    watch.tick();
    assert!(watch.booting("h1"));
    fake.0.lock().unwrap().clock = 11_000;
    watch.tick();
    assert!(!watch.booting("h1"));
}

#[test]
fn ps_lines_are_read_with_their_age() {
    assert_eq!(parse_etime("1-02:03:04"), 93_784);
    assert_eq!(parse_simulator_rows("  12     1  3.5    01:05 launchd_sim /a b\nnoise\n"), vec![row(12, 1, 3.5, 65, "launchd_sim /a b")]);
}
