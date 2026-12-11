// A cron turn sends a file with `jc s --file` while it works, then ends with its final text. In the owner's private
// chat the final text is the message and must reach the queue next to the file: on 11/12 at 13:00 the «Regia» cron
// (turn 999154) sent the image and its text was logged as `testo_finale_privato`, never delivered.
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
        Harness { queue: TurnQueue::new(db.clone(), outbox, cfg, Rules::default()), db, dir, image }
    }

    fn cron(&self, chat: &str) {
        let meta = Meta { agent: "main".into(), owner: true, ..Default::default() };
        self.queue.submit(Submit { key: "cron:regia".into(), channel: "f", chat, thread: None, chat_type: "cron", text: "guarda le sessioni", meta });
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
async fn a_cron_to_the_owner_private_chat_delivers_both_the_file_and_its_final_text() {
    let h = Harness::new("private");
    h.cron("1");
    h.queue.idle().await;
    let turn = h.turn();
    let rows = h.outbox();
    let image = h.image.display().to_string();
    assert!(rows.iter().any(|(o, _, m)| *o == format!("invio:{turn}") && m.as_deref() == Some(image.as_str())), "the file sent during the turn is queued: {rows:?}");
    assert!(rows.iter().any(|(o, t, _)| *o == format!("turno:{turn}") && t == FINAL), "the final text of the cron turn is queued too: {rows:?}");
    h.done();
}

#[tokio::test]
async fn a_cron_to_a_group_keeps_its_final_report_private_after_a_send() {
    let h = Harness::new("group");
    // someone already wrote in this chat as a group: a send there makes the final text the report for the owner
    h.db.lock().unwrap().execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('f:g:', 'f', 'g', 'group', 'ciao', 'done', 0)", []).unwrap();
    h.cron("g");
    h.queue.idle().await;
    let turn = h.turn();
    let rows = h.outbox();
    assert!(rows.iter().any(|(o, _, _)| *o == format!("invio:{turn}")), "the file is queued: {rows:?}");
    assert!(!rows.iter().any(|(o, _, _)| *o == format!("turno:{turn}")), "in a group the final report stays private: {rows:?}");
    h.done();
}
