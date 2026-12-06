//! Un discorso nuovo su Discord apre un thread (threads.rs); una risposta resta dov'è; nei privati niente thread.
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

fn msg<'a>(chat: &'a str, thread: Option<&'a str>, text: &'a str, origin: &'a str) -> Message<'a> {
    Message { channel: "discord", chat, thread, text, origin, media: None }
}

#[tokio::test]
async fn a_cron_round_in_a_channel_opens_a_thread_named_after_the_work() {
    let (db, d, ob) = setup();
    ob.enqueue(msg("100", None, "**Fatture del mese**: tre bozze pronte\naltro", "cron:j1"));
    ob.tick().await;
    assert_eq!(*d.opened.lock().unwrap(), vec![("100".to_string(), "Fatture del mese: tre bozze pronte".to_string())]);
    assert_eq!(d.sent.lock().unwrap()[0].1.as_deref(), Some("t1"), "il messaggio va nel thread, non nel canale");
    let (link, thread): (String, String) = db.lock().unwrap().query_row("SELECT link, thread FROM threads", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((link.as_str(), thread.as_str()), ("https://discord.com/channels/g/t1", "t1"));
}

#[tokio::test]
async fn a_turn_writing_to_another_channel_opens_one_thread_and_stays_there() {
    let (db, d, ob) = setup();
    let t = turn(&db, "200", "group", None);
    let o = format!("invio:{t}");
    ob.enqueue(msg("100", None, "Migrazione siti: parto", &o));
    ob.tick().await;
    ob.enqueue(msg("100", None, "Migrazione siti: fatto", &o));
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 1, "un turno, un discorso");
    let s = d.sent.lock().unwrap();
    assert!(s.iter().all(|(_, th, _)| th.as_deref() == Some("t1")), "{s:?}");
}

/// 04/12, #zeno-growth: il proprietario scrive nel canale principale, Visione e Jarvis (taggato da Visione) gli rispondevano
/// nel canale. La risposta apre il suo thread; una risposta in un thread resta nel thread.
#[tokio::test]
async fn a_reply_in_the_main_channel_opens_its_thread_and_a_reply_in_a_thread_stays_in_it() {
    let (db, d, ob) = setup();
    let t = turn(&db, "100", "group", None);
    ob.enqueue(msg("100", None, "Quei due thread li ha aperti Jarvis ieri", &format!("turno:{t}")));
    let t2 = turn(&db, "100", "group", Some("55"));
    ob.enqueue(msg("100", Some("55"), "risposta nel thread", &format!("invio:{t2}")));
    ob.tick().await;
    assert_eq!(*d.opened.lock().unwrap(), vec![("100".to_string(), "Quei due thread li ha aperti Jarvis ieri".to_string())]);
    let s = d.sent.lock().unwrap();
    assert_eq!((s[0].1.as_deref(), s[1].1.as_deref()), (Some("t1"), Some("55")), "nel canale principale non resta niente");
}

/// Il messaggio dopo nello stesso canale, dalla stessa conversazione, torna nel thread già aperto: un discorso, un thread.
#[tokio::test]
async fn the_next_reply_of_the_same_conversation_in_the_channel_reuses_its_thread() {
    let (db, d, ob) = setup();
    let t = turn(&db, "100", "group", None);
    ob.enqueue(msg("100", None, "WhatsApp sull'iPhone: non ancora", &format!("turno:{t}")));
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

#[tokio::test]
async fn a_file_without_caption_follows_the_last_message_and_never_opens_a_thread() {
    let (_db, d, ob, now) = setup_at(store::now_ms());
    let file = std::env::temp_dir().join(format!("demo-{}.png", std::process::id()));
    std::fs::write(&file, b"x").unwrap();
    let path = file.to_str().unwrap();
    // 01/12: dopo «La demo di ORL Defense 360…» quattro allegati senza didascalia avevano aperto quattro thread
    ob.enqueue(msg("100", None, "La demo di ORL Defense 360 è pronta", "manda:"));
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
async fn an_outside_send_stays_in_its_thread_for_two_hours_then_opens_a_new_one() {
    let (_db, d, ob, now) = setup_at(store::now_ms());
    // 03/12, stesso canale: «L'autorizzazione…» alle 13:01, «Fatto: l'iPhone…» alle 13:12 in un thread nuovo
    ob.enqueue(msg("100", None, "L'autorizzazione dello sviluppatore è passata", "manda:"));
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
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1"), Some("t2"), Some("t3")], "{s:?}");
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
    ob.enqueue(msg("100", None, "Migrazione: parto", &format!("manda:{a}")));
    ob.tick().await;
    now.fetch_add(30 * MIN, Ordering::SeqCst);
    ob.enqueue(msg("100", None, "Migrazione: fatto", &format!("manda:{b}")));
    ob.enqueue(msg("100", None, "Un'altra cosa", &format!("manda:{other}")));
    ob.tick().await;
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1"), Some("t2")], "{s:?}");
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
    let start = chrono::Utc::now();
    for day in 0..2 {
        *sch.clock.lock().unwrap() = Some(start + chrono::Duration::days(day));
        sch.fire(&job).await;
        ob.tick().await;
    }
    assert_eq!(*d.opened.lock().unwrap(), vec![("100".to_string(), "Attività quotidiana LinkedIn".to_string())], "un job, un thread");
    let s = d.sent.lock().unwrap().clone();
    assert_eq!(s.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [Some("t1"), Some("t1")], "{s:?}");
    // chiuso a mano: il giro dopo ne apre uno nuovo
    db.lock().unwrap().execute("INSERT INTO discord_dot_closed (id) VALUES ('t1')", []).unwrap();
    *sch.clock.lock().unwrap() = Some(start + chrono::Duration::days(2));
    sch.fire(&job).await;
    ob.tick().await;
    assert_eq!(d.opened.lock().unwrap().len(), 2);
}

/// 05/12, #danceroom-development (card 5e7af567): the owner asked the same question three times in the main channel
/// within 21 minutes. Every answer went to the thread opened for the first one, nothing showed under the next
/// questions and no tag reached him. Each message written in the channel gets its thread on that message, tagged.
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
    ob.enqueue(msg("100", None, "Per me no, la skill da sola non serve", &format!("turno:{t1}")));
    ob.tick().await;
    now.fetch_add(6 * 60_000, Ordering::SeqCst);
    let t2 = owner_turn("502");
    ob.enqueue(msg("100", None, "Ancora no: va usata come programma", &format!("turno:{t2}")));
    ob.tick().await;
    assert_eq!(*d.anchored.lock().unwrap(), vec![("100".to_string(), "501".to_string()), ("100".to_string(), "502".to_string())]);
    let s = d.sent.lock().unwrap();
    assert_eq!(s.iter().map(|(_, th, _)| th.clone()).collect::<Vec<_>>(), vec![Some("t1".to_string()), Some("t2".to_string())], "{s:?}");
    assert!(s.iter().all(|(_, _, text)| text.starts_with("<@921>")), "the thread does not notify: the owner is tagged {s:?}");
}
