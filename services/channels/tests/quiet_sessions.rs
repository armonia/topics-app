//! A session in `quiet_sessions` cannot write to a channel by any command of the program; every other session can.
//! No message leaves: only the queue and the tables are read.
use jarvis_channels::quiet;
use jarvis_channels::store::{self, Db};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const COPY: &str = "topic:c0b1a000";
const ORIGINAL: &str = "topic:0a161a10";

fn setup(name: &str) -> (PathBuf, Db) {
    let home = std::env::temp_dir().join(format!("channels-quiet-{name}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("config.json"), r#"{"turn":{"cmd":["true"],"maxSeconds":5},"rules":{"owners":["whatsapp:+390000000001"]},"channels":{}}"#).unwrap();
    std::fs::write(home.join("engine.json"), r#"{"agents":{"main":{"workspace":"/tmp"}},"topics":"http://127.0.0.1:9"}"#).unwrap();
    std::fs::write(home.join("jobs.json"), "[]").unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    {
        let c = db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (7, 'discord:1564:', 'discord', '1564', 'group', 'fai', 'pending', ?1, '{\"owner\":true}')",
            [store::now_ms()],
        )
        .unwrap();
        c.execute("INSERT INTO promises (id, channel, chat, text, created) VALUES (3, 'discord', '1564', 'ti dico domani', ?1)", [store::now_ms()]).unwrap();
        c.execute("INSERT INTO outbox (id, channel, chat, text, origin, status, next_at, created) VALUES (50, 'discord', '1564', 'in attesa', 'manda:', 'pending', 0, 0)", []).unwrap();
        quiet::add(&c, COPY, "test", store::now_ms()).unwrap();
    }
    (home, db)
}

fn run_as(bin: &Path, home: &Path, session: &str, args: &[&str]) -> (i32, String) {
    run_below(bin, home, session, "", args)
}

fn run_below(bin: &Path, home: &Path, session: &str, above: &str, args: &[&str]) -> (i32, String) {
    let mut c = Command::new(bin);
    c.env("TOPICS_PARENT_SESSION_KEYS", above);
    for k in ["JARVIS_TURN_ID", "JARVIS_CRON_JOB", "JARVIS_TURN_CHANNEL", "JARVIS_TURN_CHAT"] {
        c.env_remove(k);
    }
    let mut child = c.env("JARVIS_CHANNELS_HOME", home).env("TOPICS_SESSION_KEY", session).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).args(args).spawn().unwrap();
    // `run` let through would start a service and never come back: it is killed, and its exit code is not the refusal
    let start = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > std::time::Duration::from_secs(20) {
            let _ = child.kill();
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let out = child.wait_with_output().unwrap();
    (out.status.code().unwrap_or(-1), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
}

/// Everything a refused command could have touched.
fn state(home: &Path, db: &Db) -> String {
    let c = db.lock().unwrap();
    let dump = |sql: &str| -> String {
        let mut q = c.prepare(sql).unwrap();
        let n = q.column_count();
        q.query_map([], |r| Ok((0..n).map(|i| format!("{:?}", r.get_ref(i).unwrap())).collect::<Vec<_>>().join("|"))).unwrap().map(Result::unwrap).collect::<Vec<_>>().join("\n")
    };
    let tables = ["outbox", "bg_jobs", "promises", "threads", "card_replies", "turns"].map(|t| dump(&format!("SELECT * FROM {t} ORDER BY rowid")));
    format!("{}\n{}", tables.join("\n--\n"), std::fs::read_to_string(home.join("jobs.json")).unwrap())
}

const WRITES: &[&[&str]] = &[
    &["s", "-t", "7", "ciao"],
    &["send", "-t", "7", "ciao"],
    &["invia", "-t", "7", "ciao"],
    &["send-to", "discord", "1564", "ciao"],
    &["manda", "discord", "1564", "ciao"],
    &["call", "390000000001", "motivo"],
    &["chiama", "motivo"],
    &["revoke", "50"],
    &["revoke", "discord", "1564", "99"],
    &["thread", "chiudi", "1000000000000000001"],
    &["thread", "pausa", "1000000000000000001"],
    &["thread", "riprendi", "1000000000000000001"],
    &["bg", "start", "-t", "7", "--label", "lavoro"],
    &["bg", "done", "1"],
    &["attendi", "3", "true"],
    &["card-reply", "card", "receipt", "1"],
    &["cron-run", "x"],
    &["cron-pause-spent"],
    &["job-fire"],
    &["resume"],
    &["run"],
    // the same through the compatible command line
    &["message", "send", "--channel", "discord", "--target", "1564", "-m", "ciao"],
    &["agent", "--message", "ciao", "--deliver"],
    &["gateway", "call", "agent", "--params", "{}"],
    &["cron", "add", "--name", "n", "--at", "+5m", "--message", "ciao"],
    &["cron", "run", "x"],
    &["cron", "rm", "x"],
    // a command nobody has written yet
    &["broadcast", "ciao"],
];

// @covers RETRO-01
#[test]
fn a_quiet_session_is_refused_every_write_and_changes_nothing() {
    let (home, db) = setup("refused");
    let before = state(&home, &db);
    let mut passed = vec![];
    for args in WRITES {
        let (code, said) = run_as(Path::new(BIN), &home, COPY, args);
        if code != quiet::REFUSED_EXIT || !said.contains("rifiutato") {
            passed.push(format!("{args:?} -> {code} {said}"));
        }
    }
    // the program called by the name of the old one speaks the compatible language
    let old_name = home.join("openclaw");
    std::os::unix::fs::symlink(BIN, &old_name).unwrap();
    let (code, said) = run_as(&old_name, &home, COPY, &["message", "send", "--channel", "discord", "--target", "1564", "-m", "ciao"]);
    if code != quiet::REFUSED_EXIT {
        passed.push(format!("openclaw message send -> {code} {said}"));
    }
    assert!(passed.is_empty(), "commands let through:\n{}", passed.join("\n"));
    assert_eq!(state(&home, &db), before, "a refused command changed something");
    let _ = std::fs::remove_dir_all(&home);
}

// @covers RETRO-01
#[test]
fn a_quiet_session_can_still_read() {
    let (home, _db) = setup("reads");
    for args in [&["chats"][..], &["bg", "ls"], &["cron-list"], &["--version"], &["host-role"]] {
        let (code, said) = run_as(Path::new(BIN), &home, COPY, args);
        assert_eq!(code, 0, "{args:?}: {said}");
    }
    let _ = std::fs::remove_dir_all(&home);
}

// @covers RETRO-01
#[test]
fn the_original_chat_keeps_every_command() {
    let (home, db) = setup("original");
    let queued = |text: &str| -> i64 { db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox WHERE text = ?1", [text], |r| r.get(0)).unwrap() };
    for (args, text) in [
        (&["s", "-t", "7", "dalla chat"][..], "dalla chat"),
        (&["send-to", "discord", "1564", "--thread", "9", "altrove"], "altrove"),
        (&["message", "send", "--channel", "discord", "--target", "1564", "--thread-id", "9", "-m", "compat"], "compat"),
    ] {
        let (code, said) = run_as(Path::new(BIN), &home, ORIGINAL, args);
        assert_eq!(code, 0, "{args:?}: {said}");
        assert_eq!(queued(text), 1, "{args:?}: {said}");
    }
    let (code, said) = run_as(Path::new(BIN), &home, ORIGINAL, &["bg", "start", "-t", "7", "--label", "lavoro"]);
    assert_eq!(code, 0, "{said}");
    let (code, said) = run_as(Path::new(BIN), &home, ORIGINAL, &["attendi", "3", "true"]);
    assert_eq!(code, 0, "{said}");
    let (code, said) = run_as(Path::new(BIN), &home, ORIGINAL, &["revoke", "50"]);
    assert_eq!(code, 0, "{said}");
    // these two need a phone line and a Discord server: they get past the stop and answer as they always did
    let (code, said) = run_as(Path::new(BIN), &home, ORIGINAL, &["call", "--prova", "motivo"]);
    assert!(code != quiet::REFUSED_EXIT && said.contains("prova:"), "{code} {said}");
    let (code, said) = run_as(Path::new(BIN), &home, ORIGINAL, &["thread", "chiudi", "1000000000000000001"]);
    assert!(code == 1 && said.contains("pallini Discord non configurati"), "{code} {said}");
    let _ = std::fs::remove_dir_all(&home);
}

// @covers RETRO-01
#[test]
fn a_sub_agent_of_a_quiet_session_is_refused_too() {
    let (home, db) = setup("child");
    let before = state(&home, &db);
    // a child and a grandchild of the copy
    for above in [COPY.to_string(), format!("topic:middle,{COPY}")] {
        for args in WRITES {
            let (code, said) = run_below(Path::new(BIN), &home, "topic:child", &above, args);
            assert_eq!(code, quiet::REFUSED_EXIT, "{above} {args:?}: {said}");
        }
    }
    assert_eq!(state(&home, &db), before, "a refused command changed something");
    // the child of an ordinary chat writes as before
    let (code, said) = run_below(Path::new(BIN), &home, "topic:child", ORIGINAL, &["s", "-t", "7", "dal figlio"]);
    assert_eq!(code, 0, "{said}");
    let _ = std::fs::remove_dir_all(&home);
}
