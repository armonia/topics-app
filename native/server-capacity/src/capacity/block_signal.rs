//! What holds the whole queue right now, where the card mapper can read it.
//!
//! It is a fact about this process's machine, rewritten every round, so it
//! lives in memory and never outlives the thing it describes. One per server.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::lock;
use crate::js_compat::SPACE;
use crate::overflow::queue_reason::{CloudRefusal, DispatchBlock, MemoryWait, NodeWaking};

/// A note per card, dropped by writing `None`.
struct Notes<T>(Mutex<HashMap<String, T>>);

impl<T> Default for Notes<T> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<T: Clone> Notes<T> {
    fn set(&self, task_id: &str, note: Option<T>) {
        let mut notes = lock(&self.0);
        match note {
            Some(note) => {
                notes.insert(task_id.to_string(), note);
            }
            None => {
                notes.remove(task_id);
            }
        }
    }

    fn get(&self, task_id: &str) -> Option<T> {
        lock(&self.0).get(task_id).cloned()
    }
}

/// How long a published wait keeps its words while its motive stands. The figures
/// in the sentence are of the moment and the wait "by resources" flips between its
/// motives seconds apart; every change re-sent the board pages that hold a waiting
/// card to every window.
pub const STEADY_WAIT: Duration = Duration::from_secs(5 * 60);
/// A gap in the pressure shorter than this does not take the reason off the cards.
pub const WAIT_GAP: Duration = Duration::from_secs(90);

/// The wait last put into words.
struct Said {
    motive: String,
    words: String,
    block: DispatchBlock,
    said_at: Instant,
    seen_at: Instant,
}

/// What makes two sentences the same wait: the "by resources" pressure is one,
/// whatever it says; elsewhere the opening, up to its first colon or figure.
fn motive(kind: &str, reason: &str) -> String {
    let opening = if kind == "pressure" { "" } else { reason.split(|c: char| c == ':' || c.is_ascii_digit()).next().unwrap_or("") };
    format!("{kind}:{opening}")
}

#[derive(Default)]
pub struct BlockSignal {
    said: Mutex<Option<Said>>,
    current: Mutex<Option<DispatchBlock>>,
    memory_wait: Mutex<Option<(MemoryWait, Instant)>>,
    held_resumes: Notes<DispatchBlock>,
    node_wakings: Notes<NodeWaking>,
    cloud_pace: Notes<String>,
    cloud_refusals: Notes<CloudRefusal>,
}

impl BlockSignal {
    /// The verdict of this round. `None`: the block has lifted.
    pub fn set_block(&self, block: Option<DispatchBlock>) {
        *lock(&self.current) = block;
    }

    pub fn block(&self) -> Option<DispatchBlock> {
        lock(&self.current).clone()
    }

    /// Measured numbers stay for `STEADY_WAIT`: they move at every reading.
    pub fn set_memory_wait(&self, next: Option<MemoryWait>) {
        self.set_memory_wait_at(Instant::now(), next);
    }

    fn set_memory_wait_at(&self, now: Instant, next: Option<MemoryWait>) {
        let mut held = lock(&self.memory_wait);
        let keep = matches!((held.as_ref(), next.as_ref()), (Some((old, at)), Some(new))
            if old.free_gb.is_some() && new.free_gb.is_some() && now.duration_since(*at) < STEADY_WAIT);
        if !keep {
            *held = next.map(|wait| (wait, now));
        }
    }

    pub fn memory_wait(&self) -> Option<MemoryWait> {
        lock(&self.memory_wait).map(|(wait, _)| wait)
    }

    /// A resume the machine holds back has its own block, checked on its own timer.
    pub fn set_held_resume(&self, task_id: &str, block: Option<DispatchBlock>) {
        self.held_resumes.set(task_id, block);
    }

    /// Only while the card's row still carries the same sentence.
    pub fn held_resume(&self, task_id: &str, row_reason: Option<&str>) -> Option<DispatchBlock> {
        self.held_resumes.get(task_id).filter(|held| row_reason == Some(held.reason.as_str()))
    }

    /// Records the first block that speaks and returns its sentence. An empty
    /// sentence records nothing, yet it is still the one returned, as in Bun.
    /// Records the block the queued cards show and returns its sentence. The same
    /// wait keeps the words it was first said with (`STEADY_WAIT`).
    pub fn publish(&self, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>, plan: Option<&str>) -> Option<String> {
        self.publish_at(Instant::now(), floor, day_spend, pressure, plan)
    }

    /// The next sentence is said as it comes, whatever was said before.
    pub fn forget_said(&self) {
        *lock(&self.said) = None;
    }

