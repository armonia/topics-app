//! The cases of the Bun tests of these files.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::watch;

use super::heavy_command::{heavy_label, is_heavy_command};
use super::heavy_slot::*;
use super::heavy_slot_default::*;
use super::late_answer::LateAnswerLane;
use super::slot_acquired::*;
use super::testing::*;
use crate::capacity::testing::Machine;
use crate::ports::*;

fn run<T>(work: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread().enable_time().build().expect("runtime").block_on(work)
}

// integration-queue.test.ts

/// Each round asks for its cards and waits for the queue.
fn rounds(world: Value, rounds: &[&[&str]]) -> (Events, Vec<String>) {
    let events = Events::default();
    let queue = ScriptedBoard::queue(world, events.clone());
    run(async {
        for ids in rounds {
            ids.iter().for_each(|id| queue.request("p", id));
            queue.idle("p").await;
        }
    });
    (events, queue.pending("p"))
}

fn whys(events: &Events, name: &str) -> Vec<String> {
    events.all().iter().filter(|e| e[0] == name).map(|e| e[2].as_str().unwrap_or_default().to_string()).collect()
}

#[test]
fn a_landed_pair_where_only_the_second_breaks_leaves_the_first_landed() {
    let bisect = json!({ "answer": { "guilty": ["second"], "why": { "second": "any-budget 399" } } });
    let (e, _) = rounds(json!({ "landed": true, "bad": ["second"], "bisect": bisect }), &[&["first", "second"]]);
    assert_eq!(e.of("measure"), [json!(["first", "second"])]);
    assert_eq!(e.of("land"), ["first"]);
    assert_eq!(e.of("bounce"), ["second"]);
    assert_eq!(whys(&e, "bounce"), ["any-budget 399"]);
    assert!(whys(&e, "note")[0].contains("second"));
}

#[test]
fn with_no_answer_on_who_broke_it_every_landed_card_goes_back() {
    let (e, _) = rounds(json!({ "landed": true, "bad": ["c"] }), &[&["a", "b", "c"]]);
    assert_eq!(e.of("measure").len(), 1);
    assert!(e.of("land").is_empty());
    assert_eq!(e.of("bounce"), ["a", "b", "c"]);
    assert!(whys(&e, "bounce")[0].starts_with("unit-ci rosso\n\n"));
    assert!(whys(&e, "bounce")[0].contains("insieme a altre 2 card (b, c)"));
}

#[test]
fn a_green_after_the_land_never_says_it_lands_now() {
    let (e, _) = rounds(json!({ "landed": true }), &[&["a"]]);
    assert_eq!(e.of("land"), ["a"]);
    assert!(whys(&e, "note")[0].contains("dopo l'atterraggio"));
}

#[test]
fn a_landed_card_with_a_board_fault_is_closed_after_three_rounds() {
    let fault = json!({ "verdict": "unmeasured", "fault": "push: killed after 300 s" });
    let world = json!({ "landed": true, "givesUp": true, "abandons": true, "measures": { "0": fault, "1": fault, "2": fault } });
    let (e, _) = rounds(world, &[&["a"], &["a"], &["a"]]);
    assert_eq!(e.of("abandon"), ["a"]);
    assert_eq!(e.of("note").len(), 2);
    assert!(whys(&e, "note")[0].contains("killed after 300 s"));
    assert!(e.of("giveUp").is_empty() && e.of("bounce").is_empty());
}

#[test]
fn a_card_not_on_main_with_a_board_fault_goes_to_a_person() {
    let fault = json!({ "verdict": "unmeasured", "fault": "push: killed after 300 s" });
    let (e, _) = rounds(json!({ "givesUp": true, "abandons": true, "measures": { "0": fault, "1": fault } }), &[&["a"], &["a"]]);
    assert_eq!(e.of("giveUp"), ["a"]);
    assert!(e.of("abandon").is_empty());
}

