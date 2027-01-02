//! Discord threads (threads.rs): a thread is born from the progress line of long work (or when a sender asks for one);
//! everything else goes into the thread its work has, or stays in the channel; no threads in private chats.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{Message, Outbox};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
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
    let d = Arc::new(FakeDiscord::default());
    let mut m: HashMap<String, Arc<dyn Channel>> = HashMap::new();
    m.insert("discord".into(), d.clone());
    (db.clone(), d, Outbox::new(db, m, None))
}

/// Come `setup`, con l'orologio della coda in mano al test (le finestre di riuso del thread contano il tempo).
fn setup_at(start: i64) -> (Db, Arc<FakeDiscord>, Arc<Outbox>, Arc<AtomicI64>) {
    let db = store::open(":memory:").unwrap();
    jarvis_channels::status_dots::init(&db);
    let d = Arc::new(FakeDiscord::default());
    let mut m: HashMap<String, Arc<dyn Channel>> = HashMap::new();
    m.insert("discord".into(), d.clone());
    let now = Arc::new(AtomicI64::new(start));
    let n = now.clone();
    (db.clone(), d, Arc::new(Outbox::new(db, m, Some(Arc::new(move || n.load(Ordering::SeqCst))))), now)
}

fn turn(db: &Db, chat: &str, chat_type: &str, thread: Option<&str>) -> i64 {
    let c = db.lock().unwrap();
    c.execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created) VALUES ('k', 'discord', ?1, ?2, ?3, 't', 'pending', 0)", (chat, thread, chat_type)).unwrap();
    c.last_insert_rowid()
}

/// The thread a piece of work already has, asked for on message `message` (no message: a titled one). The tests of
/// what follows a thread start from one, whoever opened it.
fn existing(title: &str, message: &str) -> String {
    if message.is_empty() { jarvis_channels::threads::marker(title, None) } else { jarvis_channels::threads::marker_on(title, message) }
}

fn msg<'a>(chat: &'a str, thread: Option<&'a str>, text: &'a str, origin: &'a str) -> Message<'a> {
    Message { channel: "discord", chat, thread, text, origin, media: None }
}

#[tokio::test]
async fn a_cron_round_in_a_channel_without_a_thread_stays_in_the_channel() {
    let (_db, d, ob) = setup();
    ob.enqueue(msg("100", None, "**Fatture del mese**: tre bozze pronte\naltro", "cron:j1"));
    ob.tick().await;
    assert!(d.opened.lock().unwrap().is_empty());
    let s = d.sent.lock().unwrap();
    assert_eq!((s.len(), s[0].1.as_deref()), (1, None), "once, in the channel: {s:?}");
}

#[tokio::test]
async fn a_turn_writing_to_another_channel_stays_in_the_channel() {
    let (db, d, ob) = setup();
    let t = turn(&db, "200", "group", None);
    let o = format!("invio:{t}");
    ob.enqueue(msg("100", None, "Migrazione siti: parto", &o));
    ob.tick().await;
    ob.enqueue(msg("100", None, "Migrazione siti: fatto", &o));
    ob.tick().await;
    assert!(d.opened.lock().unwrap().is_empty());
    let s = d.sent.lock().unwrap();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [None, None], "{s:?}");
    // no placeholder is left on a turn for a thread nobody will open
    let kept: Option<String> = db.lock().unwrap().query_row("SELECT thread FROM turns WHERE id = ?1", [t], |r| r.get(0)).unwrap();
    assert_eq!(kept, None);
}

/// A turn with no message to answer (no `msg_id`) writes in the channel; a reply written in a thread stays in it.
#[tokio::test]
async fn a_turn_with_no_message_to_answer_writes_in_the_channel_and_a_reply_in_a_thread_stays_in_it() {
    let (db, d, ob) = setup();
    let t = turn(&db, "100", "group", None);
    ob.enqueue(msg("100", None, "Quei due thread li ha aperti Jarvis ieri", &format!("turno:{t}")));
    let t2 = turn(&db, "100", "group", Some("55"));
    ob.enqueue(msg("100", Some("55"), "risposta nel thread", &format!("invio:{t2}")));
    ob.tick().await;
    assert!(d.opened.lock().unwrap().is_empty());
    let s = d.sent.lock().unwrap();
    assert_eq!((s[0].1.as_deref(), s[1].1.as_deref()), (None, Some("55")), "{s:?}");
}

/// Il messaggio dopo nello stesso canale, dalla stessa conversazione, torna nel thread già aperto: un discorso, un thread.
#[tokio::test]
async fn the_next_reply_of_the_same_conversation_in_the_channel_reuses_its_thread() {
    let (db, d, ob) = setup();
    let t = turn(&db, "100", "group", None);
    ob.enqueue(msg("100", Some(&existing("WhatsApp sull'iPhone", "")), "WhatsApp sull'iPhone: non ancora", &format!("turno:{t}")));
    ob.tick().await;
    let t2 = turn(&db, "100", "group", None);
    ob.enqueue(msg("100", None, "No, non lo sto installando io", &format!("turno:{t2}")));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    let s = d.sent.lock().unwrap();
    assert!(s.iter().all(|(_, th, _)| th.as_deref() == Some("t1")), "{s:?}");
}

