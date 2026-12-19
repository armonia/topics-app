// Le funzioni di avanzamento dipendono da cosa il canale sa fare (`Capabilities`), non dal suo nome. Un canale finto che
// dichiara la capacità la ha, anche se si chiama «f» o «whatsapp»; uno che non la dichiara no, anche se si chiama «discord».
use async_trait::async_trait;
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::channel::{Activity, Capabilities, Channel, Inbound, SendResult};
use jarvis_channels::engine::Live;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue, progress_view};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

struct Fake {
    name: &'static str,
    caps: Capabilities,
    seen: Mutex<Vec<(Option<String>, Activity)>>,
}

impl Fake {
    fn new(name: &'static str, edits: bool, reacts: bool) -> Arc<Self> {
        Arc::new(Self { name, caps: Capabilities { edits, reacts }, seen: Mutex::default() })
    }
    fn count(&self, s: Activity) -> usize {
        self.seen.lock().unwrap().iter().filter(|(_, a)| *a == s).count()
    }
}

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        self.name
    }
    fn capabilities(&self) -> Capabilities {
        self.caps
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok()
    }
    async fn show_activity(&self, _: &str, _: Option<&str>, msg: Option<&str>, s: Activity) {
        self.seen.lock().unwrap().push((msg.map(str::to_string), s));
    }
    async fn stop(&self) {}
}

fn outbox(f: &Arc<Fake>, db: &store::Db) -> Arc<Outbox> {
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([(f.name.to_string(), f.clone() as Arc<dyn Channel>)]);
    Arc::new(Outbox::new(db.clone(), channels, None))
}