#[test]
fn cards_asked_during_a_measure_are_one_next_batch() {
    let (e, _) = rounds(json!({ "during": { "0": ["b", "c", "b", "a"] } }), &[&["a"]]);
    assert_eq!(e.of("measure"), [json!(["a"]), json!(["b", "c"])]);
    assert_eq!(e.of("land"), ["a", "b", "c"]);
}

#[test]
fn a_pair_red_only_together_never_reaches_main_whole() {
    let (e, _) = rounds(json!({ "badTogether": ["a", "b"] }), &[&["a", "b"]]);
    assert_eq!(e.of("measure"), [json!(["a", "b"]), json!(["a"]), json!(["b"])]);
    assert_eq!(e.of("land"), ["a"]);
    assert_eq!(e.of("bounce"), ["b"]);
}

#[test]
fn a_red_batch_is_halved_until_the_breaking_card_is_alone() {
    let (e, _) = rounds(json!({ "bad": ["c"] }), &[&["a", "b", "c", "d"]]);
    assert_eq!(e.of("measure"), [json!(["a", "b", "c", "d"]), json!(["a", "b"]), json!(["c", "d"]), json!(["c"]), json!(["d"])]);
    assert_eq!(e.of("land"), ["a", "b", "d"]);
    assert_eq!(e.of("bounce"), ["c"]);
}

#[test]
fn a_card_without_its_own_green_bar_is_measured_alone() {
    let (e, _) = rounds(json!({ "bad": ["c"], "solo": ["c"] }), &[&["a", "c", "b", "d"]]);
    assert_eq!(e.of("measure"), [json!(["a", "b", "d"]), json!(["c"])]);
    assert_eq!(e.of("bounce"), ["c"]);
    let (e, _) = rounds(json!({ "solo": ["a"] }), &[&["a", "b", "c"]]);
    assert_eq!(e.of("measure"), [json!(["a"]), json!(["b", "c"])]);
}

#[test]
fn a_conflicting_card_goes_back_and_the_batch_goes_on() {
    let (e, _) = rounds(json!({ "conflicting": ["b"] }), &[&["a", "b", "c"]]);
    assert_eq!(e.of("bounce"), ["b"]);
    assert_eq!(e.of("land"), ["a", "c"]);
}

#[test]
fn unmeasured_moves_nothing_and_empties_the_queue() {
    let (e, pending) = rounds(json!({ "measures": { "0": { "verdict": "unmeasured" } } }), &[&["a"]]);
    assert!(e.of("land").is_empty() && e.of("bounce").is_empty() && pending.is_empty());
}

#[test]
fn a_card_no_longer_wanted_leaves_the_lane_unmeasured() {
    let (e, _) = rounds(json!({ "wantedFor": { "a": 0 } }), &[&["a", "b"]]);
    assert_eq!(e.of("dropped"), ["a"]);
    assert_eq!(e.of("measure"), [json!(["b"])]);
    // Archived while its batch was measured: it is not sent back.
    let (e, _) = rounds(json!({ "bad": ["a"], "wantedFor": { "a": 1 } }), &[&["a"]]);
    assert_eq!(e.of("measure").len(), 1);
    assert!(e.of("bounce").is_empty());
}

#[test]
fn the_batch_never_exceeds_its_cap() {
    let (e, _) = rounds(json!({ "maxBatch": 2 }), &[&["a", "b", "c"]]);
    assert_eq!(e.of("measure"), [json!(["a", "b"]), json!(["c"])]);
}

#[test]
fn a_card_already_merged_lands_on_its_proof() {
    let (e, _) = rounds(json!({ "merged": ["x"], "measures": { "0": { "verdict": "unmeasured" } } }), &[&["x", "other"]]);
    assert_eq!(e.of("land"), ["x"]);
    assert_eq!(e.of("measure"), [json!(["other"])]);
}

