//! The queue on fake hooks, in tokio's paused time: every wait is virtual.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;

use super::integration_queue::{create_integration_queue, DEFAULT_COLLECT_MS, DEFAULT_MAX_BATCH};
use super::phase::MakeQueue;
use crate::ports::ci::{Conflict, Culprits, Got, IntegrationQueue, Measure, QueueHooks};

const MEASURE_MS: u64 = 1_000;

#[derive(Default)]
struct Seen {
    batches: Vec<Vec<String>>,
    landed: Vec<String>,
    green: Vec<String>,
    bounced: Vec<(String, String)>,
    notes: Vec<(String, String)>,
    dropped: Vec<String>,
    gave_up: Vec<(String, String)>,
    abandoned: Vec<String>,
    gone: HashSet<String>,
}

/// `bad` breaks the CI of any batch it is in, `conflicting` cannot be merged.
#[derive(Default)]
struct World {
    on_main: bool,
    bad: Vec<&'static str>,
    bad_together: Vec<&'static str>,
    conflicting: Vec<&'static str>,
    solo: Vec<&'static str>,
    merged: Vec<&'static str>,
    behind_queue: Vec<&'static str>,
    unmeasured: bool,
    broken: bool,
    fault: Option<&'static str>,
    culprits: Option<Culprits>,
    abandon: Option<Got<()>>,
    collect_ms: Option<u64>,
    seen: Mutex<Seen>,
}

impl World {
    fn seen(&self) -> MutexGuard<'_, Seen> {
        self.seen.lock().unwrap()
    }
}

#[async_trait]
impl QueueHooks for World {
    fn landed(&self) -> bool {
        self.on_main
    }
    fn collect_ms(&self) -> Option<u64> {
        self.collect_ms
    }
    async fn measure(&self, _project_id: &str, task_ids: &[String]) -> Got<Measure> {
        tokio::time::sleep(Duration::from_millis(MEASURE_MS)).await;
        let (stuck, measured): (Vec<String>, Vec<String>) = task_ids.iter().cloned().partition(|id| self.conflicting.contains(&id.as_str()));
        let mut seen = self.seen();
        seen.batches.push(measured.clone());
        if self.broken {
            return Err("boom".into());
        }
        let conflicts = stuck.into_iter().map(|task_id| Conflict { task_id, why: "conflict on a.ts".into() }).collect();
        let answer = |verdict: &str| Measure { measured: measured.clone(), conflicts, verdict: verdict.into(), ..Measure::default() };
        if self.unmeasured {
            return Ok(Measure { why: Some("GitHub is silent".into()), fault: self.fault.map(str::to_string), ..answer("unmeasured") });
        }
        if measured.is_empty() {
            return Ok(answer("empty"));
        }
        let inside = |id: &str| measured.iter().any(|m| m == id);
        let together = !self.bad_together.is_empty() && self.bad_together.iter().all(|id| inside(id) || seen.landed.iter().any(|l| l == id));
        let red = together || self.bad.iter().any(|id| inside(id));
        let why = red.then(|| "unit-ci is red".to_string());
        Ok(Measure { commit: Some("c0ffee1234".into()), why, ..answer(if red { "fail" } else { "pass" }) })
    }
    async fn land(&self, _project_id: &str, task_id: &str) -> Got<()> {
        self.seen().landed.push(task_id.into());
        Ok(())
    }
    async fn bounce(&self, _project_id: &str, task_id: &str, why: &str) -> Got<()> {
        self.seen().bounced.push((task_id.into(), why.into()));
        // A failed send-back never stops the queue.
        Err("nobody to send it to".into())
    }
    async fn give_up(&self, _project_id: &str, task_id: &str, why: &str) {
        self.seen().gave_up.push((task_id.into(), why.into()));
    }
    async fn still_wanted(&self, _project_id: &str, task_id: &str) -> bool {
        let seen = self.seen();
        !seen.gone.contains(task_id) && !seen.landed.iter().any(|id| id == task_id)
    }
    async fn note(&self, task_id: &str, text: &str) {
        self.seen().notes.push((task_id.into(), text.into()));
    }
    async fn solo(&self, _project_id: &str, task_id: &str) -> bool {
        self.solo.contains(&task_id)
    }
    async fn dropped(&self, _project_id: &str, task_id: &str) {
        self.seen().dropped.push(task_id.into());
    }
    async fn on_green(&self, task_id: &str) {
        self.seen().green.push(task_id.into());
    }
    async fn already_merged(&self, _project_id: &str, task_id: &str) -> bool {
        self.merged.contains(&task_id)
    }
    async fn via_merge_queue(&self, _project_id: &str, task_id: &str) -> bool {
        self.behind_queue.contains(&task_id)
    }
    async fn abandon(&self, _project_id: &str, task_id: &str, _why: &str) -> Option<Got<()>> {
        self.seen().abandoned.push(task_id.into());
        self.abandon.clone()
    }
    async fn bisect(&self, _project_id: &str, _task_ids: &[String]) -> Option<Culprits> {
        self.culprits.clone()
    }
}

