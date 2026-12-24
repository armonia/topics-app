use std::sync::{Arc, Mutex};

use super::*;
use crate::ports::PortError;

const B: &str = "board";
const HOUR: f64 = 3_600_000.0;
const START: f64 = 1_793_091_600_000.0;

#[derive(Default)]
struct Shared {
    now: Mutex<f64>,
    checks: Mutex<HashMap<String, f64>>,
    live: Mutex<HashMap<String, f64>>,
    /// Session peaks ready only from this many readings.
    live_readings: u32,
    warned: Mutex<Vec<String>>,
}

struct Source(Arc<Shared>);

impl CardWeightSource for Source {
    fn now_ms(&self) -> f64 {
        *self.0.now.lock().unwrap()
    }
    fn check_peak_gb(&self, id: &str) -> Result<Option<f64>, PortError> {
        Ok(self.0.checks.lock().unwrap().get(id).copied())
    }
    fn live_peak_gb(&self, id: &str, min: u32) -> Result<Option<f64>, PortError> {
        Ok(self.0.live.lock().unwrap().get(id).copied().filter(|_| self.0.live_readings >= min))
    }
    fn warn(&self, message: &str, _error: &str) {
        self.0.warned.lock().unwrap().push(message.to_string());
    }
}

#[derive(Default)]
struct Saved {
    text: Option<String>,
    writes: Mutex<Vec<String>>,
    refuses: bool,
}

struct Store(Arc<Saved>);

impl CardWeightStore for Store {
    fn load(&self) -> Option<String> {
        self.0.text.clone()
    }
    fn save(&self, text: &str) -> std::io::Result<()> {
        if self.0.refuses {
            return Err(std::io::Error::other("disk full"));
        }
        self.0.writes.lock().unwrap().push(text.to_string());
        Ok(())
    }
}

struct Bench {
    meter: CardWeightMeter,
    shared: Arc<Shared>,
    saved: Arc<Saved>,
}

fn bench_with(shared: Shared, saved: Saved) -> Bench {
    let (shared, saved) = (Arc::new(shared), Arc::new(saved));
    *shared.now.lock().unwrap() = START;
    let meter = CardWeightMeter::new(Box::new(Source(shared.clone())), Some(Box::new(Store(saved.clone()))));
    Bench { meter, shared, saved }
}

fn bench() -> Bench {
    bench_with(Shared::default(), Saved::default())
}

fn from_file(votes: &[Value]) -> Bench {
    from_file_with(Shared::default(), votes)
}

fn from_file_with(shared: Shared, votes: &[Value]) -> Bench {
    bench_with(shared, Saved { text: Some(serde_json::json!({ B: votes }).to_string()), ..Saved::default() })
}

fn vote(id: &str, gb: f64) -> Value {
    serde_json::json!({ "taskId": id, "gb": gb, "at": START })
}

impl Bench {
    fn wait(&self, ms: f64) {
        *self.shared.now.lock().unwrap() += ms;
    }
    fn idle(&mut self, gb: f64) {
        self.meter.sample(Some(gb), &[]);
    }
    fn turn(&mut self, id: &str, tree: f64, board: &str) {
        self.meter.sample(Some(tree), &[WeighedTurn { task_id: id.into(), project_id: board.into() }]);
    }
    fn card_on(&mut self, id: &str, tree: f64, board: &str) {
        self.turn(id, tree, board);
        self.meter.finish(id);
        self.wait(60_000.0);
    }
    fn cards(&mut self, ids: &[&str], tree: f64) {
        for id in ids {
            self.card_on(id, tree, B);
        }
    }
    fn price(&mut self) -> Option<f64> {
        self.meter.measured_gb(Some(B))
    }
    #[track_caller]
    fn costs(&mut self, expected: f64) {
        let price = self.price().expect("a price");
        assert!((price - expected).abs() < 1e-6, "{price} is not {expected}");
    }
}

#[test]
fn a_card_weighs_what_the_tree_grew_over_the_baseline() {
    let mut b = bench();
    b.idle(0.8);
    b.cards(&["a", "b"], 1.3);
    assert_eq!(b.price(), None);
    b.cards(&["c"], 1.3);
    b.costs(0.5);
}

#[test]
fn two_turns_split_the_growth_and_a_card_keeps_its_highest_reading() {
    let mut b = bench();
    b.idle(1.0);
    for pair in [["a", "b"], ["c", "d"]] {
        let turns = pair.map(|id| WeighedTurn { task_id: id.into(), project_id: B.into() });
        b.meter.sample(Some(2.2), &turns);
        pair.iter().for_each(|id| b.meter.finish(id));
    }
    b.costs(0.6);
    let mut b = bench();
    b.idle(1.0);
    for id in ["a", "b", "c"] {
        for tree in [1.2, 1.6, 1.3] {
            b.turn(id, tree, B);
        }
        b.meter.finish(id);
    }
    b.costs(0.6);
}

