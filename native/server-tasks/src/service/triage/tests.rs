//! Placement triage on a migrated database: what is applied, what waits for a
//! decision, what is never touched, and how each choice is undone.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::{Decision, Mode};
use crate::fake::FakePorts;
use crate::service::write::tests::database;
use crate::TaskService;

const T0: &str = "2026-12-23T10:00:00.000Z";
const OLD: &str = "2026-12-23T08:00:00.000Z";

fn sql(db: &Connection, statement: &str) {
    db.execute_batch(statement).unwrap();
}

/// A board with two areas and no version.
fn board() -> Connection {
    let db = database();
    sql(&db, &format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/w/p', '{T0}', '{T0}');
         INSERT INTO plan_areas (id, project_id, name, position, created_at, updated_at) VALUES
           ('front', 'p', 'Front', 0, '{T0}', '{T0}'), ('back', 'p', 'Back', 1, '{T0}', '{T0}');"
    ));
    db
}

/// The same board with the version `Next` open on `Front`, holding card `seed`.
fn with_version() -> Connection {
    let db = board();
    sql(&db, &format!(
        "INSERT INTO plan_milestones (id, area_id, title, created_at, updated_at) VALUES ('m', 'front', 'Next', '{T0}', '{T0}');"
    ));
    add(&db, "seed", "todo");
    sql(&db, &format!("INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('seed', 'm', '{T0}')"));
    db
}

fn add(db: &Connection, id: &str, status: &str) {
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?1, 'p', ?1, ?2, ?3, ?3)",
        [id, status, OLD],
    )
    .unwrap();
}

fn column(db: &Connection, id: &str, name: &str) -> Option<String> {
    db.query_row(&format!("SELECT CAST({name} AS TEXT) FROM tasks WHERE id = ?1"), [id], |r| r.get(0)).unwrap()
}

fn version_of(db: &Connection, id: &str) -> Option<String> {
    super::facts::place_of(&TaskService::new(db, &FakePorts::at(T0)), id).unwrap().version
}

/// One round over the cards queued, the model answering `answer`.
fn round(db: &Connection, answer: Value) -> Vec<Decision> {
    let ports = FakePorts::at(T0);
    // Ids of one round must not repeat those of the rounds before.
    let made: i64 = db.query_row("SELECT COUNT(*) FROM triage_decisions", [], |r| r.get(0)).unwrap();
    ports.ids.store(made as usize * 10, std::sync::atomic::Ordering::SeqCst);
    let svc = TaskService::new(db, &ports);
    let ids: Vec<String> = svc.triage_due("9999", 100).unwrap().into_iter().map(|d| d.1).collect();
    let request = svc.triage_request("p", &ids, false).unwrap();
    let choices = svc.triage_decide(&request, &answer.to_string()).unwrap();
    let out = svc.triage_execute("p", &choices).unwrap();
    svc.triage_settled(&request).unwrap();
    out
}

fn name(name: &str) -> Value {
    json!({ "name": name, "why": format!("because {name}") })
}

fn card(id: &str) -> Value {
    json!({ "id": id, "why": format!("because {id}") })
}

fn of<'a>(decisions: &'a [Decision], kind: &str) -> &'a Decision {
    decisions.iter().find(|d| d.kind == kind).unwrap_or_else(|| panic!("no {kind} in {decisions:?}"))
}

fn queued(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM triage_queue", [], |r| r.get(0)).unwrap()
}

fn set_modes(db: &Connection, modes: Value) {
    crate::side::cards::workflow::write_workflow_rules(db, "p", &json!({ "triage": modes }), T0).unwrap();
}