    pub fn publish_at(&self, now: Instant, floor: Option<&str>, day_spend: Option<&str>, pressure: Option<&str>, plan: Option<&str>) -> Option<String> {
        let spend = day_spend.filter(|s| !s.is_empty()).map(day_spend_sentence);
        let ranked = [
            ("resources", floor),
            ("spend", spend.as_deref()),
            ("plan", plan),
            ("pressure", pressure),
        ];
        let first = ranked.iter().find_map(|(_, reason)| *reason).map(str::to_string);
        let found = ranked.iter().find_map(|(kind, reason)| reason.filter(|r| !r.is_empty()).map(|r| (*kind, r)));
        let mut said = lock(&self.said);
        let (block, words) = match found {
            Some((kind, reason)) => {
                let motive = motive(kind, reason);
                match said.as_mut() {
                    Some(s) if s.motive == motive && now.duration_since(s.said_at) < STEADY_WAIT => {
                        s.seen_at = now;
                        (Some(s.block.clone()), Some(s.words.clone()))
                    }
                    _ => {
                        let block = DispatchBlock { kind: kind.to_string(), reason: reason.to_string(), heat: false, machine: None };
                        *said = Some(Said { motive, words: reason.to_string(), block: block.clone(), said_at: now, seen_at: now });
                        (Some(block), first)
                    }
                }
            }
            None => match said.as_ref() {
                Some(s) if s.block.kind == "pressure" && now.duration_since(s.seen_at) < WAIT_GAP => (Some(s.block.clone()), Some(s.words.clone())),
                _ => (None, first),
            },
        };
        self.set_block(block);
        words
    }

    pub fn set_node_waking(&self, task_id: &str, note: Option<NodeWaking>) {
        self.node_wakings.set(task_id, note);
    }

    pub fn node_waking(&self, task_id: &str) -> Option<NodeWaking> {
        self.node_wakings.get(task_id)
    }

    /// Why the cloud's pace keeps this card back. An empty reason drops it.
    pub fn set_cloud_pace_hold(&self, task_id: &str, reason: Option<&str>) {
        self.cloud_pace.set(task_id, reason.filter(|r| !r.is_empty()).map(str::to_string));
    }

    pub fn cloud_pace_hold(&self, task_id: &str) -> Option<String> {
        self.cloud_pace.get(task_id)
    }

    pub fn set_cloud_refusal(&self, task_id: &str, hold: Option<CloudRefusal>) {
        self.cloud_refusals.set(task_id, hold);
    }

    pub fn cloud_refusal(&self, task_id: &str) -> Option<CloudRefusal> {
        self.cloud_refusals.get(task_id)
    }
}

/// The 24-hour spend cap, as the card says it.
pub fn day_spend_sentence(day_spend_block: &str) -> String {
    let numbers = match day_spend_block.strip_prefix("consumo:") { // allow-italian: the prefix the spend brake writes
        Some(rest) => trim_start(rest),
        None => day_spend_block,
    };
    format!(
        "Tetto di consumo giornaliero raggiunto ({numbers}). \
         Non parte niente su nessuna board finché la finestra delle 24 ore non scorre, \
         oppure finché non alzi il tetto dalle impostazioni della board." // allow-italian: the sentence shown on the card
    )
}