fn db(name: &str) -> store::Db {
    let dir = std::env::temp_dir().join(format!("jc-capabilities-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap()
}

#[test]
fn the_outbox_reports_what_the_channel_declares_and_nothing_for_an_unknown_one() {
    let d = db("outbox");
    let o = outbox(&Fake::new("f", true, false), &d);
    assert_eq!(o.capabilities("f"), Capabilities { edits: true, reacts: false });
    assert_eq!(o.capabilities("nessuno"), Capabilities::default());
    // un canale che si chiama «discord» e non dichiara niente non ha niente
    let o = outbox(&Fake::new("discord", false, false), &d);
    assert_eq!(o.capabilities("discord"), Capabilities::default());
}

fn live(text: &str, tools: &[&str]) -> Live {
    Live { tools: tools.iter().map(|t| t.to_string()).collect(), text: text.into(), ..Default::default() }
}

#[test]
fn turn_steps_show_on_any_channel_that_edits_and_never_on_one_that_does_not() {
    let d = db("steps");
    let tools = live("", &["Bash: ls", "Read: README.md"]);
    // un canale che modifica i messaggi, qualunque nome abbia (WhatsApp, Telegram, uno nuovo)
    for name in ["f", "whatsapp", "telegram", "domani"] {
        let o = outbox(&Fake::new(name, true, false), &d);
        let shown = progress_view(&tools, false, name, &o);
        assert!(shown.contains("guarda una cartella") && shown.contains("legge un file") && !shown.contains("Bash"), "{name}: {shown:?}");
    }
    // uno che non modifica non ne mostra, nemmeno se si chiama discord: un messaggio nuovo a ogni passo sarebbe rumore
    for name in ["discord", "f"] {
        let o = outbox(&Fake::new(name, false, true), &d);
        assert_eq!(progress_view(&tools, false, name, &o), "", "{name}");
    }
    // il testo che cresce dove la risposta parte comunque ha la precedenza, e senza passi né testo non c'è niente
    let o = outbox(&Fake::new("f", true, false), &d);
    let growing = progress_view(&live("Sto guardando", &["Bash: ls"]), true, "f", &o);
    assert!(growing.contains("Sto guardando") && !growing.contains("Bash: ls"), "{growing:?}");
    assert_eq!(progress_view(&live("", &[]), true, "f", &o), "");
}

fn queue(f: &Arc<Fake>, d: &store::Db) -> Arc<TurnQueue> {
    let cfg = TurnConfig { cmd: vec!["/bin/true".into()], max_seconds: 5 };
    TurnQueue::new(d.clone(), outbox(f, d), cfg, Rules::default())
}

fn add_job(d: &store::Db, channel: &str, chat: &str, explicit: bool) -> i64 {
    let meta = Meta { msg_id: Some("m1".into()), explicit_send_only: explicit, ..Default::default() };
    bg::register(
        d,
        &NewJob { turn_id: 1, key: &format!("{channel}:{chat}"), channel, chat, thread: None, chat_type: "dm", topic_id: "T", kind: "command", reference: "p1", label: "x", eta_min: None, meta: &serde_json::to_string(&meta).unwrap(), wakes: true, started: 1 },
    )
    .unwrap()
}

async fn settle() {
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
}

#[tokio::test]
async fn a_background_job_gets_the_hourglass_on_any_channel_that_reacts_and_the_outcome_when_it_closes() {
    for name in ["f", "whatsapp", "telegram", "discord:visione"] {
        let d = db(&format!("react-{}", name.replace(':', "-")));
        let f = Fake::new(name, false, true);
        let q = queue(&f, &d);
        let id = add_job(&d, name, "c1", false);
        q.bg_typing(100_000);
        settle().await;
        assert_eq!(f.count(Activity::Working), 1, "{name}: ⏳ sul messaggio d'origine");
        assert!(f.seen.lock().unwrap().contains(&(Some("m1".into()), Activity::Working)), "{name}");
        q.bg_typing(110_000);
        settle().await;
        assert_eq!(f.count(Activity::Working), 1, "{name}: una volta per lavoro");
        bg::settle(&d, id, "ended", Some(0), 115_000);
        q.bg_typing(130_000);
        settle().await;
        assert_eq!(f.count(Activity::Done), 1, "{name}: ✅ a lavoro chiuso");
    }
}

#[tokio::test]
async fn a_channel_that_does_not_react_gets_no_hourglass_even_if_it_is_called_discord() {
    let d = db("no-react");
    let f = Fake::new("discord", true, false);
    let q = queue(&f, &d);
    let id = add_job(&d, "discord", "c1", false);
    q.bg_typing(100_000);
    bg::settle(&d, id, "ended", Some(0), 105_000);
    q.bg_typing(120_000);
    settle().await;
    assert_eq!(f.count(Activity::Typing), 1, "«sta scrivendo» non dipende dalla capacità");
    assert_eq!(f.count(Activity::Working) + f.count(Activity::Done) + f.count(Activity::Failed), 0, "{:?}", f.seen.lock().unwrap());
}

#[tokio::test]
async fn a_walled_guest_chat_with_explicit_send_gets_no_hourglass() {
    let d = db("explicit");
    let f = Fake::new("whatsapp", true, true);
    let q = queue(&f, &d);
    add_job(&d, "whatsapp", "g1", true);
    q.bg_typing(100_000);
    settle().await;
    assert_eq!(f.count(Activity::Working), 0, "ai gruppi a invio esplicito non si allarga");
    assert_eq!(f.count(Activity::Typing), 1);
}

// ---------------------------------------------------------------------------------------------------------------------
// Un messaggio che la piattaforma non lascia più modificare (WhatsApp: 15 minuti) non ferma l'avanzamento: si toglie e se ne
// scrive uno nuovo, e l'ultimo passo resta visibile.
use jarvis_channels::outbox::{Message, Progressed};
use jarvis_channels::turn::refresh_progress;

/// Un canale che accetta `edits` modifiche per messaggio e poi le rifiuta (come WhatsApp dopo 15 minuti); `creates` dice
/// quante scritture nuove riescono ancora. Tiene ciò che vede la chat: i messaggi di avanzamento ancora in piedi.
struct Limited {
    edits_left: Mutex<usize>,
    creates_left: Mutex<usize>,
    next: Mutex<u32>,
    // (handle, testo) dei messaggi che la chat vede ora
    visible: Mutex<Vec<(String, String)>>,
}

impl Limited {
    fn new(edits: usize, creates: usize) -> Arc<Self> {
        Arc::new(Self { edits_left: Mutex::new(edits), creates_left: Mutex::new(creates), next: Mutex::new(0), visible: Mutex::default() })
    }
    fn visible(&self) -> Vec<(String, String)> {
        self.visible.lock().unwrap().clone()
    }
}

#[async_trait]
impl Channel for Limited {
    fn name(&self) -> &str {
        "f"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities { edits: true, reacts: false }
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok()
    }
    async fn progress(&self, _: &str, _: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
        match handle {
            None => {
                let mut left = self.creates_left.lock().unwrap();
                if *left == 0 {
                    return None;
                }
                *left -= 1;
                let mut n = self.next.lock().unwrap();
                *n += 1;
                let h = format!("m{n}");
                self.visible.lock().unwrap().push((h.clone(), text.into()));
                Some(h)
            }
            Some(h) => {
                let mut left = self.edits_left.lock().unwrap();
                if *left == 0 {
                    return None;
                }
                *left -= 1;
                self.visible.lock().unwrap().iter_mut().find(|(id, _)| id == h).map(|v| v.1 = text.into())?;
                Some(h.to_string())
            }
        }
    }
    async fn progress_end(&self, _: &str, _: Option<&str>, handle: &str) {
        self.visible.lock().unwrap().retain(|(id, _)| id != handle);
    }
    async fn stop(&self) {}
}

fn limited_outbox(f: &Arc<Limited>, d: &store::Db) -> Arc<Outbox> {
    Arc::new(Outbox::new(d.clone(), HashMap::from([("f".to_string(), f.clone() as Arc<dyn Channel>)]), None))
}

#[tokio::test]
async fn a_refused_edit_removes_the_old_progress_message_and_writes_a_new_one_with_the_last_step() {
    let d = db("renew");
    let f = Limited::new(2, 10);
    let o = limited_outbox(&f, &d);
    assert_eq!(o.progress_renewing("f", "1", None, None, "passo 1").await, Progressed::Created("m1".into()));
    assert_eq!(o.progress_renewing("f", "1", None, Some("m1"), "passo 2").await, Progressed::Kept("m1".into()));
    assert_eq!(o.progress_renewing("f", "1", None, Some("m1"), "passo 3").await, Progressed::Kept("m1".into()));
    // da qui la piattaforma non lascia più modificare m1
    assert_eq!(o.progress_renewing("f", "1", None, Some("m1"), "passo 4").await, Progressed::Renewed("m2".into()));
    assert_eq!(f.visible(), [("m2".to_string(), "passo 4".to_string())], "un solo messaggio in chat, con l'ultimo passo");
    // la riga di recupero di un riavvio segue il messaggio vivo: m1 è chiuso, m2 aperto
    let open: Vec<String> = {
        let c = d.lock().unwrap();
        let mut q = c.prepare("SELECT remote_id FROM outbox WHERE status = 'avanzamento'").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(open, ["m2"]);
}

#[tokio::test]
async fn when_the_new_message_cannot_be_written_either_the_old_one_is_gone_and_the_next_round_retries() {
    let d = db("renew-lost");
    let f = Limited::new(0, 1);
    let o = limited_outbox(&f, &d);
    assert_eq!(o.progress_renewing("f", "1", None, None, "passo 1").await, Progressed::Created("m1".into()));
    // modifica rifiutata e scrittura nuova rifiutata: niente messaggio fermo e falso, e il giro dopo riprova
    assert_eq!(o.progress_renewing("f", "1", None, Some("m1"), "passo 2").await, Progressed::Lost { removed: true });
    assert!(f.visible().is_empty());
    assert_eq!(o.progress_renewing("f", "1", None, None, "passo 2").await, Progressed::Lost { removed: false }, "senza vecchio e senza scritture: niente");
}

#[tokio::test]
async fn the_turn_progress_follows_the_new_handle_in_the_open_stream() {
    let d = db("renew-stream");
    let f = Limited::new(1, 10);
    let o = limited_outbox(&f, &d);
    let dest = Message { channel: "f", chat: "1", thread: None, text: "", origin: "turno:7", media: None };
    let rows = |d: &store::Db| -> Vec<(String, String)> {
        let c = d.lock().unwrap();
        let mut q = c.prepare("SELECT status, remote_id FROM outbox WHERE origin = 'turno:7' ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    };
    let (h, shown) = refresh_progress(&d, &o, &dest, true, None, "passo 1").await;
    assert_eq!((h.as_deref(), shown), (Some("m1"), true));
    let (h, shown) = refresh_progress(&d, &o, &dest, true, h.as_deref(), "passo 2").await;
    assert_eq!((h.as_deref(), shown), (Some("m1"), true));
    // la modifica non riesce più: nuovo messaggio, e il flusso aperto passa al nuovo handle
    let (h, shown) = refresh_progress(&d, &o, &dest, true, h.as_deref(), "passo 3").await;
    assert_eq!((h.as_deref(), shown), (Some("m2"), true));
    assert_eq!(f.visible(), [("m2".to_string(), "passo 3".to_string())]);
    assert_eq!(rows(&d), [("revocato".to_string(), "m1".to_string()), ("streaming".to_string(), "m2".to_string())], "il flusso vecchio è chiuso, quello nuovo aperto");
}

#[tokio::test]
async fn a_failed_round_keeps_the_step_to_show_again_and_a_channel_without_edits_never_renews() {
    let d = db("renew-retry");
    // nessuna scrittura riesce: il testo non risulta mostrato, così il giro dopo riprova
    let f = Limited::new(0, 0);
    let o = limited_outbox(&f, &d);
    let dest = Message { channel: "f", chat: "1", thread: None, text: "", origin: "turno:8", media: None };
    assert_eq!(refresh_progress(&d, &o, &dest, false, None, "passo 1").await, (None, false));
    // un canale che non dichiara né implementa la modifica non ha avanzamento: niente da rinnovare, e niente righe
    let g = Fake::new("f", false, false);
    let o = outbox(&g, &d);
    assert_eq!(refresh_progress(&d, &o, &dest, false, None, "passo 1").await, (None, false));
}