#[test]
fn a_card_born_with_no_version_receives_one_with_its_why_and_undo_takes_it_back() {
    let db = with_version();
    add(&db, "new", "backlog");
    assert!(queued(&db) >= 1, "the insert queues the card");
    let made = round(&db, json!([{ "id": "new", "version": name("Next"), "branch": name("Back") }]));
    assert_eq!(version_of(&db, "new").as_deref(), Some("Next"));
    let version = of(&made, "version");
    assert_eq!((version.state.as_str(), version.reason.as_str()), ("applied", "because Next"));
    assert_eq!(of(&made, "branch").state, "applied");
    let line: String = db.query_row("SELECT content FROM task_comments WHERE task_id = 'new' ORDER BY rowid LIMIT 1", [], |r| r.get(0)).unwrap();
    assert!(line.contains("because Next"), "{line}");
    assert_eq!(queued(&db), 0);

    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    svc.triage_undo("p", &version.id, "user").unwrap();
    assert_eq!(version_of(&db, "new"), None);
    // The branch created for it goes too, and the choice is not made again.
    let back: i64 = db.query_row("SELECT COUNT(*) FROM plan_milestones WHERE area_id = 'back'", [], |r| r.get(0)).unwrap();
    assert_eq!(back, 0);
    sql(&db, "UPDATE tasks SET text = 'renamed' WHERE id = 'new'");
    round(&db, json!([{ "id": "new", "version": name("Next") }]));
    assert_eq!(version_of(&db, "new"), None);
}

#[test]
fn the_model_reads_what_each_version_holds_and_which_one_is_current() {
    let db = with_version();
    sql(&db, &format!(
        "INSERT INTO plan_milestones (id, area_id, title, created_at, updated_at) VALUES ('early', 'back', 'Later', '{OLD}', '{OLD}');
         UPDATE tasks SET text = 'Faster start' WHERE id = 'seed';"
    ));
    for (id, status) in [("second", "todo"), ("finished", "done"), ("elsewhere", "todo"), ("new", "backlog")] {
        add(&db, id, status);
    }
    sql(&db, &format!(
        "INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES
           ('second', 'm', '{T0}'), ('finished', 'm', '{T0}'), ('elsewhere', 'early', '{T0}');"
    ));
    let ports = FakePorts::at(T0);
    let prompt = TaskService::new(&db, &ports).triage_request("p", &["new".into()], false).unwrap().prompt;
    let section = |from: &str, to: &str| prompt.split_once(&format!("\n{from}\n")).unwrap().1.split_once(&format!("\n{to}\n")).unwrap().0.to_string();
    let versions = section("OPEN VERSIONS", "CURRENT VERSION");
    assert!(versions.contains("- Next | 2 open cards: ") && versions.contains("Faster start") && versions.contains("second"), "{versions}");
    assert!(!versions.contains("finished"), "{versions}");
    assert!(versions.contains("- Later | 1 open cards: elsewhere"), "{versions}");
    assert_eq!(section("CURRENT VERSION", "PROPOSED VERSIONS"), "- Next");
    // A list closed to new cards stays the fullest: the newest ones say where work goes.
    for n in 0..14 {
        let (id, version) = (format!("filler{n}"), if n < 8 { "m" } else { "early" });
        add(&db, &id, "todo");
        sql(&db, &format!(
            "UPDATE tasks SET created_at = '2099-01-01T00:00:{n:02}.000Z' WHERE id = '{id}';
             INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('{id}', '{version}', '{T0}');"
        ));
    }
    let prompt = TaskService::new(&db, &ports).triage_request("p", &["new".into()], false).unwrap().prompt;
    assert!(prompt.contains("- Next | 10 open cards") && prompt.contains("- Later | 7 open cards"), "{prompt}");
    assert!(prompt.contains("CURRENT VERSION\n- Later\n"), "{prompt}");
}

#[test]
fn with_propose_the_card_stays_out_until_accepted() {
    let db = with_version();
    set_modes(&db, json!({ "version": "propose" }));
    add(&db, "new", "backlog");
    let made = round(&db, json!([{ "id": "new", "version": name("Next"), "branch": name("Back") }]));
    assert_eq!(version_of(&db, "new"), None);
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let pending = svc.triage_list("p", "proposed", Some("new")).unwrap();
    assert_eq!(pending.len(), 2, "{pending:?}");
    svc.triage_accept("p", &of(&made, "version").id, None, "user", &HashSet::new()).unwrap();
    // The branch waiting beside it follows, the board applies branches.
    let place = super::facts::place_of(&svc, "new").unwrap();
    assert_eq!((place.version.as_deref(), place.area.as_deref()), (Some("Next"), Some("back")));
    let twice = svc.triage_accept("p", &of(&made, "version").id, None, "user", &HashSet::new());
    assert_eq!(twice.unwrap_err().code, "conflict");
}