#[tokio::test]
async fn no_thread_in_private_chats_nor_outside_discord() {
    let (db, d, ob) = setup();
    turn(&db, "42", "dm", None);
    ob.enqueue(msg("user:921", None, "ciao", "manda:"));
    ob.enqueue(msg("42", None, "ciao", "cron:j"));
    ob.tick().await;
    assert!(d.opened.lock().unwrap().is_empty());
    assert_eq!(d.sent.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_titled_send_with_a_card_records_the_card_and_follow_ups_reuse_the_thread() {
    let (db, d, ob) = setup();
    let m = jarvis_channels::threads::marker("Prova thread tracciati", Some("97e3951f"));
    ob.enqueue(msg("100", Some(&m), "primo", "manda:"));
    ob.enqueue(msg("100", Some(&m), "secondo", "manda:"));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    let card: String = db.lock().unwrap().query_row("SELECT card FROM threads WHERE thread = 't1'", [], |r| r.get(0)).unwrap();
    assert_eq!(card, "97e3951f");
    assert!(d.sent.lock().unwrap().iter().all(|(_, th, _)| th.as_deref() == Some("t1")));
}

#[test]
fn a_chat_that_is_already_a_thread_never_retries_opening_one() {
    use jarvis_channels::channels::discord::{is_thread_kind, thread_open_permanent};
    assert!(thread_open_permanent(Some(50024)), "50024: la chat è già un thread, ritentare non serve");
    assert!(!thread_open_permanent(Some(500)) && !thread_open_permanent(None));
    assert!(is_thread_kind(10) && is_thread_kind(11) && is_thread_kind(12));
    assert!(!is_thread_kind(0) && !is_thread_kind(15));
}

const MIN: i64 = 60_000;

/// A background job started by `turn` in chat 100, with no thread yet (as `jc bg start` or the reading of the
/// launches leave it).
fn job_of(db: &Db, turn: i64, sender: &str, label: &str) -> i64 {
    let c = db.lock().unwrap();
    let meta = format!(r#"{{"sender_id":"{sender}"}}"#);
    c.execute(
        "INSERT INTO bg_jobs (turn_id, key, channel, chat, chat_type, kind, ref, label, meta, started) VALUES (?1, 'k', 'discord', '100', 'group', 'agent', ?2, ?2, ?3, 1000000)",
        (turn, label, meta),
    )
    .unwrap();
    c.last_insert_rowid()
}

/// A turn of the owner for message `msg` of the main channel of chat 100.
fn channel_turn(db: &Db, msg: &str, text: &str) -> i64 {
    let c = db.lock().unwrap();
    let meta = format!(r#"{{"owner":true,"sender_id":"921","msg_id":"{msg}"}}"#);
    c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES ('discord:100:', 'discord', '100', 'group', ?1, 'pending', 1000000, ?2)", (text, meta)).unwrap();
    c.last_insert_rowid()
}

/// 22/12, the owner: «you are opening threads everywhere». A question in the main channel is answered in the channel;
/// only long work gets a thread, on its first progress line and on the message that asked for it, and the lines and the
/// outcome of the job stay in that one.
/// @covers CHTHREAD-05
#[tokio::test]
async fn a_question_gets_no_thread_without_long_work_and_one_with_it() {
    let (db, d, ob, _now) = setup_at(1_000_000);
    let t = channel_turn(&db, "501", "Che ora è il volo?");
    ob.enqueue(msg("100", None, "Alle 18:40", &format!("turno:{t}")));
    // a voice note or a bare file is part of the same answer, even right after a thread was written to
    ob.enqueue(msg("100", Some(&existing("Deploy", "")), "Deploy: fatto", "cron:j1"));
    let file = std::env::temp_dir().join(format!("voice-{}.ogg", std::process::id()));
    std::fs::write(&file, b"x").unwrap();
    ob.enqueue(Message { media: file.to_str(), ..msg("100", None, "", &format!("turno:{t}")) });
    ob.tick().await;
    assert!(d.anchored.lock().unwrap().is_empty());
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [None, Some("t1"), None], "{s:?}");
    let _ = std::fs::remove_file(file);

    let t = channel_turn(&db, "502", "Rifai tutte le slide");
    let job = job_of(&db, t, "921", "slide");
    ob.enqueue(msg("100", None, "Ci lavoro, ti scrivo quando sono pronte", &format!("turno:{t}")));
    ob.tick().await;
    ob.enqueue(msg("100", None, "⏳ slide: partito", &format!("bg:{job}:start")));
    ob.tick().await;
    assert!(d.anchored.lock().unwrap().is_empty(), "a job that just started opens nothing");
    ob.enqueue(msg("100", None, "⏳ slide: ci lavoro da 15 minuti", &format!("bg:{job}:15")));
    ob.enqueue(msg("100", None, "Slide pronte", &format!("bg:{job}:esito")));
    ob.tick().await;
    assert_eq!(*d.anchored.lock().unwrap(), vec![("100".to_string(), "502".to_string())]);
    assert_eq!(d.opened.lock().unwrap().len(), 2, "the cron one and the one of the work");
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s[3..].iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [None, None, Some("t2"), Some("t2")], "{s:?}");
}

/// 22/12: now that a plain answer stays in the channel, the last answer in a thread is often not the last answer. A
/// short message after a newer answer in the channel belongs to the channel, with the job over or still running; a
/// topic word of the thread title still continues the thread. With the job running the long question comes after
/// `FOLLOW_UP_MS`: before that, the person is still carrying the thread from the channel (09/12).
/// @covers CHTHREAD-01
#[tokio::test]
async fn a_short_message_after_a_newer_answer_in_the_channel_stays_there() {
    for running in [false, true] {
        let (db, d, ob, now) = setup_at(1_000_000);
        let ask = |id: &str, question: &str, answer: &str| {
            now.fetch_add(60_000, Ordering::SeqCst);
            let t = channel_turn(&db, id, question);
            ob.enqueue(msg("100", None, answer, &format!("turno:{t}")));
            t
        };
        let t = channel_turn(&db, "501", "Prepara la fattura di dicembre");
        let job = job_of(&db, t, "921", "fattura");
        ob.enqueue(msg("100", Some(&existing("Fattura di dicembre: la preparo", "501")), "Fattura di dicembre: la preparo", &format!("turno:{t}")));
        ob.tick().await;
        if !running {
            db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'done' WHERE id = ?1", [job]).unwrap();
        }
        if running {
            now.fetch_add(31 * MIN, Ordering::SeqCst);
        }
        ask("502", "Che ora parte domani il volo per Milano che ho prenotato ieri sera?", "Alle 18:40");
        ask("503", "E il ritorno?", "Venerdì alle 9");
        ob.tick().await;
        let s = d.sent.lock().unwrap().clone();
        assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), None, None], "running={running}: {s:?}");

        ask("504", "La fattura l'hai mandata?", "Sì, stamattina");
        ob.tick().await;
        let s = d.sent.lock().unwrap().clone();
        assert!(s.iter().any(|(_, th, text)| th.as_deref() == Some("t1") && text.ends_with("Sì, stamattina")), "running={running}: {s:?}");
        assert_eq!(d.opened.lock().unwrap().len(), 1, "running={running}");
    }
}

