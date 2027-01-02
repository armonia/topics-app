//! The acceptance cases of the weight card, on a migrated database and the board's
//! own writer. @covers USAGE-41
//! @covers USAGE-42

use std::sync::Arc;

use topics_server_chat::checks::shared_consumption_tree::{ConsumptionNode, ConsumptionTreeAnswer, NodeState};
use topics_server_core::rusqlite::params;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use super::rules::{DAY_MS, EVERY};
use super::{readings, report, set_cap, tick, Reading};
use crate::wire::tasks::Board;
use crate::App;

const NOW: i64 = 1_800_000_000_000;

fn board(name: &str) -> Arc<Board> {
    let dir = std::env::temp_dir().join(format!("project-weight-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let path = database.opened().path.clone();
    database.close(&SystemEnv).unwrap();
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: dir.clone(),
        data_dir: dir.clone(),
        caller: Caller::unknown(),
        bun: bun.clone(),
        events: Events::new(bun),
    };
    let app = App::build(ctx, dir, 0);
    let board = app.services.get::<Board>();
    board.app.ctx.db.write_blocking(|c| c.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'Demo', 'demo', '/srv/demo', '', '')", [])).unwrap();
    board
}

/// `days` of one reading a day at this weight, ending `ago` days back.
fn learned(board: &Board, days: i64, ago: i64, mem: f64) {
    board
        .app
        .ctx
        .db
        .write_blocking(|c| {
            for day in ago..ago + days {
                c.execute("INSERT INTO project_weight_samples VALUES ('Demo', ?1, 0, 1.0, ?2)", params![NOW - day * DAY_MS, mem])?;
            }
            Ok(())
        })
        .unwrap();
}

fn weighing(mem: f64) -> Vec<Reading> {
    vec![Reading { project: "Demo".into(), working: false, cpu: 1.0, mem, top_cpu: None, top_mem: Some(("fake-server".into(), mem)) }]
}

/// `(status, archived)` of every card.
fn cards(board: &Board) -> Vec<(String, bool)> {
    board
        .app
        .ctx
        .db
        .read_blocking(|c| {
            let mut statement = c.prepare("SELECT status, archived = 1 FROM tasks")?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect()
        })
        .unwrap()
}

/// One reading every five minutes, from the `from`-th.
fn run(board: &Arc<Board>, from: i64, weights: &[f64]) {
    for (i, mem) in weights.iter().enumerate() {
        tick(board, NOW + (from + i as i64) * EVERY.as_millis() as i64, &weighing(*mem)).unwrap();
    }
}

async fn blocking(name: &'static str, case: impl FnOnce(Arc<Board>) + Send + 'static) {
    let board = board(name);
    tokio::task::spawn_blocking(move || case(board)).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn over_for_fifteen_minutes_opens_one_card_and_coming_back_closes_it() {
    blocking("open-close", |board| {
        learned(&board, 5, 1, 500.0);
        run(&board, 0, &[1200.0, 1200.0, 1200.0]);
        assert_eq!(cards(&board), vec![], "ten minutes are not fifteen");
        run(&board, 3, &[1200.0, 1200.0, 1200.0]);
        assert_eq!(cards(&board), vec![("backlog".to_string(), false)]);
        run(&board, 6, &[500.0]);
        assert_eq!(cards(&board), vec![("backlog".to_string(), true)]);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_single_spike_a_small_excess_and_learning_open_nothing() {
    blocking("quiet", |board| {
        learned(&board, 2, 1, 500.0);
        run(&board, 0, &[5000.0, 5000.0, 5000.0, 5000.0, 5000.0]);
        assert_eq!(cards(&board), vec![], "two days of readings: still learning");
    })
    .await;
    blocking("spike", |board| {
        learned(&board, 5, 1, 500.0);
        run(&board, 0, &[500.0, 5000.0, 500.0, 500.0, 500.0]);
        assert_eq!(cards(&board), vec![]);
        // Twice the normal, but under 300 MB more.
        run(&board, 5, &[790.0, 790.0, 790.0, 790.0, 790.0]);
        assert_eq!(cards(&board), vec![]);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_growth_and_a_hand_set_ceiling_are_still_caught() {
    blocking("growth", |board| {
        // The best week is eight weeks old at most; the last two weeks grew to 2 GB.
        learned(&board, 5, 30, 500.0);
        learned(&board, 13, 1, 2000.0);
        run(&board, 0, &[2000.0, 2000.0, 2000.0, 2000.0]);
        assert_eq!(cards(&board).len(), 1);
    })
    .await;
    blocking("ceiling", |board| {
        board.app.ctx.db.write_blocking(|c| set_cap(c, "Demo", None, Some(800.0))).unwrap();
        run(&board, 0, &[900.0, 900.0, 900.0, 900.0]);
        assert_eq!(cards(&board).len(), 1, "no learning is needed for a ceiling");
        let said = board.app.ctx.db.read_blocking(|c| Ok(report(c, NOW + DAY_MS).unwrap())).unwrap();
        assert_eq!((said["projects"][0]["status"].as_str(), said["projects"][0]["cap"]["memMB"].as_f64()), (Some("over"), Some(800.0)));
    })
    .await;
}

/// Moves everything read so far `days` back, as if the excess had gone on that long.
fn age(board: &Board, days: i64) {
    board
        .app
        .ctx
        .db
        .write_blocking(|c| {
            c.execute("UPDATE project_weight_samples SET at = at - ?1", [days * DAY_MS])?;
            c.execute("UPDATE project_weight_alerts SET over_since = over_since - ?1", [days * DAY_MS])?;
            Ok(())
        })
        .unwrap();
}

/// What the Processes view says beside a project's name. @covers USAGE-43
#[tokio::test]
async fn the_report_says_which_weight_is_over_and_against_what() {
    blocking("against", |board| {
        let row = |at: i64| board.app.ctx.db.read_blocking(|c| Ok(report(c, at).unwrap())).unwrap()["projects"][0].clone();
        learned(&board, 5, 1, 400.0);
        run(&board, 0, &[420.0]);
        assert_eq!((row(NOW)["status"].as_str(), row(NOW)["over"].clone()), (Some("normal"), serde_json::json!([])));
        run(&board, 1, &[1600.0]);
        assert_eq!(row(NOW + DAY_MS)["over"], serde_json::json!([{ "cause": "mem", "value": 1600.0, "basis": "usual", "reference": 400.0 }]));
        board.app.ctx.db.write_blocking(|c| set_cap(c, "Demo", None, Some(1000.0))).unwrap();
        assert_eq!(row(NOW + DAY_MS)["over"][0]["basis"].as_str(), Some("cap"));
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_excess_that_lasts_for_weeks_keeps_its_card_open() {
    for (name, days) in [("weeks", 20), ("months", 70)] {
        blocking(name, move |board| {
            learned(&board, 5, 1, 500.0);
            run(&board, 0, &[1200.0, 1200.0, 1200.0, 1200.0]);
            age(&board, days);
            // The last reading stays old too: a Mac that slept leaves such a hole.
            run(&board, 4, &[1200.0, 1200.0, 1200.0, 1200.0]);
            assert_eq!(cards(&board), vec![("backlog".to_string(), false)], "still over after {days} days");
        })
        .await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_state_not_learned_yet_does_not_say_the_weight_went_back() {
    blocking("unlearned-state", |board| {
        learned(&board, 5, 1, 500.0);
        run(&board, 0, &[1200.0, 1200.0, 1200.0, 1200.0]);
        let mut at_work = weighing(1200.0);
        at_work[0].working = true;
        tick(&board, NOW + 4 * EVERY.as_millis() as i64, &at_work).unwrap();
        assert_eq!(cards(&board), vec![("backlog".to_string(), false)]);
    })
    .await;
}

fn node(kind: &'static str, title: &str, mem: f64, children: Vec<ConsumptionNode>) -> ConsumptionNode {
    let mut node = ConsumptionNode::new(title, kind);
    (node.title, node.mem_mb, node.cpu_pct, node.children) = (Some(title.to_string()), Some(mem), Some(1.0), children);
    node
}

#[test]
fn a_compile_and_the_servers_share_are_not_the_projects_weight() {
    let mut chat = node(
        "chat",
        "A chat",
        9999.0,
        vec![
            node("command", "cargo test -p demo", 4000.0, vec![node("process", "rustc", 4000.0, vec![])]),
            node("command", "node server.js", 200.0, vec![node("process", "node", 200.0, vec![])]),
            node("share", "engine", 700.0, vec![]),
        ],
    );
    chat.state = Some(NodeState::Working);
    let root = node("machine", "machine", 0.0, vec![node("project", "Demo", 0.0, vec![chat])]);
    let tree = ConsumptionTreeAnswer { at: 0, window_s: Some(60.0), root: Some(root), over_pct: None };
    let read = readings(&tree, 8.0).unwrap();
    assert_eq!((read[0].mem, read[0].cpu, read[0].working), (200.0, 8.0, true));
    assert_eq!(read[0].top_mem, Some(("node".to_string(), 200.0)));
    assert_eq!(readings(&ConsumptionTreeAnswer { window_s: None, ..tree }, 8.0), None);
}

/// An agent's command as `ps` prints it: the shell's preamble, longer than a title, then the work.
const PREAMBLE: &str = "/bin/bash -lc source '/var/folders/d8/0rlg1q2x64gbx/T/topics-signal-guard-rs-666b234a4f7b/preamble.sh' '/work/trees/demo/quiet-otter'; export NODE_OPTIONS=\"--require=/work/setup/preload.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}\"\\012";

#[test]
fn a_test_run_behind_an_agents_shell_preamble_is_not_the_projects_weight() {
    let command = |work: &str, mem: f64| {
        let line = format!("{PREAMBLE}{work}");
        let mut command = node("command", &line[..140], mem, vec![node("process", "bun", mem, vec![])]);
        command.line = Some(line);
        command
    };
    let chat = node("chat", "A chat", 0.0, vec![command("bun test tests/unit", 4000.0), command("bun server.ts", 200.0)]);
    let root = node("machine", "machine", 0.0, vec![node("project", "Demo", 0.0, vec![chat])]);
    let tree = ConsumptionTreeAnswer { at: 0, window_s: Some(60.0), root: Some(root), over_pct: None };
    assert_eq!(readings(&tree, 8.0).unwrap()[0].mem, 200.0);
}
