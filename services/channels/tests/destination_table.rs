//! Routing table: where a message of the agent lands (main channel, an existing thread, a new thread, a thread on the
//! message it answers, or refused so the sender splits it). One row per case, the past incidents included. The decision
//! lives in `Outbox::thread_for`.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{Message, Outbox, Outcome};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

#[derive(Default)]
struct FakeDiscord {
    // (chat, thread, testo) di ogni invio, e i thread aperti (chat, titolo)
    sent: Mutex<Vec<(String, Option<String>, String)>>,
    opened: Mutex<Vec<(String, String)>>,
    // (chat, message) of every thread opened on a message
    anchored: Mutex<Vec<(String, String)>>,
}

#[async_trait]
impl Channel for FakeDiscord {
    fn name(&self) -> &str {
        "discord"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, chat: &str, text: &str, thread: Option<&str>) -> SendResult {
        self.sent.lock().unwrap().push((chat.into(), thread.map(Into::into), text.into()));
        SendResult::ok_id("m")
    }
    async fn send_file(&self, chat: &str, _path: &str, caption: &str, thread: Option<&str>) -> SendResult {
        self.sent.lock().unwrap().push((chat.into(), thread.map(Into::into), caption.into()));
        SendResult::ok_id("f")
    }
    async fn open_thread(&self, chat: &str, title: &str) -> Result<(String, String), SendResult> {
        let mut o = self.opened.lock().unwrap();
        o.push((chat.into(), title.into()));
        let id = format!("t{}", o.len());
        Ok((id.clone(), format!("https://discord.com/channels/g/{id}")))
    }
    async fn open_thread_on(&self, chat: &str, message: &str, title: &str) -> Result<(String, String), SendResult> {
        self.anchored.lock().unwrap().push((chat.into(), message.into()));
        self.open_thread(chat, title).await
    }
    async fn stop(&self) {}
}

fn setup() -> (Db, Arc<FakeDiscord>, Outbox) {
    let db = store::open(":memory:").unwrap();
    jarvis_channels::status_dots::init(&db);
    let d = Arc::new(FakeDiscord::default());
    let mut m: HashMap<String, Arc<dyn Channel>> = HashMap::new();
    m.insert("discord".into(), d.clone());
    (db.clone(), d, Outbox::new(db, m, Some(Arc::new(|| 1_000_000))))
}
fn msg<'a>(chat: &'a str, thread: Option<&'a str>, text: &'a str, origin: &'a str) -> Message<'a> {
    Message { channel: "discord", chat, thread, text, origin, media: None }
}