#[test]
fn a_new_board_proposes_everything_and_a_person_overrides() {
    let db = board();
    let ports = FakePorts::at(T0);
    let modes = TaskService::new(&db, &ports).triage_modes("p").unwrap();
    assert_eq!([modes.version, modes.branch, modes.dependency, modes.duplicate, modes.new_version], [Mode::Propose; 5]);
    set_modes(&db, json!({ "dependency": "apply", "duplicate": "off" }));
    let modes = TaskService::new(&db, &ports).triage_modes("p").unwrap();
    assert_eq!((modes.dependency, modes.duplicate, modes.version), (Mode::Apply, Mode::Off, Mode::Propose));
    let with = with_version();
    let modes = TaskService::new(&with, &ports).triage_modes("p").unwrap();
    assert_eq!([modes.version, modes.branch, modes.dependency], [Mode::Apply; 3]);
    assert_eq!([modes.duplicate, modes.new_version, modes.close_version, modes.move_date], [Mode::Propose; 4]);
}

#[test]
fn a_card_stopped_for_a_written_reason_is_placed_but_never_moved() {
    let db = with_version();
    add(&db, "night", "todo");
    add(&db, "pr", "in_progress");
    add(&db, "asked", "todo");
    sql(&db, "UPDATE tasks SET wake_at = '2026-12-23T23:00:00.000Z' WHERE id = 'night';
              UPDATE tasks SET delivery_branch = 'topics/x' WHERE id = 'pr';
              UPDATE tasks SET dispatch_state = 'needs_input' WHERE id = 'asked';");
    let before: Vec<_> = ["night", "pr", "asked"].iter().map(|id| (column(&db, id, "status"), column(&db, id, "archived"), column(&db, id, "blocked_by_task_id"))).collect();
    let answer = |id: &str| json!({ "id": id, "version": name("Next"), "waitFor": [card("seed")], "duplicateOf": card("seed") });
    let made = round(&db, json!([answer("night"), answer("pr"), answer("asked")]));
    assert!(made.iter().all(|d| d.kind == "version"), "{made:?}");
    for (id, was) in ["night", "pr", "asked"].iter().zip(before) {
        assert_eq!((column(&db, id, "status"), column(&db, id, "archived"), column(&db, id, "blocked_by_task_id")), was, "{id}");
        assert_eq!(version_of(&db, id).as_deref(), Some("Next"), "{id}");
    }
}

#[test]
fn a_duplicate_is_only_proposed_until_a_person_says_otherwise() {
    let db = with_version();
    add(&db, "twin", "backlog");
    sql(&db, "UPDATE tasks SET created_at = '2026-12-23T09:00:00.000Z' WHERE id = 'twin'");
    let made = round(&db, json!([{ "id": "twin", "duplicateOf": card("seed") }]));
    assert_eq!(of(&made, "duplicate").state, "proposed");
    assert_eq!(column(&db, "twin", "archived").as_deref(), Some("0"));
}

#[test]
fn a_dependency_and_a_duplicate_are_applied_and_undone() {
    let db = with_version();
    set_modes(&db, json!({ "duplicate": "apply" }));
    add(&db, "later", "backlog");
    add(&db, "twin", "backlog");
    sql(&db, "UPDATE tasks SET created_at = '2026-12-23T09:00:00.000Z' WHERE id = 'twin'");
    let made = round(&db, json!([
        { "id": "later", "waitFor": [card("seed")] },
        { "id": "twin", "duplicateOf": card("seed"), "waitFor": [card("later")] },
    ]));
    assert_eq!(column(&db, "later", "blocked_by_task_id").as_deref(), Some("seed"));
    assert_eq!(column(&db, "twin", "archived").as_deref(), Some("1"));
    assert_eq!(column(&db, "twin", "blocked_by_task_id"), None);
    let ports = FakePorts::at(T0);
    ports.ids.store(900, std::sync::atomic::Ordering::SeqCst);
    let svc = TaskService::new(&db, &ports);
    svc.triage_undo("p", &of(&made, "dependency").id, "user").unwrap();
    assert_eq!(column(&db, "later", "blocked_by_task_id"), None);
    svc.triage_undo("p", &of(&made, "duplicate").id, "user").unwrap();
    assert_eq!(column(&db, "twin", "archived").as_deref(), Some("0"));
}

#[test]
fn a_ring_is_never_written() {
    let db = with_version();
    add(&db, "a", "backlog");
    add(&db, "b", "backlog");
    round(&db, json!([{ "id": "a", "waitFor": [card("b")] }, { "id": "b", "waitFor": [card("a")] }]));
    let edges: i64 = db.query_row("SELECT COUNT(*) FROM task_dependencies", [], |r| r.get(0)).unwrap();
    assert_eq!(edges, 1);
}

#[test]
fn a_theme_with_no_open_version_becomes_a_proposal_and_accepting_opens_it() {
    let db = with_version();
    add(&db, "one", "backlog");
    add(&db, "two", "backlog");
    add(&db, "odd", "backlog");
    let made = round(&db, json!([
        { "id": "one", "theme": name("Billing"), "branch": name("Back") },
        { "id": "two", "theme": name("billing") },
        { "id": "odd" },
    ]));
    let proposal = of(&made, "new_version");
    assert_eq!((proposal.state.as_str(), proposal.value["name"].as_str()), ("proposed", Some("Billing")));
    let inside: Vec<&str> = proposal.value["branches"].as_array().unwrap().iter()
        .flat_map(|b| b["cards"].as_array().unwrap()).filter_map(|c| c["id"].as_str()).collect();
    assert_eq!(inside, ["one", "two"]);
    let out = proposal.value["excluded"].as_array().unwrap();
    assert!(out.iter().any(|c| c["id"] == "odd" && c["why"].as_str().is_some_and(|w| !w.is_empty())), "{out:?}");
    assert_eq!(version_of(&db, "one"), None);

    let ports = FakePorts::at(T0);
    ports.ids.store(900, std::sync::atomic::Ordering::SeqCst);
    let svc = TaskService::new(&db, &ports);
    assert_eq!(svc.triage_unplaced("p").unwrap(), 1);
    svc.triage_accept("p", &proposal.id, None, "user", &HashSet::new()).unwrap();
    assert_eq!(version_of(&db, "one").as_deref(), Some("Billing"));
    assert_eq!(version_of(&db, "two").as_deref(), Some("Billing"));
    svc.triage_undo("p", &proposal.id, "user").unwrap();
    assert_eq!((version_of(&db, "one"), version_of(&db, "two")), (None, None));
}

#[test]
fn a_version_with_a_card_not_published_is_never_closed() {
    let db = with_version();
    sql(&db, "UPDATE tasks SET status = 'done', completed_at = '2026-12-23T09:00:00.000Z' WHERE id = 'seed'");
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    assert_eq!(svc.triage_finished_cards("p").unwrap(), ["seed"]);
    assert!(svc.triage_versions("p", &HashSet::new()).unwrap().is_empty(), "merged is not published");
    let published = HashSet::from(["seed".to_string()]);
    let made = svc.triage_versions("p", &published).unwrap();
    let close = of(&made, "close_version");
    assert_eq!(close.state, "proposed");
    // Published no more by the time it is accepted: refused.
    assert_eq!(svc.triage_accept("p", &close.id, None, "user", &HashSet::new()).unwrap_err().code, "conflict");
    svc.triage_accept("p", &close.id, None, "user", &published).unwrap();
    let status = |db: &Connection| -> String { db.query_row("SELECT status FROM plan_milestones WHERE id = 'm'", [], |r| r.get(0)).unwrap() };
    assert_eq!(status(&db), "done");
    assert!(svc.triage_boards_with_versions().unwrap().is_empty());
    svc.triage_undo("p", &close.id, "user").unwrap();
    assert_eq!(status(&db), "open");
}

#[test]
fn a_date_the_pace_no_longer_reaches_is_proposed_and_moved_only_on_accept() {
    let db = with_version();
    sql(&db, "UPDATE plan_milestones SET target_date = '2026-12-23'");
    for n in 0..6 {
        let id = format!("d{n}");
        add(&db, &id, "done");
        sql(&db, &format!(
            "UPDATE tasks SET completed_at = '2026-12-23T0{n}:00:00.000Z' WHERE id = '{id}';
             INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('{id}', 'm', '{T0}')"
        ));
    }
    for n in 0..30 {
        let id = format!("o{n}");
        add(&db, &id, "todo");
        sql(&db, &format!("INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('{id}', 'm', '{T0}')"));
    }
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let made = svc.triage_versions("p", &HashSet::new()).unwrap();
    let date = |db: &Connection| -> String { db.query_row("SELECT target_date FROM plan_milestones", [], |r| r.get(0)).unwrap() };
    assert_eq!((of(&made, "move_date").state.as_str(), date(&db).as_str()), ("proposed", "2026-12-23"));
    svc.triage_accept("p", &made[0].id, None, "user", &HashSet::new()).unwrap();
    assert!(date(&db).as_str() > "2026-12-23");
}

#[test]
fn an_unchanged_card_is_not_read_again_and_a_changed_one_is() {
    let db = with_version();
    add(&db, "new", "backlog");
    round(&db, json!([]));
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let ids = vec!["new".to_string()];
    sql(&db, "UPDATE tasks SET status = 'todo' WHERE id = 'new'");
    assert!(svc.triage_request("p", &ids, false).unwrap().is_empty());
    sql(&db, "UPDATE tasks SET description = 'more' WHERE id = 'new'");
    assert!(!svc.triage_request("p", &ids, false).unwrap().is_empty());
}

#[test]
fn a_version_a_person_reopens_is_open_again_for_the_triage() {
    let db = with_version();
    sql(&db, "UPDATE tasks SET status = 'done', completed_at = '2026-12-23T09:00:00.000Z' WHERE id = 'seed'");
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let published = HashSet::from(["seed".to_string()]);
    let close = of(&svc.triage_versions("p", &published).unwrap(), "close_version").id.clone();
    svc.triage_accept("p", &close, None, "user", &published).unwrap();
    assert!(svc.triage_finished_cards("p").unwrap().is_empty());
    // What the panel writes to reopen it: the status of its milestones, nothing else.
    sql(&db, "UPDATE plan_milestones SET status = 'open' WHERE id = 'm'");
    assert_eq!(svc.triage_finished_cards("p").unwrap(), ["seed"]);
}

#[test]
fn a_date_of_a_version_with_no_area_is_read_and_moved_too() {
    let db = board();
    for n in 0..6 {
        let id = format!("d{n}");
        add(&db, &id, "done");
        sql(&db, &format!(
            "UPDATE tasks SET completed_at = '2026-12-23T0{n}:00:00.000Z' WHERE id = '{id}';
             INSERT INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES ('{id}', 'p', 'Free', '{T0}')"
        ));
    }
    for n in 0..30 {
        let id = format!("o{n}");
        add(&db, &id, "todo");
        sql(&db, &format!("INSERT INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES ('{id}', 'p', 'Free', '{T0}')"));
    }
    sql(&db, "INSERT INTO plan_version_dates (project_id, title_key, target_date) VALUES ('p', 'free', '2026-12-23')");
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let made = svc.triage_versions("p", &HashSet::new()).unwrap();
    let moved = of(&made, "move_date").id.clone();
    svc.triage_accept("p", &moved, None, "user", &HashSet::new()).unwrap();
    let date = |db: &Connection| -> String { db.query_row("SELECT target_date FROM plan_version_dates", [], |r| r.get(0)).unwrap() };
    assert!(date(&db).as_str() > "2026-12-23");
    svc.triage_undo("p", &moved, "user").unwrap();
    assert_eq!(date(&db), "2026-12-23");
}

/// What the migration marks: the cards open when the triage was switched on.
fn open_before_the_switch_on(db: &Connection) {
    sql(db, "UPDATE triage_queue SET first_pass = 1");
}

#[test]
fn the_cards_open_at_the_first_switch_on_are_only_proposed_and_stay_so() {
    let db = with_version();
    add(&db, "old", "todo");
    add(&db, "twin", "backlog");
    open_before_the_switch_on(&db);
    let answer = json!([
        { "id": "old", "version": name("Next"), "branch": name("Front"), "waitFor": [{ "id": "seed", "why": "needs it" }] },
        { "id": "twin", "theme": name("Later") },
    ]);
    let made = round(&db, answer);
    assert!(made.iter().all(|d| d.state == "proposed"), "{made:?}");
    assert_eq!(version_of(&db, "old"), None);
    assert_eq!(column(&db, "old", "blocked_by_task_id"), None);

    // Read again after a change: what waits for a person still waits.
    sql(&db, "UPDATE tasks SET text = 'old, edited' WHERE id = 'old'");
    let again = round(&db, json!([{ "id": "old", "version": name("Next") }]));
    assert!(again.iter().all(|d| d.state == "proposed"), "{again:?}");
    assert_eq!(version_of(&db, "old"), None);

    // A card born afterwards is placed as the board says.
    add(&db, "born", "todo");
    round(&db, json!([{ "id": "born", "version": name("Next") }]));
    assert_eq!(version_of(&db, "born").as_deref(), Some("Next"));
}

/// «Apply» on duplicates closes an agent's card and never a request of the owner, which stays a proposal.
#[test]
fn with_apply_a_duplicate_the_owner_asked_for_is_still_only_proposed() {
    let db = with_version();
    set_modes(&db, json!({ "duplicate": "apply" }));
    add(&db, "twin", "backlog");
    add(&db, "asked", "backlog");
    sql(&db, "UPDATE tasks SET created_at = '2026-12-23T09:00:00.000Z' WHERE id IN ('twin', 'asked');
              UPDATE tasks SET created_by = 'human' WHERE id = 'asked';");
    let made = round(&db, json!([
        { "id": "twin", "duplicateOf": card("seed") },
        { "id": "asked", "duplicateOf": card("seed") },
    ]));
    // By card and not by position: two cards queued in the same millisecond go by id.
    let state = |id: &str| made.iter().find(|d| d.kind == "duplicate" && d.task_id.as_deref() == Some(id)).map(|d| d.state.as_str());
    assert_eq!((state("twin"), state("asked")), (Some("applied"), Some("proposed")));
    assert_eq!(column(&db, "twin", "archived").as_deref(), Some("1"));
    assert_eq!(column(&db, "asked", "archived").as_deref(), Some("0"));
}

/// The owner's request as the triage sees it: a card a person opened, and the open card it repeats.
#[test]
fn the_triage_refuses_a_duplicate_of_the_owners_request_and_the_owner_accepts_it() {
    use super::apply::enact;
    use super::TRIAGE_AUTHOR;

    let db = board();
    sql(&db, &format!(
        "UPDATE people SET display_name = 'Attilio Cianci' WHERE id = (SELECT person_id FROM installation_owners WHERE is_default = 1);
         INSERT INTO tasks (id, project_id, text, status, created_by, created_at, updated_at) VALUES
           ('orig', 'p', 'Attiva il banner di benvenuto sulla pagina home', 'todo', 'agent', '{OLD}', '{OLD}'),
           ('dup', 'p', 'Attiva il banner di benvenuto sulla pagina home', 'todo', 'human', '{OLD}', '{OLD}');"
    ));
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let value = json!({ "of": { "id": "orig" } });

    let refused = enact(&svc, "p", "dup", "duplicate", &value, TRIAGE_AUTHOR).unwrap_err();
    assert_eq!(refused.code, "archive_needs_owner_quote");
    assert_eq!(column(&db, "dup", "archived").as_deref(), Some("0"), "the triage leaves the owner's card alone");

    let owner: String = db.query_row("SELECT person_id FROM installation_owners WHERE is_default = 1", [], |r| r.get(0)).unwrap();
    enact(&svc, "p", "dup", "duplicate", &value, &owner).unwrap();
    assert_eq!(column(&db, "dup", "archived").as_deref(), Some("1"), "the owner's own accept passes without a note");
}

#[test]
fn undoing_the_last_placement_of_a_version_takes_its_conversation_with_it() {
    let db = with_version();
    add(&db, "new", "backlog");
    let made = round(&db, json!([{ "id": "new", "version": name("Next"), "branch": name("Back") }]));
    sql(&db, &format!(
        "DELETE FROM plan_milestones WHERE id = 'm';
         INSERT INTO plan_version_comments (id, project_id, title_key, author, content, created_at) VALUES ('c', 'p', 'next', 'user', 'old talk', '{T0}');"
    ));
    let ports = FakePorts::at(T0);
    TaskService::new(&db, &ports).triage_undo("p", &of(&made, "version").id, "user").unwrap();
    let left: i64 = db.query_row("SELECT COUNT(*) FROM plan_version_comments", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0);
}