/// The launches read from Topics are registered AFTER the final reply is queued: the reply stayed in the channel, the
/// progress lines of the jobs open the thread of the work, on the message that asked. One thread for all the jobs of
/// the turn, and whatever the turn says later goes there too, never into a second one.
/// @covers CHTHREAD-05
#[tokio::test]
async fn jobs_registered_after_a_reply_left_in_the_channel_share_one_thread() {
    let (db, d, ob, _now) = setup_at(1_000_000);
    let t = channel_turn(&db, "501", "Controlla i due siti");
    ob.enqueue(msg("100", None, "Lancio due controlli", &format!("turno:{t}")));
    ob.tick().await;
    assert!(d.opened.lock().unwrap().is_empty());
    let (a, b) = (job_of(&db, t, "921", "sito uno"), job_of(&db, t, "921", "sito due"));
    ob.enqueue(msg("100", None, "⏳ sito uno: 15 minuti", &format!("bg:{a}:15")));
    ob.tick().await;
    ob.enqueue(msg("100", None, "⏳ sito due: 15 minuti", &format!("bg:{b}:15")));
    ob.tick().await;
    // the outcome as `wake.rs` sends it: with the thread read from the job row
    let thread: String = db.lock().unwrap().query_row("SELECT thread FROM bg_jobs WHERE id = ?1", [a], |r| r.get(0)).unwrap();
    ob.enqueue(msg("100", Some(&thread), "Sito uno a posto", &format!("bg:{a}:esito")));
    ob.enqueue(msg("100", None, "Sito due a posto", &format!("bg:{b}:esito")));
    ob.enqueue(msg("100", None, "Ho guardato entrambi: tutto a posto", &format!("invio:{t}")));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1, "{:?}", d.opened.lock().unwrap());
    assert_eq!(*d.anchored.lock().unwrap(), vec![("100".to_string(), "501".to_string())]);
    let s = d.sent.lock().unwrap().clone();
    let pointers: Vec<_> = s.iter().filter(|(_, th, text)| th.is_none() && text.starts_with("↪️")).collect();
    assert_eq!(pointers.len(), 1, "the reply asked in the channel leaves a pointer there: {s:?}");
    assert!(s.iter().skip(1).filter(|(_, _, text)| !text.starts_with("↪️")).all(|x| x.1.as_deref() == Some("t1")), "{s:?}");
}

#[tokio::test]
async fn a_file_without_caption_follows_the_last_message_and_never_opens_a_thread() {
    let (_db, d, ob, now) = setup_at(store::now_ms());
    let file = std::env::temp_dir().join(format!("demo-{}.png", std::process::id()));
    std::fs::write(&file, b"x").unwrap();
    let path = file.to_str().unwrap();
    // 01/12: dopo «La demo di ORL Defense 360…» quattro allegati senza didascalia avevano aperto quattro thread
    ob.enqueue(msg("100", Some(&existing("La demo di ORL Defense 360", "")), "La demo di ORL Defense 360 è pronta", "manda:"));
    for _ in 0..4 {
        now.fetch_add(3_000, Ordering::SeqCst);
        ob.enqueue(Message { media: Some(path), ..msg("100", None, "", "manda:") });
    }
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1, "{:?}", d.opened.lock().unwrap());
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.len(), 5);
    assert!(s.iter().all(|(_, th, _)| th.as_deref() == Some("t1")), "gli allegati vanno nel thread del messaggio: {s:?}");
    // un file da solo, senza un messaggio recente nella chat, resta nella chat
    ob.enqueue(Message { media: Some(path), ..msg("300", None, "", "manda:") });
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1, "un file non apre mai un thread");
    assert_eq!(d.sent.lock().unwrap().last().unwrap().1, None);
    let _ = std::fs::remove_file(file);
}

