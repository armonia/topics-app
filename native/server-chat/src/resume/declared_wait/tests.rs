//! The twin of `server/services/declared-wait.test.ts`: the same reports, the same strip.
//! @covers OPENQ-14

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use super::*;
use crate::resume::open_questions::close_questions_answered_by;

const REAL_REPORT: &str = "**Esito:** 7 minuti attivi.\n\nNon chiuderla: aspetta il sì sulla prossima mossa.\n\nProssima mossa (cura, da decidere): correggo i 15 e2e in una PR? (consigliata: sì)";
const MIGRATION: &str = include_str!("../../../../../server/db/migrations/20261217105259-open-questions.sql");
const LATER_MS: i64 = 4_000_000_000_000;

struct NoPictures;

impl AskImages for NoPictures {
    fn clean_image_ref(&self, _: Option<&Value>) -> Option<String> {
        None
    }
    fn clean_image_refs(&self, _: Option<&Value>) -> Vec<String> {
        Vec::new()
    }
    fn question_image_count(&self, _: &[String], _: &Value) -> usize {
        0
    }
}

fn markers() -> Vec<String> {
    parse_decision_markers(None)
}

fn database() -> Connection {
    let db = Connection::open_in_memory().expect("database");
    db.execute_batch(MIGRATION).expect("migration");
    db.execute_batch(
        "CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, icon TEXT, archived INTEGER);
         CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, partial INTEGER, timestamp TEXT, sort_order INTEGER);
         CREATE TABLE tasks (assigned_topic_id TEXT);
         INSERT INTO topics VALUES ('t1', 'topic:one', 'MessageSquare', 0);",
    )
    .expect("schema");
    db
}

fn turn(db: &Connection, report: &str, by_person: bool, started_at_ms: i64) -> Reconciled {
    reconcile_declared_wait(db, &NoPictures, "t1", report, by_person, started_at_ms).expect("reconcile")
}

fn open(db: &Connection, topic: &str) -> Vec<Value> {
    list_open_questions(db, &NoPictures, topic).expect("list")
}

fn sentences(db: &Connection) -> Vec<String> {
    open(db, "t1").iter().map(|q| q["question"].as_str().unwrap_or_default().to_string()).collect()
}

fn ask(db: &Connection, question: &str, options: Value) -> String {
    let body = QuestionBody { options, ..Default::default() };
    let asked = ask_open_question(db, &NoPictures, "t1", question, &body).expect("ask");
    asked["id"].as_str().unwrap_or_default().to_string()
}

#[test]
fn a_decision_line_becomes_a_question_with_its_pick() {
    let got = declared_decision(REAL_REPORT, &markers()).expect("decision");
    assert_eq!(got.question, "correggo i 15 e2e in una PR?");
    assert_eq!(got.options, json!([{ "label": "Sì", "recommended": true }, { "label": "No" }]));

    for (line, question, pick) in [
        ("**Prossima mossa (rilascio, da decidere): pubblico?** (consigliata: no, prima la misura)", "pubblico?", json!({ "label": "No", "recommended": true, "description": "prima la misura" })),
        ("**Prossima mossa** (cura, da decidere): lancio? Consigliata: sì.", "lancio?", json!({ "label": "Sì", "recommended": true })),
        ("Prossima mossa (da decidere): unisco la #12? (consigliata: seguire la CI)", "unisco la #12?", json!({ "label": "seguire la CI", "recommended": true })),
        ("Next move (release, to decide): ship it? (recommended: yes)", "ship it?", json!({ "label": "Yes", "recommended": true })),
    ] {
        let got = declared_decision(line, &markers()).expect(line);
        assert_eq!(got.question, question, "{line}");
        let picked = got.options.as_array().and_then(|o| o.iter().find(|o| o["recommended"] == true));
        assert_eq!(picked, Some(&pick), "{line}");
    }
}

