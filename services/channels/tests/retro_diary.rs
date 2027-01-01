//! The diary of the retrospectives: what is written, for which chats, and for how long.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{Message, Outbox};
use jarvis_channels::retro::{Config, diary};
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db, now_ms};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

struct Fake;

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        "discord"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok_id("m")
    }
    async fn open_thread(&self, _: &str, _: &str) -> Result<(String, String), SendResult> {
        Ok(("900".into(), "https://example.test/900".into()))
    }
    async fn open_thread_on(&self, chat: &str, _: &str, title: &str) -> Result<(String, String), SendResult> {
        self.open_thread(chat, title).await
    }
    async fn stop(&self) {}
}

struct Bed {
    home: PathBuf,
    db: Db,
    outbox: Arc<Outbox>,
    queue: Arc<TurnQueue>,
}

fn bed(name: &str, cfg: Config) -> Bed {
    let home = std::env::temp_dir().join(format!("jc-retro-diary-{name}-{}-{}", std::process::id(), now_ms()));
    std::fs::create_dir_all(&home).unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("discord".to_string(), Arc::new(Fake) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    if cfg.enabled {
        assert!(outbox.diary.set(diary::Diary::new(db.clone(), Arc::new(cfg))).is_ok());
    }
    let rules = Rules {
        owners: vec!["discord:7".into()],
        groups: vec![Group { channel: "discord".into(), chat: "100".into(), active: true, ..Default::default() }],
        ..Default::default()
    };
    // the engine is a command: its answer fits in one message of Discord
    let queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec!["sh".into(), "-c".into(), "cat >/dev/null; printf 'Risposta %0700d' 7".into()], max_seconds: 20 }, rules);
    Bed { home, db, outbox, queue }
}

fn on(chats: &[&str]) -> Config {
    Config { enabled: true, chats: chats.iter().map(|c| c.to_string()).collect(), ..Default::default() }
}

fn message(chat: &str, chat_type: &'static str, user: &str, id: &str, text: &str) -> Inbound {
    Inbound { channel: "discord".into(), account: "default".into(), chat: chat.into(), chat_type, user: user.into(), user_name: Some("Anna".into()), text: text.into(), mentioned: true, msg_id: Some(id.into()), ..Default::default() }
}

async fn settle(b: &Bed) {
    b.queue.idle().await;
    for _ in 0..4 {
        b.outbox.tick().await;
    }
}

type Line = (Option<i64>, Option<String>, String, Option<String>, String, String, Option<String>);

fn lines(db: &Db) -> Vec<Line> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT turn_id, conv, chat, thread, direction, text, quote FROM job_diary ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))).unwrap().map(Result::unwrap).collect()
}

// @covers RETRO-02
#[tokio::test(flavor = "multi_thread")]
async fn a_question_its_answer_and_an_explicit_send_are_kept_with_the_answers_cut() {
    let b = bed("lines", on(&["discord:42"]));
    let mut m = message("42", "dm", "7", "m1", "mi rifai il preventivo?");
    m.quoted_text = Some("il preventivo di ieri".into());
    assert!(b.queue.receive(&m));
    settle(&b).await;
    // `jc s` from the turn: another process writes the queue, the service delivers it
    let turn: i64 = b.db.lock().unwrap().query_row("SELECT id FROM turns", [], |r| r.get(0)).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_jarvis-channels")).env("JARVIS_CHANNELS_HOME", &b.home).env_remove("TOPICS_SESSION_KEY").args(["s", "-t", &turn.to_string(), "mandato a parte"]).output().unwrap();
    assert!(out.status.success(), "{out:?}");
    settle(&b).await;
    let l = lines(&b.db);
    assert_eq!(l.len(), 3, "{l:?}");
    assert_eq!((l[0].0, l[0].4.as_str(), l[0].5.as_str(), l[0].6.as_deref()), (Some(turn), "in", "mi rifai il preventivo?", Some("il preventivo di ieri")));
    assert_eq!(l[0].1.as_deref(), Some("proprietario:privato"), "the conversation of the Topics chat");
    assert_eq!((l[1].0, l[1].4.as_str(), l[1].5.chars().count()), (Some(turn), "out", 709), "an answer of one message is kept whole");
    assert_eq!(l[1].1, l[0].1);
    assert_eq!((l[2].0, l[2].5.as_str()), (Some(turn), "mandato a parte"));
    let _ = std::fs::remove_dir_all(&b.home);
}

