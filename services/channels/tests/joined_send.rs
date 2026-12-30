// 29/12, turns 1003554 and 1003555: the second message joined the turn of the first, and `jc s -t 1003555` answered
// «the turn does not exist or has been closed for more than 24 hours», six minutes after it. The answer was lost.
// Two messages, the second joined to the first, in both ways a message joins: merged while queued and steered into
// the turn in flight. No message really leaves: only the queue is looked at.
use jarvis_channels::store::{self, Db};
use std::path::{Path, PathBuf};
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

fn setup(name: &str) -> (PathBuf, Db) {
    let home = std::env::temp_dir().join(format!("channels-joined-send-{name}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&home).unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    (home, db)
}

fn message(db: &Db, id: i64, status: &str, error: Option<&str>) {
    db.lock()
        .unwrap()
        .execute(
            "INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta, error) VALUES (?1, 'whatsapp:5000@s.whatsapp.net:', 'whatsapp', '5000@s.whatsapp.net', 'dm', 'che succede?', ?2, ?3, '{\"owner\":true}', ?4)",
            (id, status, store::now_ms() - 6 * 60_000, error),
        )
        .unwrap();
}

/// (exit code, stderr)
fn jc(home: &Path, args: &[&str]) -> (i32, String) {
    let out = Command::new(BIN).env("JARVIS_CHANNELS_HOME", home).env_remove("JARVIS_TURN_ID").env_remove("JARVIS_GUEST_DIRS").args(args).output().unwrap();
    (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stderr).into_owned())
}

fn queued(db: &Db) -> Vec<(String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT chat, origin FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
}

/// @covers CHANNELS-JOINED-01
#[test]
fn an_answer_to_a_joined_message_reaches_the_chat_under_the_turn_that_took_it() {
    for (name, error) in [("merged", "turno:1003554"), ("steered", "steer:s1:preso"), ("steering", "steer:s1")] {
        for first in ["pending", "done"] {
            let (home, db) = setup(&format!("{name}-{first}"));
            message(&db, 1003554, first, None);
            message(&db, 1003555, "unito", Some(error));
            let (code, err) = jc(&home, &["send", "-t", "1003555", "ecco"]);
            assert_eq!(code, 0, "{name} {first}: {err}");
            assert_eq!(queued(&db), [("5000@s.whatsapp.net".to_string(), "invio:1003554".to_string())], "{name} {first}");
        }
    }
}

/// The same rules as for the turn that took it: closed for over an hour it asks for the destination.
/// @covers CHANNELS-JOINED-01
#[test]
fn a_joined_message_of_an_old_turn_is_refused_like_that_turn() {
    let (home, db) = setup("old");
    message(&db, 1003554, "done", None);
    message(&db, 1003555, "unito", Some("turno:1003554"));
    db.lock().unwrap().execute("UPDATE turns SET created = ?1", [store::now_ms() - 2 * 3_600_000]).unwrap();
    let (code, err) = jc(&home, &["send", "-t", "1003555", "ecco"]);
    assert_eq!(code, 3, "{err}");
    assert!(err.contains("1003554"), "{err}");
    assert!(queued(&db).is_empty());
}
