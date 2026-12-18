//! `jarvis-channels send` dentro il turno di un vocale: il binario vero, la cartella dati in /tmp, una TTS finta.
//! Prova il percorso che gira in produzione (main.rs send_cmd -> turn::send_explicit), non un helper.
use jarvis_channels::store;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

struct Env {
    home: PathBuf,
    bin: PathBuf,
}

impl Env {
    fn new(tag: &str) -> Env {
        let root = std::env::temp_dir().join(format!("jc-voice-send-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (home, bin) = (root.join("home"), root.join("bin"));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        // TTS finta: registra il testo ricevuto, dorme se richiesto, scrive il file dato in --write-media (ultimo argomento)
        let tts = bin.join("fake-tts");
        std::fs::write(&tts, "#!/bin/sh\nfor a; do last=\"$a\"; done\nwhile [ $# -gt 0 ]; do [ \"$1\" = --text ] && text=\"$2\"; shift; done\n\
            echo \"$text\" >> \"$FAKE_TTS_LOG\"\n[ -n \"$FAKE_TTS_SLEEP\" ] && sleep \"$FAKE_TTS_SLEEP\"\n[ -n \"$FAKE_TTS_FAIL\" ] && exit 1\necho mp3 > \"$last\"\n").unwrap();
        // ffmpeg finto: l'ultimo argomento è l'ogg d'uscita
        let ff = bin.join("ffmpeg");
        std::fs::write(&ff, "#!/bin/sh\nfor a; do last=\"$a\"; done\necho ogg > \"$last\"\n").unwrap();
        for f in [&tts, &ff] {
            std::fs::set_permissions(f, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        }
        Env { home, bin }
    }

    fn db(&self) -> store::Db {
        store::open(self.home.join("channels.sqlite").to_str().unwrap()).unwrap()
    }

    fn turn(&self, id: i64, chat_type: &str, media: &[&str]) {
        let meta = serde_json::json!({ "media": media }).to_string();
        self.db().lock().unwrap().execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (?1, 'k', 'whatsapp', '393330000001', ?2, 'ciao', 'pending', 0, ?3)", (id, chat_type, meta)).unwrap();
    }

    fn command(&self, turn: i64, text: &str) -> Command {
        let mut c = Command::new(BIN);
        let path = format!("{}:{}", self.bin.display(), std::env::var("PATH").unwrap_or_default());
        c.args(["send", text]).env("JARVIS_CHANNELS_HOME", &self.home).env("PATH", path)
            .env("JARVIS_VOICE_REPLIES", "1").env("EDGE_TTS_BIN", self.bin.join("fake-tts")).env("FAKE_TTS_LOG", self.tts_log())
            .env("JARVIS_TURN_CHANNEL", "whatsapp").env("JARVIS_TURN_CHAT", "393330000001").env("JARVIS_TURN_ID", turn.to_string())
            .env_remove("JARVIS_TURN_THREAD");
        c
    }

    fn send(&self, turn: i64, text: &str) -> Output {
        self.command(turn, text).output().unwrap()
    }

    fn tts_log(&self) -> PathBuf {
        self.home.join("tts.log")
    }

    fn tts_calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.tts_log()).map(|s| s.lines().map(String::from).collect()).unwrap_or_default()
    }

    /// (testo, file) di ogni riga della coda di questo turno
    fn queue(&self, turn: i64) -> Vec<(String, Option<String>)> {
        let db = self.db();
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT text, media FROM outbox WHERE origin = ?1 ORDER BY id").unwrap();
        q.query_map([format!("invio:{turn}")], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    }

    fn voice_marks(&self, turn: i64) -> i64 {
        self.db().lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = 'invio_a_voce' AND detail = ?1", [format!("turno:{turn}")], |r| r.get(0)).unwrap()
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.home.parent().unwrap_or(Path::new("/nonexistent-never")));
    }
}

fn is_voice(row: &(String, Option<String>)) -> bool {
    row.0.is_empty() && row.1.as_deref().is_some_and(|f| f.ends_with(".ogg"))
}

/// Chi manda un vocale in privato riceve un vocale anche se l'agente risponde con `send`, una volta per turno.
#[test]
fn send_in_a_voice_dm_queues_one_voice_note() {
    let e = Env::new("dm");
    e.turn(1, "dm", &["/m/in/anna.ogg"]);
    let o = e.send(1, "Domani alle 9 va bene");
    assert!(o.status.success(), "{o:?}");
    assert!(String::from_utf8_lossy(&o.stdout).contains("a voce"), "{o:?}");
    let q = e.queue(1);
    assert_eq!(q.len(), 1, "{q:?}");
    assert!(is_voice(&q[0]), "{q:?}");
    assert_eq!(e.voice_marks(1), 1, "il segno nel registro lo scrive `send`");
    assert_eq!(e.tts_calls(), vec!["Domani alle 9 va bene"]);
    // il secondo invio dello stesso turno resta testo
    e.send(1, "Un secondo messaggio");
    let q = e.queue(1);
    assert_eq!(q.len(), 2, "{q:?}");
    assert_eq!(q[1], ("Un secondo messaggio".to_string(), None));
    assert_eq!(e.tts_calls().len(), 1);
}

/// Due `send` insieme (Claude Code lancia spesso i Bash in parallelo): un solo vocale, l'altro parte in testo.
#[test]
fn parallel_sends_make_one_voice_note() {
    let e = Env::new("par");
    e.turn(21, "dm", &["/m/in/anna.ogg"]);
    let mut a = e.command(21, "Primo messaggio");
    let mut b = e.command(21, "Secondo messaggio");
    a.env("FAKE_TTS_SLEEP", "2");
    b.env("FAKE_TTS_SLEEP", "2");
    let (ca, cb) = (a.spawn().unwrap(), b.spawn().unwrap());
    let (oa, ob) = (ca.wait_with_output().unwrap(), cb.wait_with_output().unwrap());
    assert!(oa.status.success() && ob.status.success(), "{oa:?} {ob:?}");
    let q = e.queue(21);
    assert_eq!(q.iter().filter(|r| is_voice(r)).count(), 1, "{q:?}");
    assert_eq!(q.iter().filter(|r| r.1.is_none() && !r.0.is_empty()).count(), 1, "l'altro invio parte in testo: {q:?}");
    assert_eq!(e.voice_marks(21), 1);
}

/// Nei gruppi `send` resta testo: il registro delle promesse legge il testo, e il ponte dei turni col muro scade a 30 s.
#[test]
fn send_in_a_group_stays_text() {
    let e = Env::new("group");
    e.turn(31, "group", &["/m/in/anna.ogg"]);
    let o = e.send(31, "Fatto, è online");
    assert!(o.status.success(), "{o:?}");
    assert_eq!(e.queue(31), vec![("Fatto, è online".to_string(), None)]);
    assert!(e.tts_calls().is_empty(), "la voce non va nemmeno generata");
    assert_eq!(e.voice_marks(31), 0);
}

/// Un testo che le regole d'uscita cambierebbero, o che non sta intero nel vocale, parte scritto.
#[test]
fn send_with_rewritten_or_long_text_stays_text() {
    let e = Env::new("rules");
    e.turn(41, "dm", &["/m/in/anna.ogg"]);
    e.send(41, "Now let me check this\n\nHo controllato e la fattura non è ancora partita per il cliente");
    let q = e.queue(41);
    assert_eq!(q, vec![("Ho controllato e la fattura non è ancora partita per il cliente".to_string(), None)], "senza l'apertura inglese, a testo");
    e.turn(42, "dm", &["/m/in/anna.ogg"]);
    e.send(42, "⚠️ The model failed: credit balance too low, please try again");
    let q = e.queue(42);
    assert!(q.len() == 1 && q[0].1.is_none() && q[0].0.contains("credito"), "{q:?}");
    e.turn(43, "dm", &["/m/in/anna.ogg"]);
    let long = "parola ".repeat(600);
    e.send(43, &long);
    let q = e.queue(43);
    assert!(!q.is_empty() && q.iter().all(|r| r.1.is_none()), "il testo lungo non diventa un vocale troncato");
    assert_eq!(q.iter().map(|r| r.0.replace(char::is_whitespace, "")).collect::<String>(), long.replace(char::is_whitespace, ""), "il testo arriva intero");
    assert!(e.tts_calls().is_empty());
}

/// Se la voce non riesce parte il testo, e il vocale del turno resta libero per un altro tentativo.
#[test]
fn send_falls_back_to_text_when_the_voice_fails() {
    let e = Env::new("fail");
    e.turn(51, "dm", &["/m/in/anna.ogg"]);
    let o = e.command(51, "Domani alle 9 va bene").env("FAKE_TTS_FAIL", "1").output().unwrap();
    assert!(o.status.success(), "{o:?}");
    assert_eq!(e.queue(51), vec![("Domani alle 9 va bene".to_string(), None)]);
    assert_eq!(e.voice_marks(51), 0);
}