fn trim_start(text: &str) -> &str {
    static LEADING: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| crate::js_compat::fixed(&format!("^[{SPACE}]*")));
    LEADING.find(text).map_or(text, |m| &text[m.end()..])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recorded(signal: &BlockSignal) -> Option<(String, String)> {
        signal.block().map(|b| (b.kind, b.reason))
    }

    fn pair(kind: &str, reason: &str) -> Option<(String, String)> {
        Some((kind.to_string(), reason.to_string()))
    }

    #[test]
    fn the_floor_speaks_first_then_the_spend_the_plan_and_the_pressure() {
        let signal = BlockSignal::default();
        assert_eq!(signal.publish(Some("floor"), Some("x"), Some("p"), Some("plan")).as_deref(), Some("floor"));
        assert_eq!(recorded(&signal), pair("resources", "floor"));
        assert!(signal.publish(None, Some("consumo:  12 / 10"), Some("p"), Some("plan")).unwrap().contains("raggiunto (12 / 10).")); // allow-italian: the sentence under test
        assert_eq!(recorded(&signal).unwrap().0, "spend");
        assert_eq!(signal.publish(None, None, Some("p"), Some("plan")).as_deref(), Some("plan"));
        assert_eq!(signal.publish(None, None, Some("p"), None).as_deref(), Some("p"));
        assert_eq!(signal.publish_at(Instant::now() + WAIT_GAP, None, None, None, None), None);
        assert_eq!(recorded(&signal), None);
    }

    #[test]
    fn an_empty_floor_records_the_next_block_but_is_returned() {
        let signal = BlockSignal::default();
        assert_eq!(signal.publish(Some(""), None, Some("p"), None).as_deref(), Some(""));
        assert_eq!(recorded(&signal), pair("pressure", "p"));
    }

    #[test]
    fn a_held_resume_counts_only_while_the_row_says_the_same() {
        let signal = BlockSignal::default();
        signal.set_held_resume("t", Some(DispatchBlock { kind: "resources".into(), reason: "floor".into(), heat: false, machine: None }));
        assert!(signal.held_resume("t", Some("floor")).is_some());
        assert!(signal.held_resume("t", Some("other")).is_none());
        assert!(signal.held_resume("t", None).is_none());
        signal.set_held_resume("t", None);
        assert!(signal.held_resume("t", Some("floor")).is_none());
    }

    #[test]
    fn notes_per_card_are_dropped_by_writing_nothing() {
        let signal = BlockSignal::default();
        signal.set_cloud_pace_hold("t", Some("slow"));
        assert_eq!(signal.cloud_pace_hold("t").as_deref(), Some("slow"));
        signal.set_cloud_pace_hold("t", Some(""));
        assert_eq!(signal.cloud_pace_hold("t"), None);
        signal.set_node_waking("t", Some(NodeWaking { node: "pc".into(), next_at: "soon".into() }));
        assert_eq!(signal.node_waking("t").unwrap().node, "pc");
        assert!(signal.node_waking("u").is_none());
        signal.set_memory_wait(Some(MemoryWait { need_gb: 4.0, free_gb: None }));
        assert_eq!(signal.memory_wait().map(|w| (w.need_gb, w.free_gb)), Some((4.0, None)));
        signal.set_memory_wait(None);
        assert!(signal.memory_wait().is_none());
    }

    // @covers KANBAN-64
    #[test]
    fn a_wait_keeps_its_words_while_the_figures_and_the_motive_move() {
        let signal = BlockSignal::default();
        let t0 = Instant::now();
        let at = |seconds| t0 + Duration::from_secs(seconds);
        let say = |seconds, pressure: Option<&str>| signal.publish_at(at(seconds), None, None, pressure, None);
        assert_eq!(say(0, Some("usa 5,0 dei 4,0 core")).as_deref(), Some("usa 5,0 dei 4,0 core"));
        // New figures, another motive, a gap: the card says what it said.
        for (seconds, now) in [(30, Some("usa 5,4 dei 4,0 core")), (42, Some("turni pieni")), (54, None), (66, Some("usa 4,6 dei 3,7 core"))] {
            assert_eq!(say(seconds, now).as_deref(), Some("usa 5,0 dei 4,0 core"), "at {seconds}s");
            assert_eq!(recorded(&signal), pair("pressure", "usa 5,0 dei 4,0 core"));
        }
        // After five minutes the figures are said again, and a gap that lasts takes the reason away.
        assert_eq!(say(301, Some("usa 6,1 dei 4,0 core")).as_deref(), Some("usa 6,1 dei 4,0 core"));
        assert_eq!(say(301 + 90, None), None);
        assert_eq!(recorded(&signal), None);
    }

    #[test]
    fn another_motive_of_the_floor_is_said_at_once() {
        let signal = BlockSignal::default();
        let now = Instant::now();
        signal.publish_at(now, Some("Memoria quasi finita: 1,2 GB"), None, None, None);
        assert_eq!(signal.publish_at(now, Some("Memoria quasi finita: 0,9 GB"), None, None, None).as_deref(), Some("Memoria quasi finita: 1,2 GB"));
        assert_eq!(signal.publish_at(now, Some("Disco quasi pieno: 3 GB"), None, None, None).as_deref(), Some("Disco quasi pieno: 3 GB"));
        let wait = |free| Some(MemoryWait { need_gb: 4.0, free_gb: Some(free) });
        signal.set_memory_wait_at(now, wait(2.0));
        signal.set_memory_wait_at(now + Duration::from_secs(30), wait(2.3));
        assert_eq!(signal.memory_wait().and_then(|w| w.free_gb), Some(2.0));
        signal.set_memory_wait_at(now + STEADY_WAIT, wait(2.3));
        assert_eq!(signal.memory_wait().and_then(|w| w.free_gb), Some(2.3));
    }
}
