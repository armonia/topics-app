// A cron turn sends something with `jc s` while it works, then ends with its final text. In the owner's direct chat,
// when everything sent was a file, the final text is the message and must reach the queue next to the file: on 11/12
// at 13:00 the «Regia» cron (turn 999154) sent the image and its text was logged as `testo_finale_privato`, never
// delivered. A text sent with `jc s` keeps the old report rule: once the queue delivers it, its row is emptied and the
// duplicate check cannot see it, so the same text would arrive twice (turn 995691, 23/11). AUTOMATION_FAILED and
// NO_REPLY never leave. Anywhere else (a client's Discord channel that only ever saw cron turns) the final text after a
// send stays the report for the owner and never reaches the channel.
// The turns go through the real queue (TurnQueue) with a fake `sh -c` engine that calls the real binary (`s`) on the
// same channels.sqlite, and the real Outbox delivers through a fake channel: the production path.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const FINAL: &str = "ORL Defense, sito senza 3D: il prima e dopo è nell'immagine qui sopra.";
const SENT: &str = "Sessioni: tre ferme da ieri, le ho riavviate. Nessuna aspetta te.";

#[derive(Default)]
struct Fake {
    sent: Mutex<Vec<String>>,
}

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _chat: &str, text: &str, _: Option<&str>) -> SendResult {
        let mut s = self.sent.lock().unwrap();
        s.push(text.into());
        SendResult::ok_id(format!("out-{}", s.len()))
    }
    async fn stop(&self) {}
}

/// What the engine sends with `jc s` during the turn.
enum Sends {
    /// `jc s --file`: stays queued (nothing delivers it)
    File,
    /// `jc s "<SENT>"`: the engine waits until the queue has delivered it, then prints its final text
    Text,
}

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    outbox: Arc<Outbox>,
    ch: Arc<Fake>,
    dir: PathBuf,
    image: PathBuf,
    sends: Sends,
    final_text: String,
}