#[test]
fn a_request_on_many_threads_is_never_left_in_the_lane() {
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_time().build().expect("runtime");
    let queue = ScriptedBoard::queue(json!({}), Events::default());
    runtime.block_on(async {
        for i in 0..300 {
            queue.request("p", &format!("c{i}"));
            if i % 3 == 0 {
                tokio::task::yield_now().await;
            }
        }
        tokio::time::timeout(Duration::from_secs(20), queue.idle("p")).await.expect("the queue ends");
    });
    assert!(queue.pending("p").is_empty());
    assert_eq!(queue.board().events.of("land").len(), 300);
}

// late-answer-lane.final-text.test.ts, and the late ends of chat-finalized-turn-late-events.test.ts

fn lane(content: &str, blocks: Value) -> LateAnswerLane<MemoryTurn, WrittenRules> {
    let row = json!({ "content": content, "blocks": blocks, "thinking": "" });
    LateAnswerLane::new(MemoryTurn::new(json!({ "row": row }), Events::default()), WrittenRules::default())
}

fn tool(id: &str) -> Value {
    json!({ "kind": "tool", "toolCall": { "id": id } })
}

fn text(text: &str) -> Value {
    json!({ "kind": "text", "text": text })
}

fn texts(lane: &LateAnswerLane<MemoryTurn, WrittenRules>) -> Vec<Value> {
    lane.turn.blocks.iter().filter(|b| b["kind"] == "text").cloned().collect()
}

#[test]
fn a_final_text_delivered_only_in_the_end_reaches_the_row_once() {
    for blocks in [json!([tool("t1")]), json!([tool("t1"), tool("t2")])] {
        let mut b = lane("", blocks);
        b.on_done(Some(&json!({ "result": "The answer." })));
        assert_eq!(b.turn.content, "The answer.");
        assert_eq!(texts(&b), [text("The answer.")]);
        assert_eq!(b.turn.events.of("save"), [true]);
    }
}

#[test]
fn an_end_whose_text_the_row_has_is_the_turn_ending_twice() {
    let mut b = lane("Already here.", json!([tool("t1"), text("Already here.")]));
    b.on_done(Some(&json!({ "result": "Already here." })));
    assert!(b.turn.events.of("save").is_empty());
}

#[test]
fn after_a_late_command_result_the_end_brings_only_what_the_row_lacks() {
    let mut b = lane("First. Second. ", json!([text("First. "), tool("t1"), text("Second. "), tool("t2")]));
    b.on_heard("onToolResult");
    b.on_aborted(Some(&json!({ "result": "Second. " })));
    assert_eq!(b.turn.content, "First. Second. ");
    assert_eq!(texts(&b).len(), 2);

    let mut b = lane("First. ", json!([text("First. "), tool("t1")]));
    b.on_heard("onToolResult");
    b.on_done(Some(&json!({ "result": "The answer." })));
    assert_eq!(b.turn.content, "First. \n\nThe answer.");
}

#[test]
fn a_late_answer_that_dies_keeps_every_delta_and_says_why() {
    let mut b = lane("Cut.", json!([text("Cut."), json!({ "kind": "error", "text": "timeout" })]));
    b.on_heard("onTextDelta");
    b.on_text_delta("late ").expect("saved");
    b.on_text_delta("words").expect("saved");
    b.on_error("\u{26a0}\u{fe0f} boom");
    assert_eq!(b.turn.content, "Cut.\n\nlate words");
    assert_eq!(b.turn.blocks.last(), Some(&json!({ "kind": "error", "text": "boom" })));
    assert!(!b.is_open());
    // The second report of the same death adds nothing.
    b.on_error("boom");
    assert_eq!(b.turn.events.of("save").len(), 1);
}

// heavy-slot-default.test.ts

/// One broker behind the client, as a detached turn host reaches it.
struct Server(Arc<Mutex<HeavySlotBroker<HandMachine>>>);

