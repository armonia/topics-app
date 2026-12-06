//! Un messaggio che non si può consegnare si chiude invece di restare in coda. Il 06/11 un messaggio per «il proprietario»
//! (un nome al posto del numero) è stato ritentato 27 volte in 12 ore, ognuna 90 s di coda ferma, e `jc health`
//! lo segnalava senza che nessuno lo vedesse.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{BACKOFF_MS, Message, Outbox};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
// un numero vero nella forma, che non risponde mai: come WhatsApp con «il proprietario@s.whatsapp.net»
const DEAD: &str = "393330000000";

/// Un canale WhatsApp che consegna a tutti tranne a `DEAD`, e a nessuno quando è `down` (scollegato).
/// `on_send` gira a ogni invio, dopo aver letto `down` e prima della risposta.
#[derive(Default)]
struct OneDeadChat {
    tried: Mutex<Vec<String>>,
    down: AtomicBool,
    on_send: Mutex<Option<Box<dyn Fn(&str) + Send>>>,
}

#[async_trait]
impl Channel for OneDeadChat {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, chat: &str, text: &str, _: Option<&str>) -> SendResult {
        let down = self.down.load(Ordering::SeqCst);
        if let Some(f) = self.on_send.lock().unwrap().as_ref() {
            f(text);
        }
        let mut tried = self.tried.lock().unwrap();
        tried.push(format!("{chat} {text}"));
        match (down, chat == DEAD) {
            (true, _) => SendResult::err("client is not connected"),
            (false, true) => SendResult::err("nessuna risposta dal canale in 90 s"),
            (false, false) => SendResult::ok_id(format!("wa-{}", tried.len())),
        }
    }
    async fn stop(&self) {}
}

struct Setup {
    home: PathBuf,
    db: Db,
    ch: Arc<OneDeadChat>,
    outbox: Outbox,
    now: Arc<AtomicI64>,
}

/// Coda su file in una cartella sua, così `health` la legge; l'orologio parte `ago` ms prima dell'ora vera e lo si
/// manda avanti a mano.
fn setup(name: &str, ago: i64) -> Setup {
    let home = std::env::temp_dir().join(format!("channels-recapito-{name}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&home).unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    let ch = Arc::new(OneDeadChat::default());
    let now = Arc::new(AtomicI64::new(store::now_ms() - ago));
    let n = Arc::clone(&now);
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), ch.clone() as Arc<dyn Channel>)]);
    let outbox = Outbox::new(db.clone(), channels, Some(Arc::new(move || n.load(Ordering::SeqCst))));
    Setup { home, db, ch, outbox, now }
}

fn wa<'a>(chat: &'a str, text: &'a str) -> Message<'a> {
    Message { channel: "whatsapp", chat, thread: None, text, origin: "manda:", media: None }
}

fn row(db: &Db, id: i64) -> (String, i64, Option<String>) {
    db.lock().unwrap().query_row("SELECT status, attempts, error FROM outbox WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
}

/// Ciò che dice un giro di `health` in una cartella nuova, al proprietario e nel diario: un diario finto, mai quello vero.
fn health(home: &Path) -> String {
    let mut said = String::new();
    let mut diary = String::new();
    assert!(jarvis_channels::health::round(home, store::now_ms(), &mut |t| said.push_str(&format!("{t}\n")), &mut |t, _| {
        diary.push_str(&format!("{t}\n"));
        true
    }));
    said + &diary
}

fn jc(home: &Path, args: &[&str]) -> (i32, String) {
    let out = Command::new(BIN).env("JARVIS_CHANNELS_HOME", home).env_remove("JARVIS_TURN_ID").args(args).output().unwrap();
    (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).into_owned())
}