/// The job of a turn, as `bg start` or the reading of the launches leaves it: with no thread yet.
const JOB: &str = "INSERT INTO bg_jobs (turn_id, key, channel, chat, chat_type, kind, ref, label, meta, started)
                   SELECT id, 'k', 'discord', '100', 'group', 'agent', 'sito', 'sito', '{\"sender_id\":\"7\"}', 1 FROM turns";

// @covers RETRO-02
#[tokio::test(flavor = "multi_thread")]
async fn a_question_that_starts_long_work_belongs_to_its_thread_with_answer_and_outcome() {
    // the job is there before the answer, which opens the thread; or after it, when the answer stayed in the channel and
    // only the job knows the thread its own lines opened
    for before in [true, false] {
        let b = bed(if before { "job-before" } else { "job-after" }, on(&["*"]));
        if before {
            b.db.lock().unwrap().execute_batch(&format!("CREATE TRIGGER launch AFTER INSERT ON turns BEGIN {JOB} WHERE id = NEW.id; END")).unwrap();
        }
        assert!(b.queue.receive(&message("100", "group", "7", "m1", "controlla il sito per favore")));
        settle(&b).await;
        if !before {
            b.db.lock().unwrap().execute(JOB, []).unwrap();
        }
        let job: i64 = b.db.lock().unwrap().query_row("SELECT id FROM bg_jobs", [], |r| r.get(0)).unwrap();
        for (text, step) in [("⏳ sito: partito", "start"), ("Il sito è a posto", "esito")] {
            b.outbox.enqueue(Message { channel: "discord", chat: "100", thread: None, text, origin: &format!("bg:{job}:{step}"), media: None });
            b.outbox.tick().await;
        }
        let on_turn: Option<String> = b.db.lock().unwrap().query_row("SELECT thread FROM turns", [], |r| r.get(0)).unwrap();
        assert_eq!(on_turn.as_deref(), before.then_some("900"), "where the thread is written");
        let answer = lines(&b.db).into_iter().find(|x| x.5.contains("Risposta")).unwrap_or_else(|| panic!("no answer: {:?}", lines(&b.db)));
        assert_eq!(answer.3.as_deref(), before.then_some("900"), "where the answer was sent");

        diary::follow_threads(&b.db.lock().unwrap()).unwrap();
        let l = lines(&b.db);
        assert!(l.iter().any(|x| x.4 == "in") && l.iter().any(|x| x.5.contains("Risposta")) && l.iter().any(|x| x.5.contains("a posto")), "{l:?}");
        assert!(l.iter().all(|x| x.3.as_deref() == Some("900")), "before={before}: {l:?}");
        let _ = std::fs::remove_dir_all(&b.home);
    }
}

// @covers RETRO-02
#[tokio::test(flavor = "multi_thread")]
async fn a_plain_question_of_the_channel_follows_no_thread() {
    let b = bed("plain", on(&["*"]));
    // another work of the same channel has its thread
    b.db.lock().unwrap().execute("INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, kind, ref, label, meta, started) VALUES (99, 'k', 'discord', '100', '800', 'group', 'agent', 'x', 'x', '{}', 1)", []).unwrap();
    assert!(b.queue.receive(&message("100", "group", "7", "m1", "che ora è a Tokyo?")));
    settle(&b).await;
    assert_eq!(diary::follow_threads(&b.db.lock().unwrap()).unwrap(), 0);
    let l = lines(&b.db);
    assert!(l.len() == 2 && l.iter().all(|x| x.3.is_none()), "{l:?}");
    let _ = std::fs::remove_dir_all(&b.home);
}

// @covers RETRO-02
#[test]
fn a_line_already_divided_never_moves_nor_does_a_placeholder_count() {
    let db = store::open(":memory:").unwrap();
    {
        let c = db.lock().unwrap();
        for (turn, direction, split) in [(1, "in", 1), (1, "out", 0), (2, "in", 0)] {
            c.execute("INSERT INTO job_diary (turn_id, channel, chat, direction, author, text, t, split) VALUES (?1, 'discord', '100', ?2, 'a', 'x', 1, ?3)", (turn, direction, split)).unwrap();
        }
        let marker = jarvis_channels::threads::marker("Sito", None);
        for (turn, thread) in [(1, "900"), (2, marker.as_str())] {
            c.execute("INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, kind, ref, label, meta, started) VALUES (?1, 'k', 'discord', '100', ?2, 'group', 'agent', ?2, 'x', '{}', 1)", (turn, thread)).unwrap();
        }
        assert_eq!(diary::follow_threads(&c).unwrap(), 0);
    }
    assert!(lines(&db).iter().all(|x| x.3.is_none()));
}

