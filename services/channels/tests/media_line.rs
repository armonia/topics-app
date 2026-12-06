//! Il 17/11 (outbox 8422) un testo con la riga «MEDIA:/…/riepilogo.jpg» è arrivato al proprietario su WhatsApp come testo
//! grezzo, al posto dell'immagine: `send-to` e `s` non conoscevano la riga. Ora la riga è l'allegato; se il file non c'è
//! non parte niente.
use jarvis_channels::store::{self, Db};
use std::path::{Path, PathBuf};
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

struct Setup {
    home: PathBuf,
    db: Db,
}

fn setup(name: &str) -> Setup {
    let home = std::env::temp_dir().join(format!("channels-media-line-{name}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&home).unwrap();
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    Setup { home, db }
}

/// (exit code, stdout) di un comando del binario, senza un turno attorno.
fn jc(home: &Path, args: &[&str], env: &[(&str, &str)]) -> (i32, String) {
    let mut c = Command::new(BIN);
    c.env("JARVIS_CHANNELS_HOME", home).env_remove("JARVIS_TURN_ID").args(args);
    for (k, v) in env {
        c.env(k, v);
    }
    let out = c.output().unwrap();
    (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Le righe in coda: (testo, allegato).
fn queued(db: &Db) -> Vec<(String, Option<String>)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text, media FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
}

fn photo(s: &Setup) -> PathBuf {
    let f = s.home.join("riepilogo.jpg");
    std::fs::write(&f, b"\xff\xd8\xff\xe0jpeg finto").unwrap();
    std::fs::canonicalize(f).unwrap()
}

#[test]
fn a_media_line_in_send_to_becomes_the_attachment_and_leaves_the_text() {
    let s = setup("send-to");
    let f = photo(&s);
    let text = format!("Scarpe e pantaloni tra cui scegliere\nMEDIA:{}", f.display());
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", &text], &[]);
    assert_eq!(code, 0, "{out}");
    assert_eq!(queued(&s.db), [("Scarpe e pantaloni tra cui scegliere".to_string(), Some(f.display().to_string()))]);
}

#[test]
fn a_media_line_alone_sends_the_file_with_no_text_and_the_forms_around_it_are_read() {
    let s = setup("sola");
    let f = photo(&s);
    for line in [format!("MEDIA:{}", f.display()), format!("  MEDIA: {}  ", f.display()), format!("MEDIA:`{}`", f.display())] {
        let (code, out) = jc(&s.home, &["send-to", "discord", "1564", &line], &[]);
        assert_eq!(code, 0, "{line}: {out}");
    }
    let rows = queued(&s.db);
    assert_eq!(rows.len(), 3);
    assert!(rows.iter().all(|r| r.0.is_empty() && r.1.as_deref() == Some(f.to_str().unwrap())), "{rows:?}");
}

#[test]
fn a_media_line_with_a_missing_file_sends_nothing_and_exits_non_zero() {
    let s = setup("manca");
    let text = format!("Ecco\nMEDIA:{}/non-esiste.jpg", s.home.display());
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", &text], &[]);
    assert_ne!(code, 0, "{out}");
    assert!(out.contains("non mandato") && out.contains("non-esiste.jpg"), "{out}");
    assert!(queued(&s.db).is_empty(), "{:?}", queued(&s.db));
}

#[test]
fn what_is_not_one_local_file_is_refused_whole() {
    let s = setup("rifiuti");
    let f = photo(&s);
    let a = format!("MEDIA:{}\nMEDIA:{}", f.display(), f.display());
    let url = "MEDIA:https://esempio.test/x.jpg".to_string();
    let dir = format!("MEDIA:{}", s.home.display());
    for text in [a, url, dir] {
        let (code, out) = jc(&s.home, &["send-to", "discord", "1564", &text], &[]);
        assert_ne!(code, 0, "{text}: {out}");
    }
    // la riga e un --file insieme: due allegati
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", "--file", f.to_str().unwrap(), &format!("MEDIA:{}", f.display())], &[]);
    assert_ne!(code, 0, "{out}");
    assert!(queued(&s.db).is_empty(), "{:?}", queued(&s.db));
}

#[test]
fn a_text_without_a_media_line_goes_out_untouched_even_if_it_talks_about_media() {
    let s = setup("normale");
    let text = "ecco il MEDIA: di ieri\nseconda riga";
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", text], &[]);
    assert_eq!(code, 0, "{out}");
    assert_eq!(queued(&s.db), [(text.to_string(), None)]);
}

#[test]
fn the_send_command_of_a_turn_reads_the_media_line_too() {
    let s = setup("s");
    let f = photo(&s);
    let turn = [("JARVIS_TURN_CHANNEL", "discord"), ("JARVIS_TURN_CHAT", "1564"), ("JARVIS_TURN_THREAD", ""), ("JARVIS_TURN_ID", "7")];
    let (code, out) = jc(&s.home, &["s", &format!("MEDIA:{}/non-esiste.jpg", s.home.display())], &turn);
    assert_ne!(code, 0, "{out}");
    assert!(queued(&s.db).is_empty());
    let (code, out) = jc(&s.home, &["s", &format!("Il riepilogo\nMEDIA:{}", f.display())], &turn);
    assert_eq!(code, 0, "{out}");
    let rows = queued(&s.db);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].1.as_deref(), f.to_str());
    assert!(!rows[0].0.contains("MEDIA:"), "{rows:?}");
}

// ---------------------------------------------------------------------------------------------------------------------
// Lo stesso difetto nel testo finale di un turno (e in ogni altro testo che passa dalla coda): gli agenti scrivono ancora la
// riga `MEDIA:` di OpenClaw nella risposta, e partiva come parole col percorso del Mac.
use jarvis_channels::outbox::{Message, Outbox};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::sync::Arc;

/// Un turno del proprietario il cui motore stampa esattamente `reply`; torna le righe che il turno ha messo in coda.
async fn final_text_of_a_turn(name: &str, reply: &str) -> Vec<(String, Option<String>)> {
    let s = setup(name);
    let outbox = Arc::new(Outbox::writer(s.db.clone()));
    let printing = TurnConfig { cmd: vec!["sh".into(), "-c".into(), "cat >/dev/null; printf '%s\\n' \"$0\"".into(), reply.into()], max_seconds: 5 };
    let rules = jarvis_channels::rules::Rules { dm: std::collections::HashMap::from([("f".to_string(), vec!["1".to_string()])]), ..Default::default() };
    let t = TurnQueue::new(s.db.clone(), outbox, printing, rules);
    let inbound = jarvis_channels::channel::Inbound { channel: "f".into(), account: "default".into(), chat: "1".into(), user: "1".into(), chat_type: "dm", text: "mandami il riepilogo".into(), ..Default::default() };
    assert!(t.receive(&inbound));
    t.idle().await;
    queued(&s.db)
}

#[tokio::test]
async fn the_final_text_of_a_turn_with_a_media_line_goes_out_as_an_attachment() {
    let s = setup("finale-file");
    let f = photo(&s);
    let rows = final_text_of_a_turn("finale", &format!("Scarpe e pantaloni tra cui scegliere\nMEDIA:{}", f.display())).await;
    assert_eq!(rows, [("Scarpe e pantaloni tra cui scegliere".to_string(), Some(f.display().to_string()))]);
}

#[tokio::test]
async fn the_final_text_with_a_missing_file_goes_out_without_the_path_and_says_the_attachment_is_missing() {
    let dir = std::env::temp_dir().join("channels-media-line-assente");
    let reply = format!("Ecco il riepilogo\nMEDIA:{}/non-esiste.jpg", dir.display());
    let rows = final_text_of_a_turn("finale-manca", &reply).await;
    assert_eq!(rows, [("Ecco il riepilogo\n\n⚠️ allegato non trovato: non-esiste.jpg".to_string(), None)]);
    assert!(!rows[0].0.contains(dir.to_str().unwrap()), "il percorso del Mac non deve uscire: {rows:?}");
}

#[test]
fn the_queue_reads_media_lines_for_every_text_and_attaches_only_the_first_file() {
    let s = setup("coda");
    let f = photo(&s);
    let out = Outbox::writer(s.db.clone());
    let enqueue = |text: &str| out.enqueue(Message { channel: "discord", chat: "1564", thread: None, text, origin: "t", media: None }).unwrap();
    // due file: il primo è l'allegato, il secondo lo dice la riga di avviso; un indirizzo web non si allega
    enqueue(&format!("Due foto\nMEDIA:{}\nMEDIA:{}\nMEDIA:https://esempio.test/x.jpg", f.display(), f.display()));
    // un file e basta, senza testo: parte solo il file
    enqueue(&format!("MEDIA:{}", f.display()));
    // un allegato già dato non si cerca nel testo
    out.enqueue(Message { channel: "discord", chat: "1564", thread: None, text: "MEDIA:/tmp/altro.jpg", origin: "t", media: Some(f.to_str().unwrap()) }).unwrap();
    let rows = queued(&s.db);
    assert_eq!(rows[0].1.as_deref(), f.to_str());
    assert_eq!(rows[0].0, "Due foto\n\n⚠️ un solo allegato per messaggio, non allegato: riepilogo.jpg\n⚠️ allegato non trovato: x.jpg");
    assert_eq!(rows[1], (String::new(), Some(f.display().to_string())));
    assert_eq!(rows[2], ("MEDIA:/tmp/altro.jpg".to_string(), Some(f.display().to_string())));
}

#[test]
fn a_growing_streamed_message_hides_the_media_line_and_is_not_edited_into_the_final_text() {
    assert_eq!(jarvis_channels::turn::streamed_final_text("Ecco\nMEDIA:/x/y.jpg"), None, "il file non parte in un messaggio modificato");
    assert_eq!(jarvis_channels::turn::streamed_final_text("Ecco").as_deref(), Some("Ecco"));
    let shown = jarvis_channels::turn::stream_text("Ecco\nMEDIA:/Users/x/y.jpg\nfine", "discord:jarvis");
    assert!(!shown.contains("MEDIA:") && !shown.contains("/Users/") && shown.contains("Ecco") && shown.contains("fine"), "{shown}");
}

/// 22/11 (thread di Zeno): `jc s --file A --file B testo` mandava A e scriveva «--file B» nel testo. Due `--file` sono due
/// allegati: si rifiuta tutto, come la riga `MEDIA:` insieme a un `--file`, e non parte niente.
#[test]
fn two_file_flags_are_refused_whole_in_send_to_and_in_the_turn_send() {
    let s = setup("due-file");
    let f = photo(&s);
    let g = s.home.join("slide.pdf");
    std::fs::write(&g, b"%PDF finto").unwrap();
    let (f, g) = (f.to_str().unwrap().to_string(), g.to_str().unwrap().to_string());
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", "--file", &f, "--file", &g, "Offerta e slide"], &[]);
    assert_ne!(code, 0, "{out}");
    assert!(out.contains("non mandato") && out.contains("un allegato per messaggio"), "{out}");
    let turn = [("JARVIS_TURN_CHANNEL", "discord"), ("JARVIS_TURN_CHAT", "1564"), ("JARVIS_TURN_THREAD", ""), ("JARVIS_TURN_ID", "7")];
    let (code, out) = jc(&s.home, &["s", "--file", &f, "Offerta", "--file", &g], &turn);
    assert_ne!(code, 0, "{out}");
    assert!(out.contains("un allegato per messaggio"), "{out}");
    assert!(queued(&s.db).is_empty(), "{:?}", queued(&s.db));
    // uno solo passa
    let (code, out) = jc(&s.home, &["send-to", "discord", "1564", "--file", &f, "Offerta"], &[]);
    assert_eq!(code, 0, "{out}");
    assert_eq!(queued(&s.db), [("Offerta".to_string(), Some(f))]);
}