#[test]
fn nothing_for_the_person_is_no_question() {
    for report in [
        "Prossima mossa (seguito, da decidere): nessuna scelta per te, la verifica la lancio io.",
        "Prossima mossa (cura, fatta): corretto il test.",
        "```\nProssima mossa (cura, da decidere): x? (consigliata: sì)\n```",
    ] {
        assert_eq!(declared_decision(report, &markers()), None, "{report}");
    }
}

#[test]
fn the_marker_is_a_setting_with_a_default() {
    assert_eq!(parse_decision_markers(None), parse_decision_markers(Some("  \n ")));
    let line = "Next move (your call): ship it? (recommended: yes)";
    assert_eq!(declared_decision(line, &markers()), None);
    let got = declared_decision(line, &parse_decision_markers(Some("your call"))).expect("decision");
    assert_eq!(got.question, "ship it?");
}

#[test]
fn a_wait_is_the_persons_choice_not_other_waits_nor_quotes() {
    for report in ["Non chiuderla: aspetta la tua risposta, la coda.", "aspetta il tuo sì per la coda", "**Da decidere**\n1. x", "I am waiting for your answer."] {
        assert!(declares_wait(report), "{report}");
    }
    for report in ["Non chiuderla: aspetta la CI.", "Scrive «aspetta il tuo sì» a tutti.", "aspetta il silenzio", "Niente da decidere."] {
        assert!(!declares_wait(report), "{report}");
    }
}

#[test]
fn pinned_once_kept_by_the_same_line_replaced_by_a_newer_one() {
    let db = database();
    assert_eq!(turn(&db, REAL_REPORT, false, LATER_MS), Reconciled { changed: true, ask_agent: false });
    assert_eq!(turn(&db, REAL_REPORT, false, LATER_MS), Reconciled { changed: false, ask_agent: false });
    turn(&db, "Prossima mossa (rilascio, da decidere): pubblico? (consigliata: sì)", false, LATER_MS);
    assert_eq!(sentences(&db), ["pubblico?"]);
}

#[test]
fn a_machines_turn_leaves_it_the_persons_own_words_withdraw_it() {
    let db = database();
    turn(&db, REAL_REPORT, false, LATER_MS);
    turn(&db, "La CI è verde.", false, LATER_MS);
    assert_eq!(open(&db, "t1").len(), 1);
    assert!(turn(&db, "Fatto, corretti tutti.", true, LATER_MS).changed);
    assert!(open(&db, "t1").is_empty());
}

#[test]
fn an_answered_question_does_not_come_back_with_the_next_report() {
    let db = database();
    turn(&db, REAL_REPORT, false, LATER_MS);
    let q = open(&db, "t1").remove(0);
    // `openQuestionAnswerLead` of the client.
    let answer = format!("Answer to open question {} «{}»: yes", &q["id"].as_str().unwrap_or_default()[..8], q["question"].as_str().unwrap_or_default());
    assert_eq!(close_questions_answered_by(&db, &NoPictures, "topic:one", &answer).expect("close"), Some("t1".into()));
    assert_eq!(turn(&db, REAL_REPORT, false, LATER_MS), Reconciled { changed: false, ask_agent: false });
    assert!(open(&db, "t1").is_empty());
}

#[test]
fn the_question_the_agent_already_pinned_is_not_pinned_a_second_time() {
    let db = database();
    ask(&db, "Correggo i 15 e2e in una PR", json!([{ "label": "Ora" }]));
    turn(&db, REAL_REPORT, false, LATER_MS);
    let kept = open(&db, "t1");
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0]["options"], json!([{ "label": "Ora" }]));
}

#[test]
fn the_agents_own_question_wins_and_is_never_withdrawn_here() {
    let db = database();
    turn(&db, REAL_REPORT, false, LATER_MS);
    ask(&db, "Correggo i 15 test?", json!([]));
    turn(&db, REAL_REPORT, true, 0);
    assert_eq!(sentences(&db), ["Correggo i 15 test?"]);
    turn(&db, "Fatto.", true, LATER_MS);
    assert_eq!(sentences(&db), ["Correggo i 15 test?"]);
}