// @covers RETRO-02, RETRO-06
#[tokio::test(flavor = "multi_thread")]
async fn off_or_for_a_chat_not_listed_nothing_is_written() {
    for (name, cfg) in [("off", Config { chats: vec!["*".into()], ..Default::default() }), ("other", on(&["43"])), ("none", on(&[]))] {
        let b = bed(name, cfg);
        assert!(b.queue.receive(&message("42", "dm", "7", "m1", "ciao")));
        settle(&b).await;
        assert!(lines(&b.db).is_empty(), "{name}");
        let _ = std::fs::remove_dir_all(&b.home);
    }
}

// @covers RETRO-05
#[tokio::test(flavor = "multi_thread")]
async fn a_guest_chat_is_left_out_and_the_log_says_why_once() {
    let b = bed("guest", on(&["*"]));
    for id in ["m1", "m2"] {
        assert!(b.queue.receive(&message("100", "group", "8", id, "sono un ospite")));
    }
    settle(&b).await;
    assert!(lines(&b.db).is_empty(), "{:?}", lines(&b.db));
    let notes: Vec<String> = {
        let c = b.db.lock().unwrap();
        let mut q = c.prepare("SELECT detail FROM log WHERE what = 'retro_ospite_escluso'").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert!(notes.len() == 1 && notes[0].contains("discord:100") && notes[0].contains("fuori da Topics"), "{notes:?}");
    let _ = std::fs::remove_dir_all(&b.home);
}

// @covers RETRO-02
#[test]
fn old_lines_go_away() {
    let db = store::open(":memory:").unwrap();
    let day = 86_400_000;
    for t in [0, 10 * day] {
        db.lock().unwrap().execute("INSERT INTO job_diary (channel, chat, direction, author, text, t) VALUES ('discord', '1', 'in', 'a', 'x', ?1)", [t]).unwrap();
    }
    assert_eq!(jarvis_channels::retro::prune(&db, 14, 15 * day), 1);
    assert_eq!(lines(&db).len(), 1);
}

// @covers RETRO-07
#[test]
fn a_line_longer_than_the_cut_says_so() {
    let b = bed("cut", on(&["*"]));
    // WhatsApp delivers up to 3800 characters in one message: Discord splits before the cut
    let diary = diary::Diary::new(b.db.clone(), Arc::new(on(&["*"])));
    diary.said("whatsapp", "42", None, "send", &"a".repeat(2709), false);
    diary.said("whatsapp", "42", None, "send", &"b".repeat(diary::SAID_CHARS), false);
    let l = lines(&b.db);
    assert_eq!((l[0].5.chars().count(), l[1].5.chars().count()), (diary::SAID_CHARS, diary::SAID_CHARS));
    assert!(l[0].5.ends_with("[… tagliato: in tutto 2709 caratteri]"), "{}", l[0].5);
    assert!(l[1].5.chars().all(|c| c == 'b'), "a line of exactly the cut is whole");
    let _ = std::fs::remove_dir_all(&b.home);
}

// @covers RETRO-07
#[tokio::test(flavor = "multi_thread")]
async fn with_guests_on_their_lines_are_kept_marked_in_and_out() {
    let b = bed("guests-on", Config { guests: true, ..on(&["*"]) });
    assert!(b.queue.receive(&message("100", "group", "8", "m1", "sono un ospite")));
    settle(&b).await;
    assert!(b.queue.receive(&message("100", "group", "7", "m2", "sono di casa")));
    settle(&b).await;
    let turns: Vec<i64> = lines(&b.db).iter().filter(|l| l.4 == "in").filter_map(|l| l.0).collect();
    // an answer that reached the channel, whatever road the turn took on this bench
    for (turn, text) in turns.iter().zip(["risposta all'ospite", "risposta a casa"]) {
        b.outbox.enqueue(Message { channel: "discord", chat: "100", thread: None, text, origin: &format!("invio:{turn}"), media: None });
    }
    settle(&b).await;
    let marked = |what: &str| -> Vec<bool> {
        let c = b.db.lock().unwrap();
        let mut q = c.prepare("SELECT walled FROM job_diary WHERE text LIKE '%' || ?1 AND conv = 'discord:100:'").unwrap();
        q.query_map([what], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!((marked("sono un ospite"), marked("risposta all'ospite")), (vec![true], vec![true]), "{:?}", lines(&b.db));
    assert_eq!((marked("sono di casa"), marked("risposta a casa")), (vec![false], vec![false]), "{:?}", lines(&b.db));
    let left_out: i64 = b.db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = 'retro_ospite_escluso'", [], |r| r.get(0)).unwrap();
    assert_eq!(left_out, 0);
    let _ = std::fs::remove_dir_all(&b.home);
}

// @covers RETRO-07
#[test]
fn a_database_from_before_the_guests_gains_the_column_and_keeps_its_rows() {
    let file = std::env::temp_dir().join(format!("jc-retro-old-{}-{}.sqlite", std::process::id(), now_ms()));
    let old = rusqlite::Connection::open(&file).unwrap();
    old.execute_batch(
        "CREATE TABLE job_diary (id INTEGER PRIMARY KEY, turn_id INTEGER, conv TEXT, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT, direction TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, quote TEXT, t INTEGER NOT NULL, notice INTEGER NOT NULL DEFAULT 0, split INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE retro_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT, title TEXT NOT NULL, state TEXT NOT NULL, point TEXT NOT NULL DEFAULT '', corrections TEXT NOT NULL DEFAULT '[]', first_t INTEGER NOT NULL, last_t INTEGER NOT NULL, touched_t INTEGER NOT NULL, covered_t INTEGER NOT NULL DEFAULT 0, last_run INTEGER, hold_until INTEGER NOT NULL DEFAULT 0);
         CREATE UNIQUE INDEX retro_jobs_thread ON retro_jobs(channel, chat, thread) WHERE thread IS NOT NULL;
         CREATE TABLE retro_splits (id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, from_t INTEGER NOT NULL, until_t INTEGER NOT NULL, topic TEXT, session_key TEXT, retried INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, why TEXT, state TEXT NOT NULL DEFAULT 'open');
         CREATE TABLE retro_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, thread TEXT, parent_topic TEXT NOT NULL, name TEXT NOT NULL, jobs TEXT NOT NULL, state TEXT NOT NULL, topic TEXT, session_key TEXT, tries INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, ended INTEGER, outcome TEXT, kept_open INTEGER NOT NULL DEFAULT 0);
         INSERT INTO job_diary (channel, chat, direction, author, text, t) VALUES ('discord', '1', 'in', 'a', 'x', 1);
         INSERT INTO retro_jobs (conv, channel, chat, thread, title, state, first_t, last_t, touched_t) VALUES ('c', 'discord', '1', '900', '', 'thread', 1, 1, 1);
         INSERT INTO retro_splits (conv, from_t, until_t) VALUES ('c', 1, 2);
         INSERT INTO retro_runs (conv, parent_topic, name, jobs, state, created) VALUES ('c', 'p', 'n', '[]', 'done', 1);",
    )
    .unwrap();
    drop(old);
    for _ in 0..2 {
        let db = store::open(file.to_str().unwrap()).unwrap();
        let c = db.lock().unwrap();
        for table in ["job_diary", "retro_jobs", "retro_splits", "retro_runs"] {
            let n: i64 = c.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE walled = 0"), [], |r| r.get(0)).unwrap();
            assert_eq!(n, 1, "{table}");
        }
    }
    let db = store::open(file.to_str().unwrap()).unwrap();
    let add = "INSERT INTO retro_jobs (conv, channel, chat, thread, title, state, first_t, last_t, touched_t, walled) VALUES ('c', 'discord', '1', '900', '', 'thread', 1, 1, 1, 1)";
    assert!(db.lock().unwrap().execute(add, []).is_ok(), "the same thread, for the guests");
    assert!(db.lock().unwrap().execute(add, []).is_err(), "once");
    let _ = std::fs::remove_file(&file);
}