fn start(world: World) -> (Arc<World>, Arc<dyn IntegrationQueue>) {
    let world = Arc::new(world);
    let make: MakeQueue = Arc::new(create_integration_queue);
    let queue = make(world.clone());
    (world, queue)
}

/// Asks for these cards in one burst and waits for the queue to empty.
async fn round(queue: &Arc<dyn IntegrationQueue>, ids: &[&str]) {
    for id in ids {
        queue.request("p", id);
    }
    queue.idle("p").await;
}

async fn after(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn who(rows: &[(String, String)]) -> Vec<&str> {
    rows.iter().map(|(id, _)| id.as_str()).collect()
}

#[tokio::test(start_paused = true)]
async fn a_burst_is_collected_into_one_batch() {
    let (world, queue) = start(World::default());
    let began = tokio::time::Instant::now();
    queue.request("p", "a");
    after(DEFAULT_COLLECT_MS - 1_000).await;
    queue.request("p", "b");
    queue.request("p", "a");
    assert_eq!(queue.pending("p"), ["a", "b"]);
    assert!(queue.pending("other").is_empty());
    queue.idle("p").await;
    assert!(began.elapsed() >= Duration::from_millis(DEFAULT_COLLECT_MS + MEASURE_MS));
    let seen = world.seen();
    assert_eq!(seen.batches, [["a", "b"]]);
    assert_eq!(seen.landed, ["a", "b"]);
    assert_eq!(seen.green, ["a", "b"]);
    assert_eq!(seen.notes[0].1, "CI verde su `c0ffee12`: main più queste 2 card, misurati insieme. Atterra adesso.");
}

#[tokio::test(start_paused = true)]
async fn the_wait_is_the_one_of_the_hooks() {
    let (_, queue) = start(World { collect_ms: Some(5), ..World::default() });
    let began = tokio::time::Instant::now();
    round(&queue, &["a"]).await;
    assert!(began.elapsed() < Duration::from_millis(MEASURE_MS + 100));
}

#[tokio::test(start_paused = true)]
async fn cards_asked_during_a_measure_are_pending_and_share_the_next_batch() {
    let (world, queue) = start(World::default());
    queue.request("p", "a");
    after(DEFAULT_COLLECT_MS + MEASURE_MS / 2).await;
    assert_eq!(queue.pending("p"), ["a"]);
    for id in ["b", "c", "b", "a"] {
        queue.request("p", id);
    }
    assert_eq!(queue.pending("p"), ["a", "b", "c"]);
    queue.idle("p").await;
    assert_eq!(world.seen().batches, [vec!["a"], vec!["b", "c"]]);
    assert!(queue.pending("p").is_empty());
}

#[tokio::test(start_paused = true)]
async fn two_projects_do_not_wait_for_each_other() {
    let (world, queue) = start(World::default());
    let began = tokio::time::Instant::now();
    queue.request("p", "a");
    queue.request("q", "b");
    queue.idle("p").await;
    queue.idle("q").await;
    assert!(began.elapsed() < Duration::from_millis(DEFAULT_COLLECT_MS + 2 * MEASURE_MS));
    assert_eq!(world.seen().batches.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_batch_never_exceeds_its_cap() {
    let (world, queue) = start(World::default());
    round(&queue, &["a", "b", "c", "d", "e", "f", "g"]).await;
    let sizes: Vec<usize> = world.seen().batches.iter().map(Vec::len).collect();
    assert_eq!(sizes, [DEFAULT_MAX_BATCH, 1]);
}

#[tokio::test(start_paused = true)]
async fn a_conflicting_card_goes_back_and_the_others_go_on() {
    let (world, queue) = start(World { conflicting: vec!["b"], ..World::default() });
    round(&queue, &["a", "b", "c"]).await;
    let seen = world.seen();
    assert_eq!(seen.batches, [["a", "c"]]);
    assert_eq!(seen.bounced, [("b".to_string(), "conflict on a.ts".to_string())]);
    assert_eq!(seen.landed, ["a", "c"]);
}

#[tokio::test(start_paused = true)]
async fn a_red_batch_is_halved_until_the_culprit_is_alone() {
    let (world, queue) = start(World { bad: vec!["c"], ..World::default() });
    round(&queue, &["a", "b", "c", "d"]).await;
    let seen = world.seen();
    assert_eq!(seen.batches, [vec!["a", "b", "c", "d"], vec!["a", "b"], vec!["c", "d"], vec!["c"], vec!["d"]]);
    assert_eq!(seen.landed, ["a", "b", "d"]);
    assert_eq!(seen.bounced, [("c".to_string(), "unit-ci is red".to_string())]);
    assert_eq!(seen.notes[0].1, "CI rossa su `c0ffee12` con 4 card insieme: la divido in due per trovare quella che la rompe.");
}

#[tokio::test(start_paused = true)]
async fn two_cards_red_only_together_never_both_land() {
    let (world, queue) = start(World { bad_together: vec!["a", "b"], ..World::default() });
    round(&queue, &["a", "b"]).await;
    let seen = world.seen();
    assert_eq!(seen.batches, [vec!["a", "b"], vec!["a"], vec!["b"]]);
    assert_eq!(seen.landed, ["a"]);
    assert_eq!(who(&seen.bounced), ["b"]);
}

#[tokio::test(start_paused = true)]
async fn an_unproven_card_is_measured_alone() {
    let (world, queue) = start(World { solo: vec!["c"], bad: vec!["c"], ..World::default() });
    round(&queue, &["a", "c", "b"]).await;
    assert_eq!(world.seen().batches, [vec!["a", "b"], vec!["c"]]);
    assert_eq!(who(&world.seen().bounced), ["c"]);

    let (world, queue) = start(World { solo: vec!["a"], ..World::default() });
    round(&queue, &["a", "b", "c"]).await;
    assert_eq!(world.seen().batches, [vec!["a"], vec!["b", "c"]]);
}

#[tokio::test(start_paused = true)]
async fn unmeasured_moves_nothing_and_the_second_time_a_person_decides() {
    let (world, queue) = start(World { unmeasured: true, fault: Some("push: killed"), ..World::default() });
    round(&queue, &["a"]).await;
    assert!(queue.pending("p").is_empty());
    assert_eq!(world.seen().notes[0].1, "CI non misurata: GitHub is silent. Resta nella fase CI e riprovo alla prossima spazzata.");
    round(&queue, &["a"]).await;
    let seen = world.seen();
    assert_eq!(seen.gave_up, [("a".to_string(), "la CI non ha dato un esito 2 volte di fila (GitHub is silent)".to_string())]);
    assert!(seen.landed.is_empty() && seen.bounced.is_empty() && seen.abandoned.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_measure_that_fails_is_unmeasured() {
    let (world, queue) = start(World { broken: true, ..World::default() });
    round(&queue, &["a", "b"]).await;
    let seen = world.seen();
    assert_eq!(who(&seen.notes), ["a", "b"]);
    assert!(seen.notes[0].1.contains("boom"));
    assert!(seen.landed.is_empty() && seen.bounced.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_card_no_longer_wanted_leaves_the_lane_unmeasured() {
    let (world, queue) = start(World::default());
    world.seen().gone.insert("a".into());
    round(&queue, &["a", "b"]).await;
    assert_eq!(world.seen().dropped, ["a"]);
    assert_eq!(world.seen().batches, [["b"]]);
}

#[tokio::test(start_paused = true)]
async fn a_card_archived_during_its_measure_is_not_sent_back() {
    let (world, queue) = start(World { bad: vec!["a"], ..World::default() });
    queue.request("p", "a");
    after(DEFAULT_COLLECT_MS + MEASURE_MS / 2).await;
    world.seen().gone.insert("a".into());
    queue.idle("p").await;
    assert!(world.seen().bounced.is_empty());
    assert_eq!(world.seen().batches.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn merged_and_queued_cards_land_without_a_measure() {
    let (world, queue) = start(World { merged: vec!["squashed"], behind_queue: vec!["queued"], unmeasured: true, ..World::default() });
    round(&queue, &["squashed", "queued", "other"]).await;
    let seen = world.seen();
    assert_eq!(seen.landed, ["squashed", "queued"]);
    assert_eq!(seen.batches, [["other"]]);
    assert_eq!(seen.notes[0].0, "queued");
    assert!(seen.notes[0].1.starts_with("La merge queue di GitHub è accesa su main"));
}

#[tokio::test(start_paused = true)]
async fn a_red_on_main_goes_back_to_the_culprit_only() {
    let culprits = Culprits { guilty: vec!["second".into()], why: HashMap::from([("second".to_string(), "399 against 398".to_string())]) };
    let (world, queue) = start(World { on_main: true, bad: vec!["second"], culprits: Some(culprits), merged: vec!["first"], ..World::default() });
    round(&queue, &["first", "second"]).await;
    let seen = world.seen();
    // On main nothing skips the measure, and nothing is halved.
    assert_eq!(seen.batches, [["first", "second"]]);
    assert_eq!(seen.landed, ["first"]);
    assert_eq!(seen.bounced, [("second".to_string(), "399 against 398".to_string())]);
    assert_eq!(seen.notes, [("first".to_string(), "CI rossa su `c0ffee12`: l'ha rotta un'altra card del lotto (second), non questa. Resta atterrata.".to_string())]);
}

#[tokio::test(start_paused = true)]
async fn a_red_on_main_nobody_can_place_goes_back_to_every_card() {
    // A culprit outside the batch is no answer.
    let culprits = Culprits { guilty: vec!["stranger".into()], ..Culprits::default() };
    let (world, queue) = start(World { on_main: true, bad: vec!["c"], culprits: Some(culprits), ..World::default() });
    round(&queue, &["a", "b", "c"]).await;
    let seen = world.seen();
    assert_eq!(seen.batches.len(), 1);
    assert_eq!(who(&seen.bounced), ["a", "b", "c"]);
    assert!(seen.bounced[0].1.starts_with("unit-ci is red\n\nÈ atterrata insieme a altre 2 card (b, c): "));
    assert!(seen.landed.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_board_fault_on_main_closes_the_mark_at_the_third_round() {
    let (world, queue) = start(World { on_main: true, unmeasured: true, fault: Some("push: killed after 300 s"), abandon: Some(Ok(())), ..World::default() });
    for _ in 0..3 {
        round(&queue, &["a"]).await;
    }
    let seen = world.seen();
    assert_eq!(seen.abandoned, ["a"]);
    assert_eq!(seen.notes.len(), 2);
    assert!(seen.notes[0].1.contains("killed after 300 s"));
    assert!(seen.gave_up.is_empty() && seen.bounced.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_mark_that_cannot_be_closed_ends_the_round_and_not_the_queue() {
    let (world, queue) = start(World { on_main: true, unmeasured: true, fault: Some("push: killed"), abandon: Some(Err("locked".into())), ..World::default() });
    for _ in 0..4 {
        round(&queue, &["a"]).await;
    }
    assert_eq!(world.seen().abandoned, ["a"]);
    assert_eq!(world.seen().batches.len(), 4);
    assert!(queue.pending("p").is_empty());
}

#[test]
fn a_request_without_a_runtime_is_kept_for_the_next_one() {
    let (world, queue) = start(World::default());
    queue.request("p", "a");
    assert_eq!(queue.pending("p"), ["a"]);
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
    runtime.block_on(async {
        queue.idle("p").await;
        assert!(world.seen().batches.is_empty());
        round(&queue, &["a"]).await;
    });
    assert_eq!(world.seen().landed, ["a"]);
}