#[test]
fn a_wait_with_no_readable_question_goes_back_to_the_agent_only_when_nothing_is_pinned() {
    let db = database();
    let wait = "Non chiuderla: aspetta la tua risposta.";
    assert!(turn(&db, wait, false, LATER_MS).ask_agent);
    let id = ask(&db, "Quale?", json!([]));
    assert!(!turn(&db, wait, false, LATER_MS).ask_agent);
    close_open_question(&db, &NoPictures, "t1", &id, "answered").expect("close");
    assert!(!turn(&db, "Tutto fatto.", false, LATER_MS).ask_agent);
}

#[test]
fn our_own_request_is_recognised_as_the_turn_just_answered() {
    let db = database();
    assert!(!already_asked_to_pin(&db, "topic:one").expect("read"));
    db.execute("INSERT INTO messages VALUES ('topic:one', 'user', ?, 0, '', 1)", params![PIN_YOUR_QUESTION]).expect("insert");
    assert!(already_asked_to_pin(&db, "topic:one").expect("read"));
}

const NOW: &str = "2026-12-27T10:00:00.000Z";

fn add(db: &Connection, id: &str, content: &str, icon: &str, role: &str, partial: i64, timestamp: &str) {
    let key = format!("topic:{id}");
    db.execute("INSERT INTO topics VALUES (?, ?, ?, 0)", params![id, key, icon]).expect("topic");
    db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 1)", params![key, role, content, partial, timestamp]).expect("message");
}

fn boot(db: &Connection) -> Vec<String> {
    pin_missed_waits(db, &NoPictures, parse_time(NOW) as i64).expect("boot")
}

#[test]
fn after_a_restart_the_saved_reports_question_is_pinned_once() {
    let db = database();
    add(&db, "lost", REAL_REPORT, "MessageSquare", "assistant", 0, NOW);
    assert_eq!(boot(&db), ["lost"]);
    assert!(boot(&db).is_empty());
    assert_eq!(open(&db, "lost").len(), 1);
}

#[test]
fn an_answered_question_stays_answered_across_the_restart() {
    let db = database();
    add(&db, "done", REAL_REPORT, "MessageSquare", "assistant", 0, NOW);
    boot(&db);
    let id = open(&db, "done")[0]["id"].as_str().unwrap_or_default().to_string();
    close_open_question(&db, &NoPictures, "done", &id, "answered").expect("close");
    assert!(boot(&db).is_empty());
    assert!(open(&db, "done").is_empty());
}

#[test]
fn the_restart_leaves_channels_cards_unfinished_old_and_replied_chats_alone() {
    let db = database();
    add(&db, "channel", REAL_REPORT, "Discord", "assistant", 0, NOW);
    add(&db, "card", REAL_REPORT, "MessageSquare", "assistant", 0, NOW);
    db.execute("INSERT INTO tasks VALUES ('card')", []).expect("task");
    add(&db, "partial", REAL_REPORT, "MessageSquare", "assistant", 1, NOW);
    add(&db, "old", REAL_REPORT, "MessageSquare", "assistant", 0, "2026-01-01T00:00:00.000Z");
    add(&db, "replied", "sì", "MessageSquare", "user", 0, NOW);
    assert!(boot(&db).is_empty());
}

#[test]
fn the_decision_markers_are_the_ones_of_the_settings_column() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE app_settings (id INTEGER PRIMARY KEY, decision_markers TEXT); INSERT INTO app_settings VALUES (1, 'your call');").unwrap();
    assert_eq!(read_decision_markers(&db), parse_decision_markers(Some("your call")));
    db.execute("UPDATE app_settings SET decision_markers = NULL", []).unwrap();
    assert_eq!(read_decision_markers(&db), parse_decision_markers(None));
}