#[tokio::test]
async fn two_sends_for_the_same_card_share_one_thread() {
    let (db, d, ob, _) = setup_at(store::now_ms());
    // due `send-to --card` diversi: ognuno porta un segnaposto suo, col suo titolo
    let a = jarvis_channels::threads::marker("Contratto Acme Impianti: dati mancanti", Some("97e3951f"));
    ob.enqueue(msg("100", Some(&a), "mancano i dati", "manda:"));
    ob.tick().await;
    let b = jarvis_channels::threads::marker("Contratto Acme Impianti: sollecito", Some("97e3951f-1111-2222"));
    ob.enqueue(msg("100", Some(&b), "sollecito mandato", "manda:"));
    ob.tick().await;
    // un'altra card nella stessa chat è un altro lavoro
    let c = jarvis_channels::threads::marker("Altro lavoro", Some("aaaa0000"));
    ob.enqueue(msg("100", Some(&c), "altro", "manda:"));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 2, "{:?}", d.opened.lock().unwrap());
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1"), Some("t2")]);
    // una card chiusa a mano non si riprende
    db.lock().unwrap().execute("INSERT INTO discord_dot_closed (id) VALUES ('t1')", []).unwrap();
    let e = jarvis_channels::threads::marker("Contratto Acme Impianti: firma", Some("97e3951f"));
    ob.enqueue(msg("100", Some(&e), "firmato", "manda:"));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn an_outside_send_stays_in_its_thread_for_two_hours_then_goes_to_the_channel() {
    let (_db, d, ob, now) = setup_at(store::now_ms());
    // 03/12, stesso canale: «L'autorizzazione…» alle 13:01, «Fatto: l'iPhone…» alle 13:12 in un thread nuovo
    ob.enqueue(msg("100", Some(&existing("Autorizzazione sviluppatore", "")), "L'autorizzazione dello sviluppatore è passata", "manda:"));
    ob.tick().await;
    now.fetch_add(11 * MIN, Ordering::SeqCst);
    ob.enqueue(msg("100", None, "Fatto: l'iPhone aziendale si comanda di nuovo da solo", "manda:"));
    ob.tick().await;
    // un altro canale è un altro discorso
    ob.enqueue(msg("200", None, "Sito pubblicato", "manda:"));
    ob.tick().await;
    now.fetch_add(2 * 60 * MIN + MIN, Ordering::SeqCst);
    ob.enqueue(msg("100", None, "Nuovo lavoro: preventivo", "manda:"));
    ob.tick().await;
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1"), None, None], "{s:?}");
    assert_eq!(d.opened.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn turns_of_the_same_conversation_writing_elsewhere_share_one_thread() {
    let (db, d, ob, now) = setup_at(store::now_ms());
    let turn_keyed = |key: &str| {
        let c = db.lock().unwrap();
        c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES (?1, 'discord', '200', 'group', 't', 'done', 0)", [key]).unwrap();
        c.last_insert_rowid()
    };
    let (a, b, other) = (turn_keyed("discord:200:"), turn_keyed("discord:200:"), turn_keyed("discord:300:"));
    ob.enqueue(msg("100", Some(&existing("Migrazione", "")), "Migrazione: parto", &format!("manda:{a}")));
    ob.tick().await;
    now.fetch_add(30 * MIN, Ordering::SeqCst);
    ob.enqueue(msg("100", None, "Migrazione: fatto", &format!("manda:{b}")));
    ob.enqueue(msg("100", None, "Un'altra cosa", &format!("manda:{other}")));
    ob.tick().await;
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1"), None], "{s:?}");
}

#[tokio::test]
async fn a_daily_cron_keeps_its_thread_day_after_day() {
    use jarvis_channels::cron::{Deliver, HostState, Job, Role, RoleSource, Run, Schedule, Scheduler};
    use jarvis_channels::turn::{TurnConfig, TurnQueue};
    let (db, d, ob, _) = setup_at(store::now_ms());
    let bin = env!("CARGO_BIN_EXE_jarvis-channels");
    let tq = TurnQueue::new(db.clone(), ob.clone(), TurnConfig { cmd: vec![bin.into(), "fake-engine".into()], max_seconds: 5 }, Default::default());
    let sch = Scheduler::new(db.clone(), ob.clone(), tq);
    sch.set_role(RoleSource::Fixed(HostState::fixed(Role::All)));
    let job = Job {
        id: "linkedin".into(),
        name: "Attività quotidiana LinkedIn".into(),
        paused: false,
        schedule: Schedule::Every { minutes: 1440 },
        run: Run::Command { argv: vec![bin.into(), "echo".into(), "Tre commenti pubblicati".into()], cwd: None, env: HashMap::new(), timeout_seconds: None, input: None },
        deliver: Some(Deliver { channel: "discord".into(), chat: "100".into(), thread: None }),
        host: None,
        host_reason: None,
    };
    // the thread the job already has: a round never opens one
    ob.enqueue(msg("100", Some(&existing("Attività quotidiana LinkedIn", "")), "Primo commento", "cron:linkedin"));
    ob.tick().await;
    let start = chrono::Utc::now();
    for day in 0..2 {
        *sch.clock.lock().unwrap() = Some(start + chrono::Duration::days(day));
        sch.fire(&job).await;
        ob.tick().await;
    }
    assert_eq!(*d.opened.lock().unwrap(), vec![("100".to_string(), "Attività quotidiana LinkedIn".to_string())], "un job, un thread");
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1"), Some("t1")], "{s:?}");
    // chiuso a mano: il giro dopo scrive nel canale
    db.lock().unwrap().execute("INSERT INTO discord_dot_closed (id) VALUES ('t1')", []).unwrap();
    *sch.clock.lock().unwrap() = Some(start + chrono::Duration::days(2));
    sch.fire(&job).await;
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    assert_eq!(d.sent.lock().unwrap().last().unwrap().1, None);
}

/// 05/12, #danceroom-development (card 5e7af567): the owner asked the same question three times in the main channel
/// within 21 minutes. Every answer went to the thread opened for the first one, nothing showed under the next
/// questions and no tag reached him. Each message that starts long work gets its own thread on that message, named after
/// the job, and what the turn says there is tagged.
/// @covers CHTHREAD-01
#[tokio::test]
async fn each_question_in_the_main_channel_gets_its_own_thread_on_it_and_tags_the_owner() {
    let (db, d, ob, now) = setup_at(1_000_000);
    let owner_turn = |msg: &str| {
        let c = db.lock().unwrap();
        let meta = format!(r#"{{"owner":true,"sender_id":"921","msg_id":"{msg}"}}"#);
        c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES ('discord:100:', 'discord', '100', 'group', '', 'pending', 1000000, ?1)", [meta]).unwrap();
        c.last_insert_rowid()
    };
    let t1 = owner_turn("501");
    let first = job_of(&db, t1, "921", "prima prova");
    ob.enqueue(msg("100", None, "⏳ prima prova: 15 minuti", &format!("bg:{first}:15")));
    ob.enqueue(msg("100", None, "Per me no, la skill da sola non serve", &format!("turno:{t1}")));
    ob.tick().await;
    // the first work is over: a job still running would take the next short message into its thread
    db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'done' WHERE id = ?1", [first]).unwrap();
    now.fetch_add(6 * 60_000, Ordering::SeqCst);
    let t2 = owner_turn("502");
    let second = job_of(&db, t2, "921", "seconda prova");
    ob.enqueue(msg("100", None, "⏳ seconda prova: 15 minuti", &format!("bg:{second}:15")));
    ob.enqueue(msg("100", None, "Ancora no: va usata come programma", &format!("turno:{t2}")));
    ob.tick().await;
    assert_eq!(*d.anchored.lock().unwrap(), vec![("100".to_string(), "501".to_string()), ("100".to_string(), "502".to_string())]);
    assert_eq!(d.opened.lock().unwrap().iter().map(|(_, title)| title.as_str()).collect::<Vec<_>>(), ["prima prova", "seconda prova"]);
    let s = d.sent.lock().unwrap();
    let replies: Vec<_> = s.iter().filter(|(_, th, text)| th.is_some() && !text.contains('⏳')).collect();
    assert_eq!(replies.iter().map(|(_, th, _)| th.clone()).collect::<Vec<_>>(), vec![Some("t1".to_string()), Some("t2".to_string())], "{s:?}");
    assert!(replies.iter().all(|(_, _, text)| text.starts_with("<@921>")), "the thread does not notify: the owner is tagged {s:?}");
}

/// 09/12, a busy channel: five short messages in the main channel on one discourse opened four extra threads. The work of the
/// discourse has a thread (and a job still running in it): every follow-up is answered there, tagged, with one pointer line
/// in the channel, and no thread is opened.
/// @covers CHTHREAD-01
#[tokio::test]
async fn follow_ups_in_the_main_channel_continue_the_existing_thread_with_a_pointer() {
    let (db, d, ob, now) = setup_at(1_000_000);
    let owner_turn = |msg: &str, text: &str| {
        let c = db.lock().unwrap();
        let meta = format!(r#"{{"owner":true,"sender_id":"921","msg_id":"{msg}"}}"#);
        c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES ('discord:100:', 'discord', '100', 'group', ?1, 'pending', 1000000, ?2)", (text, meta)).unwrap();
        c.last_insert_rowid()
    };
    let t0 = owner_turn("500", "Prepara l'ultima slide AboutPharma e la mail");
    let job = job_of(&db, t0, "921", "Slide AboutPharma");
    ob.enqueue(msg("100", None, "⏳ Slide AboutPharma: 15 minuti", &format!("bg:{job}:15")));
    ob.enqueue(msg("100", None, "Slide AboutPharma: ci lavoro", &format!("turno:{t0}")));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    for (i, said) in ["Aggiorni?", "Hai fatto due thread forse o tutto ok?", "ma dovresti aver già inviato mail, forse hai thread inutili", "attento è già partita", "ma io la vedo già partita e vedo 5 thread qua"].iter().enumerate() {
        now.fetch_add(60_000, Ordering::SeqCst);
        let t = owner_turn(&format!("60{i}"), said);
        ob.enqueue(msg("100", None, &format!("Risposta {i}: sì, è partita"), &format!("turno:{t}")));
        ob.tick().await;
    }
    // clone first: re-locking the same mutex inside the assert message deadlocks the test when it fails
    let opened = d.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1, "no new thread: {opened:?}");
    let s = d.sent.lock().unwrap();
    let in_thread: Vec<_> = s.iter().filter(|(_, th, _)| th.as_deref() == Some("t1")).collect();
    assert_eq!(in_thread.len(), 7, "{s:?}");
    assert!(in_thread.iter().skip(1).all(|(_, _, text)| text.starts_with("<@921>")), "{s:?}");
    let pointers: Vec<_> = s.iter().filter(|(_, th, text)| th.is_none() && text.starts_with("↪️")).collect();
    assert_eq!(pointers.len(), 6, "{s:?}");
    assert!(pointers.iter().all(|(_, _, text)| text.contains("Slide AboutPharma")), "{s:?}");
}

/// A short message written soon after the last answer in a thread still continues it; a long unrelated question is a new
/// discourse, answered in the channel.
#[tokio::test]
async fn a_short_follow_up_continues_but_a_new_question_stays_in_the_channel() {
    let (db, d, ob, now) = setup_at(1_000_000);
    let owner_turn = |msg: &str, text: &str| {
        let c = db.lock().unwrap();
        let meta = format!(r#"{{"owner":true,"sender_id":"921","msg_id":"{msg}"}}"#);
        c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES ('discord:100:', 'discord', '100', 'group', ?1, 'pending', 1000000, ?2)", (text, meta)).unwrap();
        c.last_insert_rowid()
    };
    let t1 = owner_turn("501", "Prepara la fattura di dicembre");
    job_of(&db, t1, "921", "fattura");
    ob.enqueue(msg("100", Some(&existing("Fattura di dicembre pronta", "501")), "Fattura di dicembre pronta", &format!("turno:{t1}")));
    ob.tick().await;
    now.fetch_add(60_000, Ordering::SeqCst);
    let t2 = owner_turn("502", "Aggiorni?");
    ob.enqueue(msg("100", None, "Quasi finita", &format!("turno:{t2}")));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    now.fetch_add(60_000, Ordering::SeqCst);
    let t3 = owner_turn("503", "Altra cosa: puoi controllare i backup del server di produzione stanotte e dirmi se sono completi?");
    ob.enqueue(msg("100", None, "Backup: controllo", &format!("turno:{t3}")));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1, "no work started: no thread");
    assert_eq!(d.sent.lock().unwrap().last().unwrap().1, None, "the answer stays in the channel");
}

/// A turn of a guest (sender 1545, not the owner) for a message written where `key` says: the main channel
/// (`discord:100:`) or a thread (`discord:100:<thread>`).
fn guest_turn(db: &Db, key: &str, msg: &str, text: &str) -> i64 {
    let thread = key.rsplit(':').next().filter(|t| !t.is_empty());
    let meta = format!(r#"{{"owner":false,"sender_id":"1545","msg_id":"{msg}"}}"#);
    let c = db.lock().unwrap();
    c.execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'discord', '100', ?2, 'group', ?3, 'pending', 1000000, ?4)", (key, thread, text, meta)).unwrap();
    c.last_insert_rowid()
}

/// The morning of 15/12 in a work channel: the answer to the guest opened thread t1 on his message, a job of his
/// kept running in it for hours, and he went on talking INSIDE the thread.
async fn guest_busy_in_a_thread_with_a_running_job() -> (Db, Arc<FakeDiscord>, Arc<Outbox>, Arc<AtomicI64>) {
    let (db, d, ob, now) = setup_at(1_000_000);
    let t0 = guest_turn(&db, "discord:100:", "500", "Metti online la rubrica");
    let job = job_of(&db, t0, "1545", "Rubrica clienti (PWA documenti + push)");
    ob.enqueue(msg("100", None, "⏳ Rubrica: 15 minuti", &format!("bg:{job}:15")));
    ob.enqueue(msg("100", None, "è online (CI verde su main, pagina risponde 200). Puoi provare la rubrica", &format!("turno:{t0}")));
    ob.tick().await;
    now.fetch_add(10 * 60_000, Ordering::SeqCst);
    let t1 = guest_turn(&db, "discord:100:t1", "501", "No ho il mio export, dammi credenziali per entrare nel mio studio e dimmi come scaricare l'app sul telefono");
    ob.enqueue(msg("100", Some("t1"), "Credenziali in privato, l'app si installa dal link", &format!("turno:{t1}")));
    ob.tick().await;
    (db, d, ob, now)
}

/// 15/12, a work channel: 18 minutes after his last message in that thread the guest wrote in the main channel
/// about something else (sharing the screen of the studio PC). The answer went into the old thread, with a pointer in
/// the channel, only because his job was still running there. A running job does not make every message of its
/// person a follow-up: a long message on another topic, written outside the thread they were using, is its own
/// discourse, answered in the channel.
/// @covers CHTHREAD-01
#[tokio::test]
async fn a_new_request_beside_a_running_job_stays_in_the_channel() {
    let (db, d, ob, now) = guest_busy_in_a_thread_with_a_running_job().await;
    now.fetch_add(18 * 60_000, Ordering::SeqCst);
    let t = guest_turn(&db, "discord:100:", "502", "Jarvis devo vedere una cosa sul pc fisico nello studio che ho un problema tecnico come possiamo condividere lo schermo lo schermo insieme a te?");
    ob.enqueue(msg("100", None, "Lo schermo dal vivo non lo vedo: mandami uno screenshot", &format!("turno:{t}")));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1, "no new thread");
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.last().map(|(_, th, _)| th.clone()), Some(None), "{s:?}");
    // the one pointer is that of the first reply, which followed the thread its job had opened
    assert_eq!(s.iter().filter(|(_, th, text)| th.is_none() && text.starts_with("↪️")).count(), 1, "no new pointer to the old thread: {s:?}");
}

/// Same morning, same running job: a long message on the same work (it names the rubrica of the thread title) and,
/// hours later, a status question with no topic of its own still continue the job's thread, with their pointer.
/// @covers CHTHREAD-01
#[tokio::test]
async fn a_follow_up_on_the_same_work_beside_a_running_job_continues_its_thread() {
    let (db, d, ob, now) = guest_busy_in_a_thread_with_a_running_job().await;
    now.fetch_add(18 * 60_000, Ordering::SeqCst);
    let t = guest_turn(&db, "discord:100:", "502", "La rubrica non mi fa aggiungere i contatti delle aziende che ho esportato, puoi controllare cosa non va?");
    ob.enqueue(msg("100", None, "Controllo l'import della rubrica", &format!("turno:{t}")));
    ob.tick().await;
    now.fetch_add(3 * 3_600_000, Ordering::SeqCst);
    let t = guest_turn(&db, "discord:100:", "503", "A che punto sei?");
    ob.enqueue(msg("100", None, "Quasi finito", &format!("turno:{t}")));
    ob.tick().await;
    let opened = d.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1, "no new thread: {opened:?}");
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().filter(|(_, th, _)| th.as_deref() == Some("t1")).count(), 5, "{s:?}");
    assert_eq!(s.iter().filter(|(_, th, text)| th.is_none() && text.starts_with("↪️")).count(), 3, "{s:?}");
}