impl Harness {
    fn new(name: &str, sends: Sends, final_text: &str) -> Harness {
        // the default texts are under test, not the live instance's rule files
        unsafe { std::env::set_var("JARVIS_RULES_DIR", std::env::temp_dir().join("jc-cron-file-no-rules")) };
        let dir = std::env::temp_dir().join(format!("jc-cron-file-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let image = dir.join("affiancata.png");
        std::fs::write(&image, b"png").unwrap();
        // `s --file` stores the absolute path as the OS resolves it (/private/var on macOS)
        let image = image.canonicalize().unwrap();
        // the texts go through files: an apostrophe would break the sh quoting, and the environment is shared by the
        // tests running in parallel
        std::fs::write(dir.join("sent.txt"), SENT).unwrap();
        std::fs::write(dir.join("final.txt"), final_text).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let d = dir.display();
        let send = match sends {
            Sends::File => format!("'{BIN}' s --file '{}' >/dev/null", image.display()),
            Sends::Text => format!("'{BIN}' s \"$(cat '{d}/sent.txt')\" >/dev/null; while [ ! -f '{d}/delivered' ]; do sleep 0.05; done"),
        };
        let script = format!("export JARVIS_CHANNELS_HOME='{d}'; {send}; cat '{d}/final.txt'");
        let ch = Arc::new(Fake::default());
        let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), ch.clone() as Arc<dyn Channel>)]);
        let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        // owners shaped like the live config (fake ids)
        let rules = Rules { owners: vec!["whatsapp:+390000000001".into(), "whatsapp:1000000000001".into(), "discord:100000000000000001".into(), "telegram:100000001".into()], ..Default::default() };
        Harness { queue: TurnQueue::new(db.clone(), outbox.clone(), cfg, rules), outbox, ch, db, dir, image, sends, final_text: final_text.into() }
    }

    /// Runs one cron turn to `channel`/`chat` and checks what `jc s` sent; returns the rows the final text left in the
    /// queue (origin `turno:<id>`).
    async fn run(&self, channel: &str, chat: &str) -> Vec<String> {
        self.run_as(channel, chat, "cron").await
    }

    async fn run_as(&self, channel: &str, chat: &str, chat_type: &'static str) -> Vec<String> {
        let meta = Meta { agent: "main".into(), owner: true, ..Default::default() };
        self.queue.submit(Submit { key: "cron:regia".into(), channel, chat, thread: None, chat_type, text: "guarda le sessioni", meta });
        if let Sends::Text = self.sends {
            self.deliver_sent_text().await;
        }
        self.queue.idle().await;
        let turn = self.turn();
        let rows = self.outbox();
        if let Sends::File = self.sends {
            let image = self.image.display().to_string();
            assert!(rows.iter().any(|(o, _, m)| *o == format!("invio:{turn}") && m.as_deref() == Some(image.as_str())), "the file sent during the turn is queued: {rows:?}");
        }
        rows.into_iter().filter(|(o, _, _)| *o == format!("turno:{turn}")).map(|(_, t, _)| t).collect()
    }

    /// The queue delivers the text sent with `jc s` while the turn is still open, as in production: its row ends up
    /// `sent` with the text emptied. Then the engine may print its final text.
    async fn deliver_sent_text(&self) {
        for _ in 0..400 {
            let pending = self.db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox WHERE origin LIKE 'invio:%' AND status = 'pending'", [], |r| r.get::<_, i64>(0)).unwrap();
            if pending > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        self.outbox.tick().await;
        let rows = self.outbox();
        assert!(rows.iter().any(|(o, t, _)| o.starts_with("invio:") && t.is_empty()), "the text sent with `jc s` is delivered and emptied: {rows:?}");
        assert_eq!(*self.ch.sent.lock().unwrap(), vec![SENT.to_string()]);
        std::fs::write(self.dir.join("delivered"), b"").unwrap();
    }

    /// What ended up in the outbound queue: (origin, text, media).
    fn outbox(&self) -> Vec<(String, String, Option<String>)> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT origin, text, media FROM outbox ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0).unwrap(), r.get(1).unwrap(), r.get(2).unwrap()))).unwrap().map(Result::unwrap).collect()
    }

    fn turn(&self) -> i64 {
        self.db.lock().unwrap().query_row("SELECT id FROM turns WHERE key = 'cron:regia'", [], |r| r.get(0)).unwrap()
    }

    fn final_queued(&self, rows: &[String]) -> bool {
        rows.iter().any(|t| *t == self.final_text)
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn a_cron_to_the_owner_direct_chat_delivers_both_the_file_and_its_final_text() {
    let h = Harness::new("regia", Sends::File, FINAL);
    // Regia reports to the owner's WhatsApp by its lid
    let rows = h.run("whatsapp", "1000000000001@lid").await;
    assert!(h.final_queued(&rows), "the final text of the cron turn is queued too: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_to_the_main_chat_by_number_delivers_its_final_text() {
    let h = Harness::new("main", Sends::File, FINAL);
    // `principale` resolves to the first owner's WhatsApp number, without the +
    let rows = h.run("whatsapp", "390000000001").await;
    assert!(h.final_queued(&rows), "the final text of the cron turn is queued too: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_to_a_channel_with_only_cron_turns_keeps_its_final_report_private_after_a_send() {
    let h = Harness::new("client-channel", Sends::File, FINAL);
    // a client's Discord channel: no group turn ever, so it does not look like a group
    let rows = h.run("discord", "200000000000000001").await;
    assert!(!h.final_queued(&rows), "the report after a send never reaches a channel that is not the owner's: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_that_sent_a_text_does_not_repeat_it_as_its_final_text() {
    let h = Harness::new("same-text", Sends::Text, SENT);
    let rows = h.run("whatsapp", "1000000000001@lid").await;
    assert!(rows.is_empty(), "the text already delivered with `jc s` does not leave a second time: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_that_sent_a_text_keeps_a_longer_final_text_as_its_report() {
    let h = Harness::new("longer-text", Sends::Text, &format!("{SENT}\nControllate alle 13:00."));
    let rows = h.run("whatsapp", "1000000000001@lid").await;
    assert!(rows.is_empty(), "after a text sent with `jc s` the final text is the report, as before: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_that_sent_a_file_keeps_automation_failed_private() {
    let h = Harness::new("failed", Sends::File, "AUTOMATION_FAILED\nPostiz non risponde, riprovo al prossimo giro.");
    let rows = h.run("whatsapp", "1000000000001@lid").await;
    assert!(rows.is_empty(), "AUTOMATION_FAILED after a file stays private: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_that_sent_a_file_and_says_no_reply_stays_silent() {
    let h = Harness::new("no-reply", Sends::File, "NO_REPLY");
    let rows = h.run("whatsapp", "1000000000001@lid").await;
    assert!(rows.is_empty(), "NO_REPLY sends nothing: {:?}", h.outbox());
    h.done();
}

// The owner's direct chat (not a cron): `jc s "X"` is delivered and its queue row emptied, then the turn ends with the
// same "X". The duplicate check must still recognise it (23/11, turn 995691): sent twice before.
#[tokio::test]
async fn an_owner_dm_turn_does_not_repeat_a_delivered_text_as_its_final_text() {
    let h = Harness::new("dm-same-text", Sends::Text, SENT);
    let rows = h.run_as("whatsapp", "1000000000001@lid", "dm").await;
    assert!(rows.is_empty(), "the text already delivered with `jc s` does not leave a second time: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn an_owner_dm_turn_still_delivers_a_different_final_text_after_a_sent_one() {
    let h = Harness::new("dm-other-text", Sends::Text, "Altra cosa: ecco la risposta vera.");
    let rows = h.run_as("whatsapp", "1000000000001@lid", "dm").await;
    assert!(h.final_queued(&rows), "a different final text is the answer: {:?}", h.outbox());
    h.done();
}