#[derive(Debug, PartialEq)]
enum Lands {
    /// no thread: the chat itself
    Channel,
    /// an existing thread, by id
    In(&'static str),
    /// a new thread opened on the channel (long work asked by no message)
    NewThread,
    /// a new thread opened on the message the turn answers
    OnMessage,
    /// refused at send time, naming the threads to split the text into
    Split,
}

struct Case {
    name: &'static str,
    turn_chat: &'static str,
    chat_type: &'static str,
    turn_thread: Option<&'static str>,
    turn_meta: &'static str,
    turn_text: &'static str,
    /// a running job of the turn: Some(thread of the job, possibly none)
    job: Option<Option<&'static str>>,
    /// the job was started by an earlier turn of the same person, not by this one
    job_of_earlier_turn: bool,
    chat: &'static str,
    thread: Option<&'static str>,
    origin: &'static str,
    text: &'static str,
    /// threads already opened in the target chat tonight: (thread, title)
    works: &'static [(&'static str, &'static str)],
    /// Threads written to in the chat that have no `threads` row (the live thread of 18/12 had none)
    rowless: &'static [(&'static str, &'static str)],
    lands: Lands,
}

const OWNER_MSG: &str = r#"{"owner":true,"sender_id":"921","msg_id":"501"}"#;

fn base() -> Case {
    Case {
        name: "",
        turn_chat: "100",
        chat_type: "group",
        turn_thread: None,
        turn_meta: "{}",
        turn_text: "t",
        job: None,
        job_of_earlier_turn: false,
        chat: "100",
        thread: None,
        origin: "turno:{turn}",
        text: "Risposta sul lavoro",
        works: &[],
        rowless: &[],
        lands: Lands::Channel,
    }
}

fn table() -> Vec<Case> {
    vec![
        Case { name: "private chat: never a thread", chat_type: "dm", turn_meta: OWNER_MSG, lands: Lands::Channel, ..base() },
        Case { name: "an explicit thread is kept", thread: Some("t7"), turn_meta: OWNER_MSG, lands: Lands::In("t7"), ..base() },
        Case { name: "a turn already in a thread stays in it", turn_thread: Some("t9"), lands: Lands::In("t9"), ..base() },
        Case { name: "cron round in a channel with no thread for its work: the channel", origin: "cron:5", lands: Lands::Channel, ..base() },
        Case { name: "a turn writing to another chat stays in that channel", chat: "200", lands: Lands::Channel, ..base() },
        // card c880cec5, 26/11: first of the wrong-thread incidents; its text is in no database reachable from the card
        // sessions, so it has no row of its own yet
        // 22/12 («you are opening threads everywhere»): a plain answer stays in the channel; a thread is for long work,
        // and then it hangs under the message that asked for it (card 5e7af567). Long work is known from its first
        // progress line, at 15 minutes, not from the job starting (card d30f4b61)
        Case { name: "22/12: reply to a channel message stays in the channel", turn_meta: OWNER_MSG, lands: Lands::Channel, ..base() },
        Case { name: "d30f4b61: the reply of a turn that just started a job stays in the channel", turn_meta: OWNER_MSG, job: Some(None), lands: Lands::Channel, ..base() },
        Case { name: "d30f4b61: the start line of a job opens nothing", turn_meta: OWNER_MSG, job: Some(None), origin: "bg:{job}:start", lands: Lands::Channel, ..base() },
        Case { name: "d30f4b61: the first progress line opens a thread on the message", turn_meta: OWNER_MSG, job: Some(None), origin: "bg:{job}:15", lands: Lands::OnMessage, ..base() },
        Case { name: "d30f4b61: long work asked by no message gets a thread of its own", job: Some(None), origin: "bg:{job}:15", lands: Lands::NewThread, ..base() },
        // card 89edfff7, 09/12: a short follow-up goes where the discourse already is
        Case {
            name: "89edfff7: short follow-up beside a running job continues its thread",
            turn_meta: OWNER_MSG,
            turn_text: "Aggiorni?",
            job: Some(Some("t1")),
            lands: Lands::In("t1"),
            ..base()
        },
        // card acd4ed37, 10/12 (family 6cf9a7e9): a job started before the turn had a thread follows the thread of its turn
        Case {
            name: "acd4ed37: progress of a job with no thread follows the thread of its turn",
            turn_thread: Some("t9"),
            job: Some(None),
            origin: "bg:{job}:start",
            lands: Lands::In("t9"),
            ..base()
        },
        // e5fa202032, 15/12: a running job does not attract an unrelated message of its person
        Case {
            name: "e5fa202032: a running job does not attract an unrelated long message",
            turn_meta: OWNER_MSG,
            turn_text: "Come condivido lo schermo del PC dello studio con il cliente durante la riunione di domani?",
            job: Some(Some("t1")),
            job_of_earlier_turn: true,
            lands: Lands::Channel,
            ..base()
        },
        // 18/12 night, the real message (outbox 25766): a recap sent with `send-to` (origin `manda:<turn>`) by a turn of
        // ANOTHER channel, with no background job behind it, opened a thread of its own in the target channel while the
        // works it summed up each had their thread there («why did you create it here in the channel?»). It is refused
        // with those threads, so the sender splits it
        Case {
            name: "18/12 outbox 25766: a send-to recap of works that have their threads is split into them",
            turn_meta: OWNER_MSG,
            chat: "200",
            origin: "manda:{turn}",
            text: "Riepilogo della notte: slide del preventivo pronte, migrazione database completata, landing aggiornata",
            works: &[("t21", "Slide del preventivo"), ("t22", "Migrazione database clienti"), ("t23", "Landing nuova")],
            lands: Lands::Split,
            ..base()
        },
        // the same recap shape about ONE work of the chat is not a recap to split: it goes into the thread of that work
        Case {
            name: "a send-to about one work that has its thread goes into that thread",
            turn_meta: OWNER_MSG,
            chat: "200",
            origin: "manda:{turn}",
            text: "Riepilogo della notte: migrazione database completata",
            works: &[("t21", "Slide del preventivo"), ("t22", "Migrazione database clienti")],
            lands: Lands::In("t22"),
            ..base()
        },
        // 18/12 real database: the only live thread of the chat had no `threads` row, and the other works had none at
        // all; a recap naming two works with a thread (one rowless) is still split
        Case {
            name: "18/12 real data: a thread with no row still counts as a work thread",
            turn_meta: OWNER_MSG,
            chat: "200",
            origin: "manda:{turn}",
            text: "Riepilogo della notte: migrazione database completata, landing aggiornata",
            works: &[("t22", "Migrazione database clienti")],
            rowless: &[("t23", "Landing nuova pronta")],
            lands: Lands::Split,
            ..base()
        },
        // 18/12 real data, the shape of outbox 25766: five works as a list, one live thread matching by chance on a
        // word of its title and no other title matching; the recap is refused, not poured into that thread
        Case {
            name: "18/12 real data: a list recap of five works is refused even when one title matches by chance",
            turn_meta: OWNER_MSG,
            chat: "200",
            origin: "manda:{turn}",
            text: "Riepilogo notte:\n- slide pronte\n- migrazione completata\n- CRM aggiornato\n- landing nuova\n- accesso ai dati sistemato",
            rowless: &[("t30", "hai accesso al Mac?")],
            lands: Lands::Split,
            ..base()
        },
        // connecting words («della», «nella») share no topic with a title
        Case {
            name: "function words of a recap do not match a thread title",
            turn_meta: OWNER_MSG,
            chat: "200",
            origin: "manda:{turn}",
            text: "Riepilogo della notte nella chat: tutto tranquillo",
            works: &[("t21", "Slide della riunione nella sede"), ("t22", "Telefonate della sera nella zona")],
            lands: Lands::Channel,
            ..base()
        },
        // a wake-up of the owner beat and a promise reminder are system lines of the chat: they stay in the channel
        Case { name: "owner beat wake-up stays in the channel", origin: "battito proprietario {turn}", lands: Lands::Channel, ..base() },
        Case { name: "promise reminder stays in the channel", origin: "promessa:1 domani", lands: Lands::Channel, ..base() },
        // a work that already has a thread in the chat is continued by its next line, never a second thread
        Case {
            name: "a job outcome lands in the thread of the job, not in the channel",
            turn_meta: OWNER_MSG,
            job: Some(Some("t4")),
            origin: "bg:{job}:esito",
            lands: Lands::In("t4"),
            ..base()
        },
        // card d30f4b61: outcomes of jobs with no thread opened one thread each
        Case {
            name: "d30f4b61: the outcome of a job with no thread goes to the channel",
            turn_meta: OWNER_MSG,
            job: Some(None),
            origin: "bg:{job}:esito",
            text: "Fatto: slide e mail pronte, ecco il riepilogo del lavoro",
            lands: Lands::Channel,
            ..base()
        },
    ]
}

/// @covers CHTHREAD-01
/// @covers CHTHREAD-02
/// @covers CHTHREAD-04
#[tokio::test]
async fn every_message_lands_where_the_routing_table_says() {
    for case in table() {
        let (db, d, ob) = setup();
        let turn_id = {
            let c = db.lock().unwrap();
            c.execute(
                "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('k', 'discord', ?1, ?2, ?3, ?4, 'pending', 1000000, ?5)",
                (case.turn_chat, case.turn_thread, case.chat_type, case.turn_text, case.turn_meta),
            )
            .unwrap();
            c.last_insert_rowid()
        };
        let mut job_id = 0;
        if let Some(job_thread) = case.job {
            let c = db.lock().unwrap();
            c.execute(
                "INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, kind, ref, label, meta, started) VALUES (?1, 'k', 'discord', ?2, ?3, 'group', 'agent', 'a1', 'slide', '{\"sender_id\":\"921\"}', 1000000)",
                (if case.job_of_earlier_turn { turn_id + 1000 } else { turn_id }, case.turn_chat, job_thread),
            )
            .unwrap();
            job_id = c.last_insert_rowid();
        }
        for (thread, title) in case.rowless {
            db.lock().unwrap().execute(
                "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('discord', ?1, ?2, '', 'cron:1', 'sent', 990000, 990000)",
                (case.chat, thread),
            )
            .unwrap();
            // the outbox blanks the text of a sent line (production shape): the title lives in the chat log
            db.lock().unwrap().execute(
                "INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES ('discord', ?1, ?2, 990000, 'Jarvis', ?3)",
                (case.chat, thread, title),
            )
            .unwrap();
        }
        for (thread, title) in case.works {
            let c = db.lock().unwrap();
            c.execute(
                "INSERT INTO threads (marker, channel, chat, thread, title, link, origin, created) VALUES (?1, 'discord', ?2, ?1, ?3, '', 'cron:1', 990000)",
                (thread, case.chat, title),
            )
            .unwrap();
            c.execute(
                "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('discord', ?1, ?2, ?3, 'cron:1', 'sent', 990000, 990000)",
                (case.chat, thread, title),
            )
            .unwrap();
        }
        let origin = case.origin.replace("{turn}", &turn_id.to_string()).replace("{job}", &job_id.to_string());
        let outcome = ob.enqueue_checked(msg(case.chat, case.thread, case.text, &origin), None);
        if case.lands == Lands::Split {
            let Outcome::Refused(why) = outcome else { panic!("{}: not refused: {outcome:?}", case.name) };
            for (thread, _) in case.works.iter().chain(case.rowless) {
                assert!(why.contains(thread), "{}: {thread} missing from {why}", case.name);
            }
            ob.tick().await;
            assert!(d.sent.lock().unwrap().is_empty(), "{}: sent anyway", case.name);
            continue;
        }
        ob.tick().await;
        // the pointer line left in the channel by a continued thread is not the message under test
        let sent: Vec<_> = d.sent.lock().unwrap().iter().filter(|(_, _, t)| !t.starts_with("↪️")).cloned().collect();
        assert_eq!(sent.first().map(|_| sent.len()), Some(1), "{}: {sent:?}", case.name);
        let (opened, anchored) = (d.opened.lock().unwrap().len(), d.anchored.lock().unwrap().len());
        let got = match (sent[0].1.as_deref(), opened, anchored) {
            (None, 0, _) => Lands::Channel,
            (Some(t), 0, _) => Lands::In(Box::leak(t.to_string().into_boxed_str())),
            (Some(_), _, 0) => Lands::NewThread,
            (Some(_), _, _) => Lands::OnMessage,
            (None, _, _) => panic!("{}: opened a thread but sent outside it: {sent:?}", case.name),
        };
        assert_eq!(got, case.lands, "{}: {sent:?}", case.name);
    }
}