/// A progress line of a job registered without a thread follows the thread its turn answers in, not the main channel.
/// @covers CHTHREAD-02
#[tokio::test]
async fn a_job_progress_line_follows_the_thread_of_its_turn() {
    let (db, d, ob) = setup();
    let t = turn(&db, "100", "group", Some("t9"));
    db.lock()
        .unwrap()
        .execute("INSERT INTO bg_jobs (id, turn_id, key, channel, chat, chat_type, kind, ref, label, meta, started) VALUES (7, ?1, 'k', 'discord', '100', 'group', 'agent', 'a1', 'slide', '{}', 0)", [t])
        .unwrap();
    ob.enqueue(msg("100", None, "⏳ slide: partito, ti scrivo a 15 minuti", "bg:7:start"));
    ob.tick().await;
    assert_eq!(d.sent.lock().unwrap()[0].1.as_deref(), Some("t9"));
}

/// 09/12: a card born from the chat of another card (its mother) has no thread of its own: it writes in the mother's thread.
/// @covers CHTHREAD-02
#[tokio::test]
async fn a_daughter_card_writes_in_the_thread_of_its_mother() {
    let (db, d, ob) = setup();
    ob.enqueue(msg("100", Some(&jarvis_channels::threads::marker("Pagina standard", Some("5025b82c"))), "Pagina standard: parto", "manda:"));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    db.lock().unwrap().execute("INSERT INTO card_parents (card, parent) VALUES ('b9326243', '5025b82c')", []).unwrap();
    ob.enqueue(msg("100", Some(&jarvis_channels::threads::marker("Forme Schede", Some("b9326243"))), "Forme Schede: parto", "manda:"));
    ob.tick().await;
    // clone first: re-locking the same mutex inside the assert message deadlocks the test when it fails
    let opened = d.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1, "no new thread: {opened:?}");
    let s = d.sent.lock().unwrap();
    assert_eq!(s.iter().map(|(_, th, _)| th.as_deref()).collect::<Vec<_>>(), vec![Some("t1"), Some("t1")], "{s:?}");
}

