//! `send-to` per chi lo chiama da un adattatore (i lavori a orario di Topics): una chiave = un messaggio solo, un
//! rifiuto delle regole d'uscita esce non-zero col motivo su stderr, `--fuori-turno` non lega l'invio a nessun turno.
//! Nessun messaggio parte davvero: si guarda solo la coda.
use jarvis_channels::store::{self, Db};
use std::path::{Path, PathBuf};
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

fn setup(name: &str) -> (PathBuf, Db) {
    let home = std::env::temp_dir().join(format!("channels-send-keyed-{name}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&home).unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    (home, db)
}

/// (exit code, stdout, stderr)
fn jc(home: &Path, args: &[&str]) -> (i32, String, String) {
    let out = Command::new(BIN).env("JARVIS_CHANNELS_HOME", home).env_remove("JARVIS_TURN_ID").env_remove("JARVIS_CRON_JOB").args(args).output().unwrap();
    (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
}

fn count(db: &Db) -> i64 {
    db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0)).unwrap()
}

#[test]
fn two_sends_with_the_same_key_leave_one_row_in_the_outbox() {
    let (home, db) = setup("key");
    let (code, out, _) = jc(&home, &["send-to", "discord", "1564", "--key", "job:1", "ciao"]);
    assert_eq!(code, 0, "{out}");
    let (code, out, _) = jc(&home, &["send-to", "discord", "1564", "--key", "job:1", "ciao"]);
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("già in coda"), "{out}");
    assert_eq!(count(&db), 1);
    // un'altra chiave è un altro messaggio
    jc(&home, &["send-to", "discord", "1564", "--key", "job:2", "ciao"]);
    assert_eq!(count(&db), 2);
}

#[test]
fn a_message_stopped_by_the_outgoing_rules_exits_non_zero_with_the_reason_and_queues_nothing() {
    let (home, db) = setup("refused");
    let (code, out, err) = jc(&home, &["send-to", "discord", "1564", "--key", "job:1", "NO_REPLY"]);
    assert_eq!(code, 3, "{out}");
    assert!(err.contains("non mandato") && err.contains("no_reply"), "{err}");
    assert_eq!(count(&db), 0);
}

#[test]
fn outside_a_turn_the_message_does_not_belong_to_the_open_turn_of_the_owner() {
    let (home, db) = setup("outside");
    db.lock()
        .unwrap()
        .execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('discord:1564:11', 'discord', '1564', '11', 'group', 'fai', 'pending', 1, '{\"owner\":true}')", [])
        .unwrap();
    let origin = |text: &str| -> String { db.lock().unwrap().query_row("SELECT origin FROM outbox WHERE text = ?1", [text], |r| r.get(0)).unwrap() };
    jc(&home, &["send-to", "discord", "1564", "dentro"]);
    assert!(origin("dentro").starts_with("manda:") && origin("dentro") != "manda:", "senza l'opzione resta com'è oggi: {}", origin("dentro"));
    let (code, out, _) = jc(&home, &["send-to", "discord", "1564", "--fuori-turno", "fuori"]);
    assert_eq!(code, 0, "{out}");
    assert_eq!(origin("fuori"), "manda:");
}

#[test]
fn a_flag_in_the_place_of_the_chat_is_refused_at_once_with_the_right_syntax() {
    let (home, db) = setup("flag-chat");
    let (code, out, err) = jc(&home, &["send-to", "discord", "--thread", "1000000000000000001", "prova"]);
    assert_eq!(code, 2, "{out}{err}");
    assert!(err.contains("--thread") && err.contains("jc send-to <canale> <chat>"), "{err}");
    assert_eq!(count(&db), 0);
    let (code, _, err) = jc(&home, &["send-to", "--thread", "discord", "1564", "prova"]);
    assert_eq!(code, 2, "{err}");
    assert_eq!(count(&db), 0);
}