#[tokio::test]
async fn a_whatsapp_chat_given_by_name_is_refused_at_once_and_never_tried() {
    let s = setup("nome", 0);
    // le chat già viste: il privato del proprietario su WhatsApp e, con lo stesso nome, uno su Discord
    {
        let c = s.db.lock().unwrap();
        let ins = "INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES (?1, ?2, ?3, 'dm', 'ciao', 'done', 1, ?4)";
        c.execute(ins, ("whatsapp:5000000000007@lid:", "whatsapp", "5000000000007@lid", r#"{"sender_name":"Owner, Acme"}"#)).unwrap();
        c.execute(ins, ("discord:user:9211:", "discord", "user:9211", r#"{"sender_name":"Owner"}"#)).unwrap();
    }
    // dalla riga di comando: errore a chi scrive, con l'id giusto da usare, exit 1, in coda niente
    let (code, out) = jc(&s.home, &["send-to", "whatsapp", "Owner", "Foo NON ancora disdetto"]);
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("non mandato: «Owner» non è una chat WhatsApp") && out.contains("jc chats owner"), "{out}");
    assert!(out.contains("whatsapp\t5000000000007@lid\tprivata\tOwner, Acme") && !out.contains("user:9211"), "{out}");
    let rows: i64 = s.db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0)).unwrap();
    assert_eq!(rows, 0, "il messaggio rifiutato non entra in coda");
    // il numero e l'id del canale passano come prima
    for chat in ["+393000000000", "1234567890123@lid"] {
        let (code, out) = jc(&s.home, &["send-to", "whatsapp", chat, "ciao"]);
        assert_eq!((code, out.starts_with("in coda (")), (0, true), "{chat}: {out}");
    }
    // da dentro il servizio (un cron, un lavoro): niente coda, una riga fallita col perché, che health vede
    assert_eq!(s.outbox.enqueue(wa("Owner", "dal cron")), None);
    s.outbox.tick().await;
    let tried = s.ch.tried.lock().unwrap().clone();
    assert!(tried.iter().all(|t| !t.starts_with("Owner")), "mai provato: {tried:?}");
    let (status, attempts, error): (String, i64, String) =
        s.db.lock().unwrap().query_row("SELECT status, attempts, error FROM outbox WHERE chat = 'Owner'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    assert_eq!((status.as_str(), attempts), ("failed", 0));
    assert!(error.contains("non è una chat WhatsApp"), "{error}");
    let h = health(&s.home);
    assert!(h.contains("1 messaggi non consegnati su whatsapp nell'ultima ora"), "{h}");
    std::fs::remove_dir_all(&s.home).ok();
}

#[tokio::test]
async fn a_message_failing_while_the_channel_delivers_the_others_stops_after_six_attempts_and_health_shows_it() {
    // nato 70 minuti fa, si chiude un quarto d'ora fa: health lo deve contare dall'ora in cui si è chiuso
    let s = setup("tentativi", 70 * 60_000);
    let dead = s.outbox.enqueue(wa(DEAD, "non arriverà")).unwrap();
    s.outbox.tick().await;
    // cinque ritentativi brevi: fin lì può essere un canale che singhiozza, il messaggio resta in coda. Intanto il
    // canale consegna gli altri messaggi, come il 06/11 (Punto, cron, risposte)
    for (i, wait) in BACKOFF_MS.iter().enumerate() {
        assert_eq!(row(&s.db, dead).0, "pending", "dopo {} tentativi è ancora in coda", i + 1);
        s.now.fetch_add(wait / 2, Ordering::SeqCst);
        s.outbox.enqueue(wa("300000000000", &format!("altro {i}")));
        s.outbox.tick().await;
        s.now.fetch_add(wait - wait / 2, Ordering::SeqCst);
        s.outbox.tick().await;
    }
    // il sesto fallisce dopo che il canale ha consegnato gli altri: chiuso, niente ritentativo ogni mezz'ora per un giorno
    let (status, attempts, error) = row(&s.db, dead);
    assert_eq!((status.as_str(), attempts), ("failed", 6));
    assert_eq!(error.as_deref(), Some("nessuna risposta dal canale in 90 s"));
    let h = health(&s.home);
    assert!(h.contains("1 messaggi non consegnati su whatsapp nell'ultima ora"), "{h}");
    assert!(!h.contains("fermi in coda"), "{h}");
    s.now.fetch_add(3_600_000, Ordering::SeqCst);
    s.outbox.tick().await;
    assert_eq!(s.ch.tried.lock().unwrap().iter().filter(|t| t.starts_with(DEAD)).count(), 6, "non si ritenta più");
    std::fs::remove_dir_all(&s.home).ok();
}

#[tokio::test]
async fn a_queued_message_is_taken_back_by_its_id_even_while_the_round_is_sending() {
    let s = setup("revoca", 0);
    let first = s.outbox.enqueue(wa("300000000000", "primo")).unwrap();
    let second = s.outbox.enqueue(wa("1234567890123@lid", "secondo")).unwrap();
    // la revoca arriva mentre il giro manda il primo: il secondo, già letto dalla coda, non parte più
    let db = s.db.clone();
    *s.ch.on_send.lock().unwrap() = Some(Box::new(move |text| {
        if text == "primo" {
            jarvis_channels::outbox::revoke_unsent(&db, second).unwrap();
        }
    }));
    s.outbox.tick().await;
    assert_eq!(*s.ch.tried.lock().unwrap(), ["300000000000 primo"]);
    assert_eq!(row(&s.db, second).0, "revocato");
    // dalla riga di comando: un messaggio in attesa si toglie, uno partito o che non c'è no
    let third = s.outbox.enqueue(wa(DEAD, "terzo")).unwrap();
    assert_eq!(jc(&s.home, &["revoke", &third.to_string()]), (0, format!("tolto dalla coda: {third}\n")));
    assert_eq!(row(&s.db, third).0, "revocato");
    let (code, out) = jc(&s.home, &["revoke", &first.to_string()]);
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("è «sent»"), "{out}");
    assert_eq!(jc(&s.home, &["revoke", "999999"]).0, 1);
    s.now.fetch_add(3_600_000, Ordering::SeqCst);
    s.outbox.tick().await;
    assert_eq!(s.ch.tried.lock().unwrap().len(), 1, "niente di revocato è partito");
    std::fs::remove_dir_all(&s.home).ok();
}

/// Il canale cade subito dopo aver consegnato un messaggio: quello nato insieme non si perde, perché dal suo tentativo
/// precedente il canale non ha più consegnato niente a nessuno (WhatsApp scollegato il 04/11 e il 05/11).
#[tokio::test]
async fn a_message_caught_by_an_outage_right_after_another_delivery_waits_for_the_channel() {
    let s = setup("guasto", 0);
    s.outbox.enqueue(wa("300000000000", "partito prima del guasto"));
    let caught = s.outbox.enqueue(wa("1234567890123@lid", "preso dal guasto")).unwrap();
    // il giro parte un attimo dopo: l'invio riuscito è dopo la nascita del messaggio preso dal guasto
    s.now.fetch_add(1, Ordering::SeqCst);
    let ch = Arc::clone(&s.ch);
    *s.ch.on_send.lock().unwrap() = Some(Box::new(move |text| {
        if text == "partito prima del guasto" {
            ch.down.store(true, Ordering::SeqCst);
        }
    }));
    // due ore giù: sei tentativi e oltre, mai chiuso
    for _ in 0..8 {
        s.outbox.tick().await;
        s.now.fetch_add(900_000, Ordering::SeqCst);
    }
    let (status, attempts, _) = row(&s.db, caught);
    assert_eq!(status, "pending", "dopo {attempts} tentativi a canale giù resta in coda");
    assert!(attempts >= 6, "{attempts}");
    s.ch.down.store(false, Ordering::SeqCst);
    for _ in 0..3 {
        s.now.fetch_add(900_000, Ordering::SeqCst);
        s.outbox.tick().await;
    }
    assert_eq!(row(&s.db, caught).0, "sent");
    std::fs::remove_dir_all(&s.home).ok();
}

// 11/11: da Topics `send-to` non ha mai l'id del turno (JARVIS_TURN_ID non arriva): il messaggio passava per un'iniziativa,
// apriva un thread nuovo e non menzionava chi aspettava. Con UN solo turno in corso in quella chat è il suo; con due no.
#[tokio::test]
async fn a_send_to_without_a_turn_id_belongs_to_the_only_turn_running_in_that_chat() {
    let s = setup("senza-id", 0);
    let ins = "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'discord', '1564', ?2, 'group', 'fai', 'pending', 1, '{\"owner\":true}')";
    let first = {
        let c = s.db.lock().unwrap();
        c.execute(ins, ("discord:1564:11", "11")).unwrap();
        c.last_insert_rowid()
    };
    let origin = |text: &str| -> String { s.db.lock().unwrap().query_row("SELECT origin FROM outbox WHERE text = ?1", [text], |r| r.get(0)).unwrap() };
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", "uno"]);
    assert_eq!(code, 0, "{out}");
    assert_eq!(origin("uno"), format!("manda:{first}"));
    // un comando di un cron non è l'agente del turno
    let out = Command::new(BIN).env("JARVIS_CHANNELS_HOME", &s.home).env_remove("JARVIS_TURN_ID").env("JARVIS_CRON_JOB", "j1").args(["send-to", "discord", "1564", "dal-cron"]).output().unwrap();
    assert!(out.status.success());
    assert_eq!(origin("dal-cron"), "manda:");
    // con un thread dato da chi scrive non si indovina niente
    jc(&s.home, &["send-to", "discord", "1564", "--thread", "99", "due"]);
    assert_eq!(origin("due"), "manda:");
    // il turno di un ospite non conta: il suo agente scrive con JARVIS_TURN_ID
    s.db.lock().unwrap().execute("UPDATE turns SET meta = '{}' WHERE id = ?1", [first]).unwrap();
    jc(&s.home, &["send-to", "discord", "1564", "ospite"]);
    assert_eq!(origin("ospite"), "manda:");
    s.db.lock().unwrap().execute("UPDATE turns SET meta = '{\"owner\":true}' WHERE id = ?1", [first]).unwrap();
    // due thread al lavoro nella stessa chat: non si sa di chi è
    s.db.lock().unwrap().execute(ins, ("discord:1564:12", "12")).unwrap();
    jc(&s.home, &["send-to", "discord", "1564", "tre"]);
    assert_eq!(origin("tre"), "manda:");
}