impl HeavySlotClient for Server {
    type Lease = String;
    async fn resolve_base(&self, _port: &str) -> Result<Option<String>, PortError> {
        Ok(Some("http://server.test".into()))
    }
    async fn acquire(&self, _base: &str, label: &str, _max_wait_ms: f64) -> Option<String> {
        let mut known: Option<String> = None;
        loop {
            match lock(&self.0).request(label, Some(1), known.as_deref()) {
                HeavySlotAnswer::Granted { id, .. } => return Some(id),
                HeavySlotAnswer::Waiting { id, .. } => known = Some(id),
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
    async fn release(&self, lease: String) {
        lock(&self.0).release(&lease);
    }
}

fn broker(mem: f64, cpu: f64, max_slots: f64) -> HeavySlotBroker<HandMachine> {
    HeavySlotBroker::new(HandMachine::new(1_000, Some(mem), Some(cpu)), HeavySlotConfig { max_slots, ..HEAVY_SLOT_DEFAULTS })
}

/// @covers KANBAN-114
#[test]
fn a_command_waits_while_the_line_is_full_and_a_stopped_one_gives_its_place_back() {
    let shared = Arc::new(Mutex::new(broker(20.0, 10.0, 1.0)));
    let line = Arc::new(HeavyCommandLine::new(Server(shared.clone()), 5_000.0, heavy_port(None, None)));
    let held = || lock(&shared).status().held.iter().map(|l| l.label.clone()).collect::<Vec<_>>();
    let pause = || tokio::time::sleep(Duration::from_millis(30));
    run(async {
        let first = line.acquire("tsc", None).await.expect("a place");
        let second = tokio::spawn({
            let line = line.clone();
            async move { line.acquire("bun test", None).await }
        });
        pause().await;
        assert!(!second.is_finished());
        assert_eq!(lock(&shared).status().waiting[0].label, "bun test");
        first.release();
        let second = second.await.expect("no panic").expect("a place");
        assert_eq!(held(), ["bun test"]);

        let (stop, stopped) = watch::channel(false);
        let waiting = tokio::spawn({
            let line = line.clone();
            async move { line.acquire("eslint", Some(stopped)).await.is_some() }
        });
        pause().await;
        stop.send_replace(true);
        assert!(!waiting.await.expect("no panic"));
        second.release();
        // The release is a task of its own: a loaded machine runs it late.
        let given_back = tokio::time::timeout(Duration::from_secs(5), async {
            while !held().is_empty() {
                pause().await;
            }
        });
        assert!(given_back.await.is_ok(), "still held: {:?}", held());
    });
}

#[test]
fn a_dead_process_frees_its_place_and_no_server_means_the_command_just_runs() {
    let mut b = broker(20.0, 10.0, 1.0);
    b.request("tsc", Some(77), None);
    lock(&b.machine.dead).push(77);
    assert!(matches!(b.request("next", None, None), HeavySlotAnswer::Granted { .. }));
    let client = ScriptedClient { question: json!({}), events: Events::default(), stop: Arc::new(watch::channel(false).0), gate: Arc::default() };
    assert!(run(HeavyCommandLine::new(client, 5_000.0, "1".into()).acquire("tsc", None)).is_none());
}

#[test]
fn the_real_machine_falls_back_to_the_free_memory_of_the_system() {
    let host = |platform, linux_mb, cpu| ServerMachine(Machine { platform, linux_mb, cpu, total_mem_bytes: 3e9, ..Machine::default() });
    let read = |m: ServerMachine<Machine>| (m.pressure().available_mem_gb, m.pressure().cpu_pct);
    assert_eq!(read(host("linux", Some(1000.0), Some(Ok(12.0)))), (Some(1.048576), Some(12.0)));
    assert_eq!(read(host("win32", None, None)), (Some(3.0), None));
    assert_eq!(read(host("linux", None, Some(Err("no sampler".into())))), (Some(3.0), None));
    assert!(pid_alive(i64::from(std::process::id())));
    assert!(!pid_alive(99_999_999) && !pid_alive(1 << 40));
}

#[test]
fn the_wait_and_the_port_are_read_as_javascript_reads_them() {
    let read = |raw| heavy_max_wait_ms(Some(raw));
    assert_eq!([read("0"), read(" "), read("1500.9"), read("0x10")], [0.0, 0.0, 1500.0, 16.0]);
    assert_eq!([heavy_max_wait_ms(None), read(""), read("-1"), read("Infinity"), read("10m")], [600_000.0; 5]);
    assert_eq!(heavy_port(Some(""), Some("4000")), "4000");
    assert_eq!(heavy_port(None, None), "3333");
}

// heavy-slot.test.ts

fn granted(answer: &HeavySlotAnswer) -> bool {
    matches!(answer, HeavySlotAnswer::Granted { .. })
}

fn id_of(answer: HeavySlotAnswer) -> String {
    match answer {
        HeavySlotAnswer::Granted { id, .. } | HeavySlotAnswer::Waiting { id, .. } => id,
    }
}

#[test]
fn places_are_priced_by_the_measured_memory() {
    let admitted = |gb: f64| {
        let mut b = broker(gb, 10.0, 50.0);
        (0..20).take_while(|_| granted(&b.request("c", None, None))).count()
    };
    assert_eq!([admitted(9.0), admitted(12.0), admitted(20.0)], [1, 2, 4]);
}

#[test]
fn a_waiter_starts_when_a_place_frees_dies_or_lapses() {
    let mut b = broker(20.0, 10.0, 2.0);
    let first = id_of(b.request("a", None, None));
    assert!(granted(&b.request("b", None, None)));
    let c = id_of(b.request("c", None, None));
    b.release(&first);
    assert!(granted(&b.request("c", None, Some(&c))));

    let mut b = broker(20.0, 10.0, 1.0);
    b.request("a", None, None);
    let c = id_of(b.request("b", None, None));
    *lock(&b.machine.now) += 100_000;
    assert!(granted(&b.request("b", None, Some(&c))));

    // A lease with a live pid outlives the renewal, up to the run cap.
    let mut b = broker(20.0, 10.0, 1.0);
    b.request("tsc", Some(777), None);
    let c = id_of(b.request("b", None, None));
    *lock(&b.machine.now) += 600_000;
    assert!(!granted(&b.request("b", None, Some(&c))));
    *lock(&b.machine.now) += 3_600_000;
    assert!(granted(&b.request("b", None, Some(&c))));
}

#[test]
fn memory_and_cpu_decide_and_a_silent_waiter_leaves() {
    let mut b = broker(3.0, 5.0, 2.0);
    assert!(granted(&b.request("a", None, None)));
    let second = id_of(b.request("b", None, None));
    lock(&b.machine.pressure).available_mem_gb = Some(20.0);
    assert!(granted(&b.request("b", None, Some(&second))));
    assert!(!granted(&broker(0.8, 5.0, 2.0).request("a", None, None)));
    assert!(!granted(&broker(20.0, 95.0, 2.0).request("a", None, None)));
    let mut b = broker(20.0, 5.0, 1.0);
    b.request("a", None, None);
    b.request("ghost", None, None);
    *lock(&b.machine.now) += 50_000;
    assert!(b.status().waiting.is_empty());
}

// heavy-command.matrix.test.ts, slot-acquired.test.ts

#[test]
fn heavy_commands_are_recognised_on_every_path() {
    let heavy = [
        r#"bun -e 'import {chromium} from "playwright"; await chromium.launch()'"#,
        r#"node -e "require('playwright').chromium.launch()""#,
        "bun test",
        "colima start",
        "npx next dev",
        "bun run next dev -p 3001",
    ];
    for c in heavy {
        for path in [c.to_string(), format!("npm run x # {c}\n{c}"), format!("bash -c '{}'", c.replace('\'', r"'\''")), format!("cd app && {c}")] {
            assert!(is_heavy_command(&path), "{path}");
        }
    }
    for c in ["bun run typecheck", "npx tsc --noEmit", "eslint .", "cargo tauri build", "cargo run --release", "cargo nextest run", "cargo +nightly build"] {
        assert!(is_heavy_command(c), "{c}");
    }
    for c in ["ls -la", "git status", "echo next developer", "colima status", "cargo fmt", "tsc --lsp", "cat package.json"] {
        assert!(!is_heavy_command(c), "{c}");
    }
    // A heavy command named in a text the program only reads or writes.
    for c in [
        r##"git grep "cargo test""##,
        "rg 'cargo test' .",
        r##"git commit -m "fix cargo test""##,
        r##"cd app && git grep -n "bun test" -- .github | head -20"##,
        r##"board-card "cargo test waits in the line""##,
        r##"echo "run bun test later" > notes.md"##,
        r##"x=$(grep -c "bun test" package.json)"##,
        r##"sed -i "s/bun test/bun run test/" README.md"##,
        "cat > notes.md <<'EOF'\nRun cargo test first.\nEOF",
        r##"git commit -m "$(cat <<'EOF'
fix: cargo test waits
EOF
)""##,
    ] {
        assert!(!is_heavy_command(c), "{c}");
    }
    // The same text where something runs it.
    for c in [
        r##"bash -c "cargo test""##,
        r##"ssh host "cargo test""##,
        r##"offload "cargo test""##,
        r##"node -e "require('child_process').execSync('bun test')""##,
        r##"echo "bun test" | sh"##,
        r##"git rebase -x "bun test" main"##,
        r##"echo "$(bun test)""##,
        r##"bash -c "$(echo 'bun test')""##,
        "bash <<'EOF'\ncargo test\nEOF",
        "cat > run.sh <<'EOF'\nbun test\nEOF\nbash run.sh",
        r##"git grep "x" && cargo test"##,
    ] {
        assert!(is_heavy_command(c), "{c}");
    }
    assert_eq!(heavy_label("  bun\n\ttest   x "), "bun test x");
}

/// The cases table, kept next to the turn host (`turn-host/src/heavy-command.cases.json`).
#[test]
fn the_line_looks_at_what_a_command_launches() {
    let table: serde_json::Value = serde_json::from_str(include_str!("../../../turn-host/src/heavy-command.cases.json")).unwrap();
    let mut wrong = Vec::new();
    for (list, expected) in [("light", false), ("replies", false), ("heavy", true)] {
        for c in table[list].as_array().unwrap().iter().map(|c| c.as_str().unwrap()) {
            if is_heavy_command(c) != expected {
                wrong.push(format!("{list}: {c}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn the_slot_line_printed_is_the_one_read() {
    let line = slot_acquired_line("test:unit", 612_400.0, None);
    assert_eq!(parse_slot_acquired(&format!("noise\n{line}\nnoise")), Some(612_000.0));
    assert_eq!(parse_slot_acquired(&slot_acquired_line("lint", 0.0, None)), Some(0.0));
    assert_eq!(parse_slot_acquired("[slot] lint: all 3 gate slots are busy, waiting for one."), None);
    let first = slot_acquired_line("typecheck", 0.0, Some("abc123"));
    assert_eq!(parse_slot_run(&format!("noise\n{first}\nmore")).map(|r| r.run), Some("abc123".into()));
    assert_eq!(parse_slot_run(&line), None);
    let again = slot_queued_again_line("typecheck", "abc123", "41", "42");
    let found = find_slot_queued_again(&format!("x\n{again}\n"), "abc123").expect("the line of this run");
    assert_eq!((found.pid, found.group), (41.0, 42.0));
    assert_eq!(find_slot_queued_again(&again, "fff000"), None);
    assert!(find_slot_reacquired(&first, "abc123").is_some());
    assert_eq!(find_slot_reacquired(&line, "abc123"), None);
}