#[test]
fn a_check_peak_raises_the_vote_even_after_the_turn() {
    let mut b = bench();
    b.idle(1.0);
    b.cards(&["a", "b", "c"], 1.5);
    b.costs(0.5);
    b.shared.checks.lock().unwrap().extend([("a".into(), 4.3), ("b".into(), 4.3)]);
    b.costs(4.3);
}

#[test]
fn the_price_stays_between_the_floor_and_the_ceiling_of_the_list() {
    let mut b = bench();
    b.idle(1.0);
    b.cards(&["a", "b", "c"], 1.01);
    assert_eq!(b.price(), Some(MEASURED_WEIGHT_FLOOR_GB));
    for id in ["d", "e", "f"] {
        b.card_on(id, 20.0, "big");
    }
    assert_eq!(b.meter.measured_gb(Some("big")), Some(6.0));
}

#[test]
fn without_a_baseline_only_the_session_peak_votes_from_its_third_reading() {
    let mut b = bench();
    b.cards(&["a", "b", "c"], 1.5);
    assert_eq!(b.price(), None);
    let peaks = || Mutex::new(HashMap::from([("a".to_string(), 0.6), ("b".to_string(), 0.7), ("c".to_string(), 0.8), ("zero".to_string(), 0.0)]));
    let mut b = bench_with(Shared { live: peaks(), live_readings: 3, ..Shared::default() }, Saved::default());
    b.cards(&["a", "b", "c", "unread", "zero"], 3.0);
    b.costs(0.7);
    let mut b = bench_with(Shared { live: peaks(), live_readings: 2, ..Shared::default() }, Saved::default());
    b.cards(&["a", "b", "c"], 3.0);
    assert_eq!(b.price(), None);
}

#[test]
fn a_later_turn_without_a_baseline_keeps_the_reading_it_has() {
    let mut b = bench();
    b.idle(1.0);
    for id in ["a", "b", "c"] {
        b.turn(id, 3.0, B);
    }
    b.wait(7.0 * HOUR);
    b.cards(&["a", "b", "c"], 9.0);
    b.costs(2.0);
}

#[test]
fn the_baseline_is_the_median_of_the_last_five_idle_readings() {
    for (idle, tree, expected) in [(vec![2.0, 0.5, 1.0], 2.0, 1.0), (vec![0.5, 1.5], 1.9, 0.9), (vec![0.4, 1.0, 2.0, 3.0, 4.0, 5.0], 6.0, 3.0)] {
        let mut b = bench();
        idle.into_iter().for_each(|gb| b.idle(gb));
        b.cards(&["a", "b", "c"], tree);
        b.costs(expected);
    }
}

#[test]
fn an_idle_reading_is_good_for_six_hours_exactly() {
    for (late, priced) in [(0.0, true), (1.0, false)] {
        let mut b = bench();
        b.idle(1.0);
        b.wait(6.0 * HOUR + late);
        for id in ["a", "b", "c"] {
            b.turn(id, 2.0, B);
            b.meter.finish(id);
        }
        assert_eq!(b.price().is_some(), priced);
    }
}

#[test]
fn a_vote_counts_for_the_window_exactly_and_once_per_card() {
    let mut b = bench();
    b.idle(0.5);
    b.cards(&["a", "b", "c"], 1.5);
    *b.shared.now.lock().unwrap() = START + MEASURED_WEIGHT_WINDOW_MS;
    b.costs(1.0);
    b.wait(1.0);
    assert_eq!(b.price(), None);
    b.meter.finish("a");
    assert_eq!(b.price(), None);
    let mut b = bench();
    b.idle(0.5);
    b.cards(&["a", "a", "b"], 1.5);
    assert_eq!(b.price(), None);
}

#[test]
fn a_card_without_a_board_and_an_unreadable_tree_make_no_price() {
    let mut b = bench();
    b.idle(0.5);
    for id in ["a", "b", "c"] {
        b.card_on(id, 1.5, "");
    }
    assert_eq!((b.meter.measured_gb(Some("")), b.meter.measured_gb(None)), (None, None));
    let mut b = bench();
    b.idle(0.5);
    for tree in [None, Some(f64::NAN), Some(0.0), Some(-1.0)] {
        b.meter.sample(tree, &[WeighedTurn { task_id: "a".into(), project_id: B.into() }]);
    }
    b.meter.finish("a");
    assert!(b.saved.writes.lock().unwrap().is_empty());
}

#[test]
fn a_board_keeps_its_nine_newest_cards() {
    let mut b = bench();
    b.idle(0.5);
    b.cards(&["h1", "h2", "h3", "h4", "h5"], 5.5);
    b.cards(&["l1", "l2", "l3", "l4", "l5"], 1.5);
    b.costs(1.0);
}

#[test]
fn the_machine_weight_is_the_ninetieth_percentile_of_the_last_day() {
    let mut b = bench();
    b.idle(1.0);
    for i in 0..9 {
        assert_eq!(b.meter.machine_measured_gb().is_some(), i >= 5, "{i}");
        b.card_on(&format!("s{i}"), 1.5, &format!("b{}", i % 3));
    }
    b.card_on("big", 7.0, "b0");
    assert!((b.meter.machine_measured_gb().unwrap() - 1.05).abs() < 1e-6);
    b.wait(25.0 * HOUR);
    assert_eq!(b.meter.machine_measured_gb(), None);
}

