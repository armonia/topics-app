#![cfg(unix)]
//! 14/12: a guest's `jc s "MEDIA:<path>"` became an attachment with only a `canonicalize`: a canary in `~/.ssh` ended in
//! the queue as the file of the message, and the channel reads the file at delivery. In a walled turn a `MEDIA:` line
//! never attaches anything, not even a file of the turn's folders: `send` drops it, tells the guest and logs it (the
//! queue would attach it otherwise). A guest's files leave only by
//! `send --file`, which the bridge checks and copies. The owner's `send` is unchanged. Runs the real binary on a database
//! on file.
use jarvis_channels::store::{self, Db};
use std::path::PathBuf;
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

struct Setup {
    home: PathBuf,
    db: Db,
    work: PathBuf,
    outside: PathBuf,
    attachment: PathBuf,
}

fn setup(name: &str) -> Setup {
    let home = std::env::temp_dir().join(format!("channels-guest-media-{name}-{}-{}", std::process::id(), store::now_ms()));
    let (work, out_dir, media_in) = (home.join("progetti"), home.join("fuori"), home.join("media").join("in"));
    for d in [&work, &out_dir, &media_in] {
        std::fs::create_dir_all(d).unwrap();
    }
    let home = std::fs::canonicalize(&home).unwrap();
    let write = |p: PathBuf, s: &str| {
        std::fs::write(&p, s).unwrap();
        std::fs::canonicalize(p).unwrap()
    };
    let outside = write(home.join("fuori").join("segreto.txt"), "SEGRETO");
    let attachment = write(home.join("media").join("in").join("foto.jpg"), "foto del turno");
    write(home.join("progetti").join("dentro.txt"), "dentro");
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    Setup { work: home.join("progetti"), home, db, outside, attachment }
}

/// (exit code, stdout) of `send` in turn 77 of a Discord chat, with the environment the bridge gives a walled turn
/// (`guest`) or the owner's (none).
fn send(s: &Setup, text: &str, guest: bool) -> (i32, String) {
    let mut c = Command::new(BIN);
    c.env("JARVIS_CHANNELS_HOME", &s.home).env("JARVIS_TURN_CHANNEL", "discord").env("JARVIS_TURN_CHAT", "1564").env("JARVIS_TURN_ID", "77").env("JARVIS_TURN_THREAD", "");
    c.env_remove("JARVIS_GUEST_DIRS").env_remove("JARVIS_GUEST_FILES");
    if guest {
        c.env("JARVIS_GUEST_DIRS", &s.work).env("JARVIS_GUEST_FILES", &s.attachment);
    }
    let out = c.args(["send", text]).output().unwrap();
    (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).into_owned())
}

fn queued(db: &Db) -> Vec<(String, Option<String>)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text, media FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
}

/// Nothing in the queue carries a file, and every dropped line was logged.
fn nothing_attached(db: &Db, dropped: i64) {
    let q = queued(db);
    assert!(q.iter().all(|(_, m)| m.is_none()), "{q:?}");
    let logged: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = 'allegato_dal_muro_tolto'", [], |r| r.get(0)).unwrap();
    assert_eq!(logged, dropped, "{q:?}");
}

#[test]
fn a_guest_media_line_outside_the_turn_attaches_nothing() {
    let s = setup("fuori");
    let (code, out) = send(&s, &format!("ecco\nMEDIA:{}", s.outside.display()), true);
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("muro: allegato tolto"), "the guest is told: {out}");
    assert_eq!(queued(&s.db), [("ecco".to_string(), None)], "the text leaves, the file and its path do not");
    let (code, out) = send(&s, &format!("MEDIA:{}", s.outside.display()), true);
    assert_eq!(code, 2, "a MEDIA line alone sends nothing: {out}");
    nothing_attached(&s.db, 2);
}

#[test]
fn a_link_or_a_second_name_inside_the_folder_does_not_carry_a_file_from_outside() {
    let s = setup("collegamenti");
    let link = s.work.join("collegamento.txt");
    std::os::unix::fs::symlink(&s.outside, &link).unwrap();
    let hard = s.work.join("secondo-nome.txt");
    std::fs::hard_link(&s.outside, &hard).unwrap();
    for p in [&link, &hard] {
        let (code, out) = send(&s, &format!("guarda\nMEDIA:{}", p.display()), true);
        assert_eq!(code, 0, "{out}");
        assert!(out.contains("muro: allegato tolto"), "{}: {out}", p.display());
    }
    nothing_attached(&s.db, 2);
}

#[test]
fn even_a_file_of_the_turn_does_not_leave_by_a_media_line() {
    let s = setup("dentro");
    for p in [s.work.join("dentro.txt"), s.attachment.clone()] {
        let (code, out) = send(&s, &format!("eccolo\nMEDIA:{}", p.display()), true);
        assert_eq!(code, 0, "{out}");
    }
    nothing_attached(&s.db, 2);
}

#[test]
fn a_walled_turn_without_the_scope_attaches_nothing() {
    let s = setup("senza-cartelle");
    s.db.lock().unwrap().execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (77, 'k', 'discord', '1564', 'group', 'x', 'done', 0, ?1)", [r#"{"walled":true}"#]).unwrap();
    let (code, out) = send(&s, &format!("ciao\nMEDIA:{}", s.work.join("dentro.txt").display()), false);
    assert_eq!(code, 0, "{out}");
    assert_eq!(queued(&s.db), [("ciao".to_string(), None)], "the turn row says walled: no file");
    nothing_attached(&s.db, 1);
}

#[test]
fn the_owner_send_still_attaches_the_file_it_names() {
    let s = setup("proprietario");
    let (code, out) = send(&s, &format!("ecco\nMEDIA:{}", s.outside.display()), false);
    assert_eq!(code, 0, "{out}");
    assert_eq!(queued(&s.db), [("ecco".to_string(), Some(s.outside.display().to_string()))]);
}
