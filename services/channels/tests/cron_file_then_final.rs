// A cron turn sends a file with `jc s --file` while it works, then ends with its final text. In the owner's direct
// chat the final text is the message and must reach the queue next to the file: on 11/12 at 13:00 the «Regia» cron
// (turn 999154) sent the image and its text was logged as `testo_finale_privato`, never delivered.
// Anywhere else (a client's Discord channel that only ever saw cron turns) the final text after a send stays the
// report for the owner and never reaches the channel.
// The turns go through the real queue (TurnQueue) with a fake `sh -c` engine that calls the real binary (`s --file`)
// on the same channels.sqlite: the production path, not a function called by hand.
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const FINAL: &str = "ORL Defense, sito senza 3D: il prima e dopo è nell'immagine qui sopra.";

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    dir: PathBuf,
    image: PathBuf,
}

impl Harness {
    fn new(name: &str) -> Harness {
        // the default texts are under test, not the live instance's rule files
        unsafe { std::env::set_var("JARVIS_RULES_DIR", std::env::temp_dir().join("jc-cron-file-no-rules")) };
        let dir = std::env::temp_dir().join(format!("jc-cron-file-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let image = dir.join("affiancata.png");
        std::fs::write(&image, b"png").unwrap();
        // `s --file` stores the absolute path as the OS resolves it (/private/var on macOS)
        let image = image.canonicalize().unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        // the engine sends the file during the turn, then prints its final text
        let script = format!(
            "export JARVIS_CHANNELS_HOME='{d}'; '{b}' s --file '{i}' >/dev/null; printf '%s' \"$FINAL_TEXT\"",
            d = dir.display(),
            b = BIN,
            i = image.display()
        );
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        // the final text goes through the environment: its apostrophe would break the sh quoting
        unsafe { std::env::set_var("FINAL_TEXT", FINAL) };
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        // owners shaped like the live config (fake ids)
        let rules = Rules { owners: vec!["whatsapp:+390000000001".into(), "whatsapp:1000000000001".into(), "discord:100000000000000001".into(), "telegram:100000001".into()], ..Default::default() };
        Harness { queue: TurnQueue::new(db.clone(), outbox, cfg, rules), db, dir, image }
    }

    fn cron(&self, channel: &str, chat: &str) {
        let meta = Meta { agent: "main".into(), owner: true, ..Default::default() };
        self.queue.submit(Submit { key: "cron:regia".into(), channel, chat, thread: None, chat_type: "cron", text: "guarda le sessioni", meta });
    }

    /// Runs one cron turn to `channel`/`chat`: the file is always queued; returns whether the final text is too.
    async fn run(&self, channel: &str, chat: &str) -> bool {
        self.cron(channel, chat);
        self.queue.idle().await;
        let turn = self.turn();
        let rows = self.outbox();
        let image = self.image.display().to_string();
        let file = rows.iter().any(|(o, _, m)| *o == format!("invio:{turn}") && m.as_deref() == Some(image.as_str()));
        let final_text = rows.iter().any(|(o, t, _)| *o == format!("turno:{turn}") && t == FINAL);
        assert!(file, "the file sent during the turn is queued: {rows:?}");
        final_text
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

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn a_cron_to_the_owner_direct_chat_delivers_both_the_file_and_its_final_text() {
    let h = Harness::new("regia");
    // Regia reports to the owner's WhatsApp by its lid
    let final_text = h.run("whatsapp", "1000000000001@lid").await;
    assert!(final_text, "the final text of the cron turn is queued too: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_to_the_main_chat_by_number_delivers_its_final_text() {
    let h = Harness::new("main");
    // `principale` resolves to the first owner's WhatsApp number, without the +
    let final_text = h.run("whatsapp", "390000000001").await;
    assert!(final_text, "the final text of the cron turn is queued too: {:?}", h.outbox());
    h.done();
}

#[tokio::test]
async fn a_cron_to_a_channel_with_only_cron_turns_keeps_its_final_report_private_after_a_send() {
    let h = Harness::new("client-channel");
    // a client's Discord channel: no group turn ever, so it does not look like a group
    let final_text = h.run("discord", "200000000000000001").await;
    assert!(!final_text, "the report after a send never reaches a channel that is not the owner's: {:?}", h.outbox());
    h.done();
}