#[test]
fn only_a_well_formed_saved_vote_counts() {
    let bad = [
        serde_json::json!(null),
        serde_json::json!({ "gb": 9, "at": START }),
        serde_json::json!({ "taskId": 7, "gb": 9, "at": START }),
        serde_json::json!({ "taskId": "no-gb", "at": START }),
        serde_json::json!({ "taskId": "text", "gb": "9", "at": START }),
        serde_json::json!({ "taskId": "negative", "gb": -1, "at": START }),
        serde_json::json!({ "taskId": "no-at", "gb": 9 }),
    ];
    for entry in bad {
        assert_eq!(from_file(&[vote("a", 2.0), vote("b", 2.0), entry.clone()]).price(), None);
        assert_eq!(from_file(&[vote("a", 2.0), vote("b", 2.0), vote("c", 2.0), entry]).price(), Some(2.0));
    }
    assert_eq!(from_file(&[vote("a", 0.0), vote("b", 0.0), vote("c", 0.0)]).price(), Some(MEASURED_WEIGHT_FLOOR_GB));
    let long: Vec<Value> = (0..18).map(|i| vote(&format!("v{i}"), if i < 9 { 6.0 } else { 2.0 })).collect();
    assert_eq!(from_file(&long).price(), Some(2.0));
}

#[test]
fn a_broken_file_reads_as_nothing_and_a_broken_board_stops_the_reading() {
    for text in ["{broken", "null", "3", "\"abc\""] {
        assert!(parse_votes(Some(text)).is_empty(), "{text}");
    }
    let boards: Vec<String> = parse_votes(Some(r#"{"b":[],"2":[],"1":[],"x":null,"y":[]}"#)).into_iter().map(|(b, _)| b).collect();
    assert_eq!(boards, ["1", "2", "b"]);
}

#[test]
fn the_file_is_written_only_when_a_vote_changes() {
    let mut b = from_file(&[vote("a", 2.0), vote("b", 2.0), vote("c", 2.0)]);
    for same in [f64::NAN, f64::INFINITY, 2.0, 1.0] {
        b.shared.checks.lock().unwrap().insert("a".into(), same);
        assert_eq!(b.price(), Some(2.0));
    }
    assert_eq!(b.saved.writes.lock().unwrap().len(), 0);
    b.shared.checks.lock().unwrap().extend([("a".into(), 3.0), ("b".into(), 3.0)]);
    assert_eq!((b.price(), b.price()), (Some(3.0), Some(3.0)));
    assert_eq!(b.saved.writes.lock().unwrap().len(), 1);
    b.idle(0.8);
    b.cards(&["d"], 1.8);
    assert!(b.saved.writes.lock().unwrap()[1].contains(r#""taskId":"d","gb":1,"at":1793091600000"#));
}

#[test]
fn a_refused_write_is_said_and_the_price_stays() {
    let mut b = bench_with(Shared::default(), Saved { refuses: true, ..Saved::default() });
    b.idle(0.8);
    b.cards(&["a", "b", "c"], 2.8);
    b.costs(2.0);
    assert_eq!(b.shared.warned.lock().unwrap()[0], "[card-weight] votes not saved");
}

#[test]
fn a_turn_without_a_baseline_never_lowers_its_own_vote() {
    let live = |ids: &[&str]| Shared { live: Mutex::new(ids.iter().map(|id| (id.to_string(), 0.5)).collect()), live_readings: 3, ..Shared::default() };
    let mut b = from_file_with(live(&["a", "b", "c"]), &[vote("a", 6.0), vote("b", 6.0), vote("c", 6.0)]);
    b.cards(&["a", "b", "c"], 1.5);
    assert_eq!(b.price(), Some(6.0));
    let mut b = from_file_with(live(&["c"]), &[vote("a", 2.0), vote("b", 3.0), vote("c", 6.0)]);
    b.cards(&["c"], 1.5);
    assert_eq!(b.price(), Some(3.0));
    let mut b = from_file(&[vote("a", 6.0), vote("b", 6.0), vote("c", 6.0)]);
    b.idle(0.8);
    b.cards(&["a", "b", "c"], 1.8);
    b.costs(1.0);
}

#[test]
fn the_file_store_makes_its_folder_and_gives_the_text_back() {
    let dir = std::env::temp_dir().join(format!("card-weights-{}", std::process::id()));
    let store = FileCardWeightStore(dir.join("data").join("card-weights.json"));
    assert_eq!(store.load(), None);
    store.save(r#"{"à":[]}"#).unwrap();
    store.save(r#"{"é":[]}"#).unwrap();
    assert_eq!(store.load().as_deref(), Some(r#"{"é":[]}"#));
    assert_eq!(fs::read_dir(dir.join("data")).unwrap().count(), 1);
    fs::remove_dir_all(dir).unwrap();
}