/// 10/12, live test in pm-jarvis: note_mother stores full ids while `--card` arrives abbreviated, and the lookup
/// only matched a short stored id against a long one, so the daughter opened a thread of its own. @covers CHTHREAD-02
#[tokio::test]
async fn a_daughter_named_by_short_id_finds_a_mother_stored_by_full_id() {
    let (db, d, ob) = setup();
    ob.enqueue(msg("100", Some(&jarvis_channels::threads::marker("Pagina standard", Some("5025b82c"))), "Pagina standard: parto", "manda:"));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1);
    db.lock().unwrap().execute("INSERT INTO card_parents (card, parent) VALUES ('b9326243-b96d-4d10-ba26-1bc75f7de22d', '5025b82c-19fa-4682-93d2-7852298b4d41')", []).unwrap();
    ob.enqueue(msg("100", Some(&jarvis_channels::threads::marker("Forme Schede", Some("b9326243"))), "Forme Schede: parto", "manda:"));
    ob.tick().await;
    // clone first: re-locking the same mutex inside the assert message deadlocks the test when it fails
    let opened = d.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1, "no new thread: {opened:?}");
    let s = d.sent.lock().unwrap();
    assert_eq!(s.iter().map(|(_, th, _)| th.as_deref()).collect::<Vec<_>>(), vec![Some("t1"), Some("t1")], "{s:?}");
}

/// The board API names the creating chat `openerTopicId` (there is no `createdByTopicId`): the mother is read from
/// that real shape. @covers CHTHREAD-02
#[test]
fn the_mother_is_read_from_the_opener_field_of_the_board_json() {
    let board: serde_json::Value = serde_json::from_str(
        r#"{"tasks":[{"id":"5025b82c-1","assignedTopicId":"topic-m","openerTopicId":"topic-x","status":"in_progress"},
                    {"id":"b9326243-2","assignedTopicId":"topic-d","openerTopicId":"topic-m","openerName":"Pagina standard"},
                    {"id":"c0ffee00-3","assignedTopicId":"topic-e"}]}"#,
    )
    .unwrap();
    let tasks = board["tasks"].as_array().unwrap();
    assert_eq!(jarvis_channels::threads::mother_of(tasks, "b9326243"), Some(("b9326243-2".into(), "5025b82c-1".into())));
    assert_eq!(jarvis_channels::threads::mother_of(tasks, "c0ffee00"), None);
}

/// 09/12, #manutenzioni: a job launched from a thread closed as a duplicate kept writing there. Closing as a duplicate
/// moves the job to the kept thread, and stops one that does what a job of the kept thread already does.
/// @covers CHTHREAD-03
#[test]
fn closing_a_duplicate_moves_its_jobs_and_stops_the_twin_ones() {
    let db = store::open(":memory:").unwrap();
    let ins = "INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, topic_id, kind, ref, label, meta, started, state) VALUES (1, 'k', 'discord', 'c', ?1, 'group', 'T', 'command', ?2, ?3, '{}', 1, ?4)";
    {
        let c = db.lock().unwrap();
        c.execute(ins, ("dup", "a", "move the prefix", "running")).unwrap();
        c.execute(ins, ("dup", "b", "twin work", "running")).unwrap();
        c.execute(ins, ("kept", "c", "twin work", "done")).unwrap();
    }
    assert_eq!(jarvis_channels::threads::merge_duplicate(&db, "dup", "kept"), (1, 1));
    let c = db.lock().unwrap();
    let row = |r: &str| c.query_row("SELECT thread, state FROM bg_jobs WHERE ref = ?1", [r], |x| Ok((x.get::<_, String>(0)?, x.get::<_, String>(1)?))).unwrap();
    assert_eq!(row("a"), ("kept".into(), "running".into()));
    assert_eq!(row("b"), ("kept".into(), "cancelled".into()));
}

/// A job started before its turn had a thread follows the thread the turn gets later (card 6cf9a7e9).
#[tokio::test]
async fn a_job_started_before_the_turn_had_a_thread_follows_the_thread_the_turn_gets_later() {
    let (db, _d, ob, _now) = setup_at(1_000_000);
    let t = turn(&db, "200", "group", None);
    db.lock()
        .unwrap()
        .execute(
            "INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, kind, ref, label, meta, started) VALUES (?1, 'k', 'discord', '200', NULL, 'group', 'command', 'p', 'build', '{}', 0)",
            [t],
        )
        .unwrap();
    // the conversation already has a thread there: the send goes into it, and the turn and its job take it
    let before = turn(&db, "200", "group", None);
    ob.enqueue(msg("200", Some(&existing("Build notturna", "")), "Build: preparo", &format!("manda:{before}")));
    ob.tick().await;
    ob.enqueue(msg("200", None, "Avvio la compilazione di stanotte", &format!("manda:{t}")));
    ob.tick().await;
    let (turn_thread, job_thread): (Option<String>, Option<String>) = {
        let c = db.lock().unwrap();
        (
            c.query_row("SELECT thread FROM turns WHERE id = ?1", [t], |r| r.get(0)).unwrap(),
            c.query_row("SELECT thread FROM bg_jobs WHERE turn_id = ?1", [t], |r| r.get(0)).unwrap(),
        )
    };
    assert!(turn_thread.is_some());
    assert_eq!(job_thread, turn_thread, "the outcome of the job goes where the work already is");
}

/// Card d30f4b61: outcomes of jobs opened one thread each. A job that never reached a progress line says its outcome in
/// the channel, once, and leaves no placeholder behind.
/// @covers CHTHREAD-02
#[tokio::test]
async fn the_outcome_of_a_job_with_no_thread_goes_to_the_channel() {
    let (db, d, ob, _now) = setup_at(1_000_000);
    let t = channel_turn(&db, "501", "Controlla il sito");
    let job = job_of(&db, t, "921", "sito");
    ob.enqueue(msg("100", None, "⏳ sito: partito", &format!("bg:{job}:start")));
    ob.enqueue(msg("100", None, "Sito a posto", &format!("bg:{job}:esito")));
    ob.enqueue(msg("100", None, "Il sito è ancora fermo", &format!("bg:{job}:appeso:1")));
    ob.tick().await;
    assert!(d.opened.lock().unwrap().is_empty());
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [None, None, None], "{s:?}");
    let kept: Option<String> = db.lock().unwrap().query_row("SELECT thread FROM bg_jobs WHERE id = ?1", [job], |r| r.get(0)).unwrap();
    assert_eq!(kept, None);
}
