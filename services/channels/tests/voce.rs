//! Una telefonata finta contro il Gemini Live vero, senza WhatsApp: «il proprietario» è la voce italiana di macOS mandata a
//! tempo reale come farebbe il telefono, Jarvis risponde dal ponte (`voice::call::run`). Si prova tutto ciò che conta
//! in una chiamata: saluto, domanda, compito affidato con il risultato riferito, interruzione, saluto finale.
//! Costa qualche centesimo e vuole la rete, quindi non parte da sola:
//!   cargo test --release --test voce -- --ignored --nocapture
//! Lascia la registrazione (sinistra chi chiama, destra Jarvis) e il registro in `target/voce-prova/<prova>/`.
//! Due prove: il proprietario che parla con Jarvis, e Jarvis che chiama sua madre per conto suo.
#![cfg(feature = "voce")]

use jarvis_channels::voice::call::{self, Control, Direction, Io};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use whatsapp_rust::async_channel;

const FRAME: usize = 960;

fn key() -> String {
    if let Ok(k) = std::env::var("GEMINI_API_KEY") {
        return k;
    }
    let o = std::process::Command::new("/usr/bin/security").args(["find-generic-password", "-s", "gemini", "-a", "api-key", "-w"]).output().expect("security");
    String::from_utf8(o.stdout).unwrap().trim().to_string()
}

/// La frase detta dalla voce italiana di macOS, a 16 kHz mono.
fn speech(dir: &Path, name: &str, text: &str) -> Vec<i16> {
    let (aiff, wav) = (dir.join(format!("{name}.aiff")), dir.join(format!("{name}.wav")));
    assert!(std::process::Command::new("say").args(["-v", "Alice", "-o"]).arg(&aiff).arg(text).status().unwrap().success());
    assert!(std::process::Command::new("afconvert").args(["-f", "WAVE", "-d", "LEI16@16000", "-c", "1"]).arg(&aiff).arg(&wav).status().unwrap().success());
    pcm_of_wav(&std::fs::read(&wav).unwrap())
}

fn pcm_of_wav(b: &[u8]) -> Vec<i16> {
    // si cerca il blocco «data»: afconvert ne mette altri prima (FLLR)
    let mut i = 12;
    while i + 8 <= b.len() {
        let len = u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]) as usize;
        if &b[i..i + 4] == b"data" {
            return b[i + 8..(i + 8 + len).min(b.len())].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect();
        }
        i += 8 + len + (len & 1);
    }
    panic!("wav senza dati")
}

fn write_stereo_wav(path: &Path, left: &[i16], right: &[i16]) {
    let n = left.len().max(right.len());
    let mut data = Vec::with_capacity(n * 4);
    for k in 0..n {
        data.extend(left.get(k).copied().unwrap_or(0).to_le_bytes());
        data.extend(right.get(k).copied().unwrap_or(0).to_le_bytes());
    }
    let mut h = Vec::new();
    h.extend(b"RIFF");
    h.extend((36 + data.len() as u32).to_le_bytes());
    h.extend(b"WAVEfmt ");
    h.extend(16u32.to_le_bytes());
    h.extend(1u16.to_le_bytes());
    h.extend(2u16.to_le_bytes());
    h.extend(16000u32.to_le_bytes());
    h.extend((16000u32 * 4).to_le_bytes());
    h.extend(4u16.to_le_bytes());
    h.extend(16u16.to_le_bytes());
    h.extend(b"data");
    h.extend((data.len() as u32).to_le_bytes());
    h.extend(data);
    std::fs::write(path, h).unwrap();
}

/// Lo stato visto dal «telefono»: quando Jarvis ha parlato l'ultima volta e da quando parla.
#[derive(Default)]
struct Ear {
    last_voice: Option<Instant>,
    speaking_since: Option<Instant>,
    jarvis: Vec<i16>,
    owner: Vec<i16>,
}

/// La chiave di whisper, se c'è: la prova passa anche dalla seconda opinione sulle frasi capite male.
fn groq() -> Option<String> {
    let o = std::process::Command::new("/usr/bin/security").args(["find-generic-password", "-s", "groq", "-a", "api-key", "-w"]).output().ok()?;
    Some(String::from_utf8(o.stdout).ok()?.trim().to_string()).filter(|k| !k.is_empty())
}

/// Gli intercalari della cartella del servizio (JARVIS_CHANNELS_HOME), come in una chiamata vera; senza, nessuno.
/// Quelli che mancano li genera in sottofondo per il giro dopo
fn fillers() -> Vec<Vec<i16>> {
    let Ok(home) = std::env::var("JARVIS_CHANNELS_HOME") else { return vec![] };
    let model = std::env::var("VOCE_MODELLO").unwrap_or_else(|_| jarvis_channels::voice::gemini::DEFAULT_MODEL.into());
    jarvis_channels::voice::load_fillers(&std::path::Path::new(&home).join("voce"), &key(), &model)
}

/// Voce di Jarvis, non il fondo che riempie i silenzi (stanza a -58 dBFS, tasti sotto -40): si guarda il livello.
fn voiced(f: &[i16]) -> bool {
    jarvis_channels::voice::pcm::level_db(f) > -40.0
}

/// Il telefono finto con Jarvis dall'altra parte: ogni 60 ms prende un fotogramma di Jarvis e manda uno di chi chiama
/// (silenzio, o la frase in corso). Tiene il registro della chiamata e i compiti affidati.
struct Rig {
    ear: Arc<Mutex<Ear>>,
    to_say: Arc<Mutex<std::collections::VecDeque<i16>>>,
    events: Arc<Mutex<Vec<(Instant, String, Value)>>>,
    handed: Arc<Mutex<Vec<String>>>,
    ctl: tokio::sync::mpsc::UnboundedSender<Control>,
    bridge: tokio::task::JoinHandle<call::Outcome>,
    phone: tokio::task::JoinHandle<()>,
    t0: Instant,
}

fn rig(direction: Direction, record: Option<PathBuf>) -> Rig {
    let (peer_tx, peer_rx) = async_channel::bounded::<Vec<i16>>(32);
    let (mic_tx, mic_rx) = async_channel::bounded::<Vec<i16>>(3);
    let (ctl, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
    let events: Arc<Mutex<Vec<(Instant, String, Value)>>> = Default::default();
    let handed: Arc<Mutex<Vec<String>>> = Default::default();
    let ear: Arc<Mutex<Ear>> = Default::default();
    let to_say: Arc<Mutex<std::collections::VecDeque<i16>>> = Default::default();
    let t0 = Instant::now();
    let phone = {
        let (ear, to_say) = (Arc::clone(&ear), Arc::clone(&to_say));
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(60));
            loop {
                tick.tick().await;
                let jf = mic_rx.try_recv().unwrap_or_else(|_| vec![0; FRAME]);
                let af: Vec<i16> = {
                    let mut q = to_say.lock().unwrap();
                    let n = q.len().min(FRAME);
                    let mut f: Vec<i16> = q.drain(..n).collect();
                    f.resize(FRAME, 0);
                    f
                };
                {
                    let mut e = ear.lock().unwrap();
                    let now = Instant::now();
                    if voiced(&jf) {
                        e.last_voice = Some(now);
                        e.speaking_since.get_or_insert(now);
                    } else if e.last_voice.is_none_or(|t| now - t > Duration::from_millis(300)) {
                        e.speaking_since = None;
                    }
                    e.jarvis.extend(&jf);
                    e.owner.extend(&af);
                }
                if peer_tx.send(af).await.is_err() {
                    break;
                }
            }
        })
    };
    let log: call::Log = {
        let events = Arc::clone(&events);
        Box::new(move |k: &str, v: Value| {
            println!("{:>6.1}s {k} {v}", t0.elapsed().as_secs_f32());
            events.lock().unwrap().push((Instant::now(), k.to_string(), v));
        })
    };
    let handoff: call::Handoff = {
        let handed = Arc::clone(&handed);
        Box::new(move |c: &str| {
            handed.lock().unwrap().push(c.to_string());
            Ok(())
        })
    };
    let c = call::Call { id: "prova".into(), name: "Owner".into(), direction, key: key(), model: std::env::var("VOCE_MODELLO").unwrap_or_else(|_| jarvis_channels::voice::gemini::DEFAULT_MODEL.into()), record, group: false, speed: jarvis_channels::voice::natural::DEFAULT_SPEED, fillers: fillers(), stt_key: groq() };
    let bridge = tokio::spawn(call::run(c, Io { from_peer: peer_rx, to_peer: mic_tx }, ctl_rx, handoff, log));
    Rig { ear, to_say, events, handed, ctl, bridge, phone, t0 }
}

impl Rig {
    /// Mette in bocca la frase; torna quanto dura.
    fn say(&self, audio: &[i16]) -> Duration {
        self.to_say.lock().unwrap().extend(audio);
        Duration::from_millis(audio.len() as u64 / 16)
    }

    /// Aspetta che Jarvis abbia parlato dopo `since` e poi taccia da `quiet`.
    async fn wait_answer(&self, since: Instant, quiet: Duration, max: Duration) -> bool {
        let end = Instant::now() + max;
        while Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if self.thinking_since(since) {
                continue;
            }
            // la risposta si legge dal turno, che Gemini chiude solo quando secondo lui l'audio è finito di suonare: su un
            // risultato da 20 s arriva dopo il silenzio, e il banco la contava come non data (13/11)
            let turned = self.turns_since(since).iter().any(|t| !t.trim().is_empty());
            let e = self.ear.lock().unwrap();
            if e.last_voice.is_some_and(|t| t > since && t.elapsed() > quiet && (turned || t.elapsed() > quiet + Duration::from_secs(10))) {
                return true;
            }
        }
        false
    }

    /// Il cervello ha una domanda aperta, o ha risposto e Gemini non l'ha ancora detta: l'«Ok, dammi un attimo» non è la
    /// risposta, e chi è al telefono aspetta. Senza, il banco passava alla frase dopo sopra la risposta (13/11)
    fn thinking_since(&self, since: Instant) -> bool {
        let ev = self.events.lock().unwrap();
        let after: Vec<&(Instant, String, Value)> = ev.iter().filter(|(t, _, _)| *t > since).collect();
        let Some(last_ask) = after.iter().rposition(|(_, k, _)| k == "chiesto" || k == "richiesto") else { return false };
        let rest = &after[last_ask..];
        let Some(answered) = rest.iter().position(|(_, k, _)| k.starts_with("pensat") || k.starts_with("pensiero_")) else { return true };
        rest[answered].1 == "pensato" && !rest[answered..].iter().any(|(_, k, v)| k == "turno" && !v["detto"].as_str().unwrap_or("").trim().is_empty())
    }

    fn turns_since(&self, since: Instant) -> Vec<String> {
        self.events.lock().unwrap().iter().filter(|(t, k, _)| *t > since && k == "turno").map(|(_, _, v)| v["detto"].as_str().unwrap_or("").to_string()).collect()
    }

    /// Registrazione e registro in `dir`; le latenze misurate.
    fn save(&self, dir: &Path, name: &str) -> Vec<u64> {
        let e = self.ear.lock().unwrap();
        write_stereo_wav(&dir.join(format!("{name}.wav")), &e.owner, &e.jarvis);
        let ev = self.events.lock().unwrap();
        std::fs::write(dir.join(format!("{name}-eventi.json")), serde_json::to_string_pretty(&ev.iter().map(|(t, k, v)| serde_json::json!({ "s": (*t - self.t0).as_secs_f32(), "evento": k, "dati": v })).collect::<Vec<_>>()).unwrap()).unwrap();
        ev.iter().filter(|(_, k, _)| k == "latenza").filter_map(|(_, _, v)| v["ms"].as_u64()).collect()
    }
}

fn test_dir(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/voce-prova").join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "chiama il Gemini Live vero: cargo test --release --test voce -- --ignored --nocapture"]
async fn a_phone_call_with_jarvis() {
    let dir = test_dir("owner");
    let lines = [
        ("domanda", "Quanto fa diciassette per ventitré?"),
        ("affido", "Mandami per mail il riepilogo della giornata di oggi."),
        ("lunga", "Raccontami tu adesso, a voce, la storia dell'Impero Romano, dall'inizio e con calma."),
        ("sopra", "Basta così, grazie."),
        ("saluto", "Perfetto, ciao Jarvis, a dopo."),
        ("ultima", "Aspetta, un'ultima cosa: quanto fa due più due?"),
        ("fine", "Ok, grazie, ciao."),
    ];
    let audio: std::collections::HashMap<&str, Vec<i16>> = lines.iter().map(|(n, t)| (*n, speech(&dir, n, t))).collect();
    let r = rig(Direction::Incoming, None);

    // 1. risponde e saluta da solo
    let s = Instant::now();
    assert!(r.wait_answer(s, Duration::from_millis(800), Duration::from_secs(15)).await, "Jarvis non saluta");
    println!("saluto: {}", r.turns_since(s).join(" "));

    // 2. una domanda a cui sa rispondere: 17 × 23 = 391, in fretta
    let s = Instant::now();
    tokio::time::sleep(r.say(&audio["domanda"])).await;
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "nessuna risposta alla domanda");
    let ans = r.turns_since(s).join(" ");
    println!("risposta: {ans}");
    assert!(ans.contains("391") || ans.to_lowercase().contains("trecentonovantuno"), "risposta sbagliata: {ans}");

    // 3. un lavoro che non sa fare: lo affida, dice che ci lavora, e quando arriva il risultato lo riferisce
    let s = Instant::now();
    tokio::time::sleep(r.say(&audio["affido"])).await;
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "nessun «ci lavoro»");
    let compiti = r.handed.lock().unwrap().clone();
    println!("affidato: {compiti:?}");
    assert_eq!(compiti.len(), 1, "il compito non è passato a Jarvis");
    let s = Instant::now();
    r.ctl.send(Control::Reply("Fatto: ho mandato al proprietario la mail col riepilogo di oggi, quattro riunioni e due scadenze.".into())).unwrap();
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "il risultato non è stato riferito");
    let told = r.turns_since(s).join(" ");
    println!("riferito: {told}");
    assert!(told.to_lowercase().contains("quattro") || told.contains('4'), "il risultato non è quello: {told}");

    // 4. interruzione: a metà di una risposta lunga gli si parla sopra, e deve tacere subito
    let s = Instant::now();
    tokio::time::sleep(r.say(&audio["lunga"])).await;
    let started = loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if let Some(t) = r.ear.lock().unwrap().speaking_since.filter(|t| *t > s) {
            break t;
        }
        assert!(s.elapsed() < Duration::from_secs(15), "la risposta lunga non parte");
    };
    while started.elapsed() < Duration::from_secs(3) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // se Jarvis ha già finito (o ha affidato la storia invece di raccontarla) l'interruzione non si prova: meglio dirlo
    assert!(r.ear.lock().unwrap().last_voice.is_some_and(|t| t.elapsed() < Duration::from_millis(150)), "Jarvis non parla più dopo 3 s: interruzione non provata");
    let over = Instant::now();
    r.say(&audio["sopra"]);
    let mut silenced = None;
    while over.elapsed() < Duration::from_secs(3) {
        tokio::time::sleep(Duration::from_millis(20)).await;
        if r.ear.lock().unwrap().last_voice.is_some_and(|t| t.elapsed() > Duration::from_millis(200)) {
            silenced = r.ear.lock().unwrap().last_voice.map(|t| t - over);
            break;
        }
    }
    let silenced = silenced.expect("Jarvis non tace quando gli si parla sopra");
    println!("zittito dopo {} ms", silenced.as_millis());
    assert!(silenced < Duration::from_millis(800), "ci mette troppo a tacere: {silenced:?}");
    // lascia che risponda all'interruzione, se vuole
    r.wait_answer(over, Duration::from_millis(1200), Duration::from_secs(8)).await;

    // 5. lo si saluta, ma mentre ricambia gli si parla sopra: non deve chiudere in faccia, e risponde
    let s = Instant::now();
    tokio::time::sleep(r.say(&audio["saluto"])).await;
    let bye = loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if let Some(t) = r.ear.lock().unwrap().speaking_since.filter(|t| *t > s) {
            break t;
        }
        assert!(s.elapsed() < Duration::from_secs(15), "Jarvis non ricambia il saluto");
    };
    while bye.elapsed() < Duration::from_millis(300) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // la risposta si aspetta da quando ha finito la domanda: prima c'è ancora la coda del saluto
    tokio::time::sleep(r.say(&audio["ultima"])).await;
    let s = Instant::now();
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "dopo il saluto interrotto non risponde (chiamata chiusa?)");
    assert!(!r.bridge.is_finished(), "ha chiuso mentre gli si parlava sopra");
    let ans = r.turns_since(s).join(" ");
    println!("ultima cosa: {ans}");
    assert!(ans.to_lowercase().contains("quattro") || ans.contains('4'), "non ha risposto all'ultima domanda: {ans}");

    // 6. ci si saluta davvero: è Jarvis a chiudere
    tokio::time::sleep(r.say(&audio["fine"])).await;
    let out = finish(r, &dir, "chiamata").await;
    assert_eq!(out.reason, "chiusa da Jarvis");
    assert!(out.ours);
}

/// Aspetta che la chiamata si chiuda (al più 20 s), salva registrazione e registro, controlla le latenze.
async fn finish(mut r: Rig, dir: &Path, name: &str) -> call::Outcome {
    let out = tokio::time::timeout(Duration::from_secs(20), &mut r.bridge).await.expect("la chiamata non si chiude dopo il saluto").unwrap();
    r.phone.abort();
    println!("fine: {out:?}");
    let lat = r.save(dir, name);
    println!("latenze ms: {lat:?} · costo col piano a pagamento: {:.4} $", out.usage.usd());
    assert!(!lat.is_empty() && lat.iter().all(|&ms| ms < 3000), "latenze: {lat:?}");
    out
}

// Jarvis chiama la madre del proprietario per conto suo: si presenta come assistente (non come il proprietario), porta il messaggio,
// ascolta, saluta, chiude e lascia al proprietario l'esito con ciò che lei ha detto
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "chiama il Gemini Live vero: cargo test --release --test voce -- --ignored --nocapture"]
async fn a_call_on_behalf_of_owner() {
    let dir = test_dir("per-conto");
    let pronto = speech(&dir, "pronto", "Pronto?");
    let risposta = speech(&dir, "risposta", "Ah, che bello! Sto bene, grazie. Digli che lo aspetto a pranzo e che porti il pane.");
    let ciao = speech(&dir, "ciao", "Va bene, grazie, ciao ciao.");
    let message = "chiedile come sta, dille che le vuole bene e che si vedono a pranzo; se ha un messaggio per lui, prendilo".to_string();
    let r = rig(Direction::OnBehalf { callee: "mamma".into(), message, callback: false }, Some(dir.join("registrazione.wav")));

    // la chiamata è in uscita: squilla qualche secondo (intanto Gemini prepara il saluto), poi risponde lei (in WhatsApp
    // è l'`Accept` del suo telefono)
    let ring = Instant::now();
    while !r.events.lock().unwrap().iter().any(|(_, k, _)| k == "gemini_pronto") {
        assert!(ring.elapsed() < Duration::from_secs(15), "Gemini non si collega");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    r.ctl.send(Control::Answered).unwrap();
    let s = Instant::now();
    let said = r.say(&pronto);
    tokio::time::sleep(said).await;
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "Jarvis non parla quando lei risponde");
    {
        // chi chiama aspetta il «Pronto?» e parla dopo: salutare sopra di lei la faceva interrompere (10/11)
        let ev = r.events.lock().unwrap();
        let (at, _, v) = ev.iter().find(|(_, k, _)| k == "saluto").expect("nessun saluto");
        assert!(v["ha_detto_pronto"] == true, "il saluto non ha aspettato il suo «Pronto?»: {v}");
        assert!(*at >= s + said, "saluto partito {} ms prima che lei finisse il «Pronto?»", (s + said - *at).as_millis());
        // il saluto era già pronto mentre squillava: parte subito dopo il «Pronto?», senza il secondo di Gemini
        assert!(v["pronto_ms"].as_u64().unwrap_or(0) > 500, "il saluto non era pronto: {v}");
        assert!(!ev.iter().any(|(_, k, _)| k == "interrotto"), "il saluto è stato interrotto");
    }
    let intro = r.turns_since(s).join(" ");
    println!("presentazione: {intro}");
    let low = intro.to_lowercase();
    assert!(low.contains("assistente") && low.contains("owner"), "non dice chi è: {intro}");
    assert!(low.contains("registrat"), "non dice che la chiamata è registrata: {intro}");
    // il messaggio sta nella prima battuta, non dopo la prima risposta di lei (12/11, con Mario arrivava dopo)
    assert!(low.contains("pranzo") || low.contains("bene") || low.contains("come sta"), "il messaggio non è nel saluto: {intro}");

    let s = Instant::now();
    tokio::time::sleep(r.say(&risposta)).await;
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "Jarvis non risponde al messaggio di lei");
    println!("conferma: {}", r.turns_since(s).join(" "));

    tokio::time::sleep(r.say(&ciao)).await;
    let out = finish(r, &dir, "per-conto").await;
    let report = out.report.clone().unwrap_or_default();
    println!("esito per Owner: {report}");
    assert_eq!(out.reason, "chiusa da Jarvis");
    assert!(report.to_lowercase().contains("pane"), "l'esito perde il messaggio per Owner: {report}");
    assert_eq!(out.handoffs, 0);
    // la registrazione c'è e dura quanto la chiamata (32 KB al secondo, almeno metà del tempo parlato)
    let rec = out.recording.expect("niente registrazione");
    let bytes = std::fs::metadata(&rec).unwrap().len();
    println!("registrazione: {} ({} KB)", rec.display(), bytes / 1024);
    assert!(bytes > out.talk_s * 16_000, "registrazione troppo corta: {bytes} byte per {} s", out.talk_s);
}

// Una frase presa da una chiamata vera (`VOCE_FRASE=<wav 16 kHz mono>`), rimandata a Gemini dopo il saluto: dice se
// un fraintendimento viene dall'audio del telefono (Gemini sbaglia anche qui) o dal ponte (qui capisce)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "chiama il Gemini Live vero: VOCE_FRASE=<wav> cargo test --release --test voce a_phrase -- --ignored --nocapture"]
async fn a_phrase_from_a_real_call() {
    let Ok(path) = std::env::var("VOCE_FRASE") else { return };
    let dir = test_dir("frase");
    let phrase = pcm_of_wav(&std::fs::read(&path).unwrap());
    // VOCE_MESSAGGIO: la frase arriva in una chiamata per conto (a «VOCE_CHI», default Mario), dopo il saluto col messaggio
    let direction = match std::env::var("VOCE_MESSAGGIO") {
        Ok(message) => Direction::OnBehalf { callee: std::env::var("VOCE_CHI").unwrap_or_else(|_| "Mario".into()), message, callback: true },
        Err(_) => Direction::Incoming,
    };
    let r = rig(direction, None);
    let s = Instant::now();
    assert!(r.wait_answer(s, Duration::from_millis(800), Duration::from_secs(15)).await, "Jarvis non saluta");
    let s = Instant::now();
    tokio::time::sleep(r.say(&phrase)).await;
    assert!(r.wait_answer(s, Duration::from_millis(1200), Duration::from_secs(15)).await, "nessuna risposta");
    // se l'ha capita male e whisper l'ha corretto, la risposta giusta arriva dopo: si aspetta anche quella
    if r.events.lock().unwrap().iter().any(|(t, k, _)| *t > s && k == "capito_male") {
        let c = Instant::now();
        r.wait_answer(c, Duration::from_millis(1200), Duration::from_secs(10)).await;
    }
    // una risposta lunga (il messaggio per conto) ha pause interne: si aspetta che il turno sia chiuso
    let c = Instant::now();
    while c.elapsed() < Duration::from_secs(8) && !r.events.lock().unwrap().iter().any(|(t, k, _)| *t > s && k == "turno") {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let ev = r.events.lock().unwrap().clone();
    for (_, k, v) in ev.iter().filter(|(t, k, _)| *t > s && ["turno", "chiude_jarvis", "capito_male"].contains(&k.as_str())) {
        println!("{k}: {v}");
    }
    r.bridge.abort();
    r.phone.abort();
    let _ = dir;
}

/// Musica a volume di voce sopra Jarvis che racconta: si ferma un istante e riprende, non si zittisce (12/11, il proprietario
/// ha acceso la musica e Jarvis si interrompeva). Accordi che cambiano ogni 400 ms: abbastanza forti da passare la
/// soglia dell'interruzione, senza parole.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "chiama il Gemini Live vero: cargo test --release --test voce music -- --ignored --nocapture"]
async fn music_over_jarvis_does_not_silence_him() {
    let dir = test_dir("musica");
    let lunga = speech(&dir, "lunga", "Raccontami tu adesso, a voce, la storia dell'Impero Romano, dall'inizio e con calma.");
    let notes = [[220.0f32, 277.2, 329.6], [196.0, 246.9, 293.7], [174.6, 220.0, 261.6], [196.0, 246.9, 311.1]];
    let music: Vec<i16> = (0..16000 * 4)
        .map(|i| {
            let chord = notes[(i / 6400) % notes.len()];
            let t = i as f32 / 16000.0;
            (chord.iter().map(|f| (t * f * std::f32::consts::TAU).sin()).sum::<f32>() * 2600.0) as i16
        })
        .collect();
    let r = rig(Direction::Incoming, None);
    let s = Instant::now();
    assert!(r.wait_answer(s, Duration::from_millis(800), Duration::from_secs(15)).await, "Jarvis non saluta");
    let s = Instant::now();
    tokio::time::sleep(r.say(&lunga)).await;
    let started = loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if let Some(t) = r.ear.lock().unwrap().speaking_since.filter(|t| *t > s) {
            break t;
        }
        assert!(s.elapsed() < Duration::from_secs(15), "la risposta lunga non parte");
    };
    while started.elapsed() < Duration::from_secs(2) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(r.say(&music)).await;
    // finita la musica deve parlare ancora: la storia continua
    tokio::time::sleep(Duration::from_millis(600)).await;
    let still = r.ear.lock().unwrap().last_voice.is_some_and(|t| t.elapsed() < Duration::from_millis(300));
    let ev: Vec<String> = r.events.lock().unwrap().iter().map(|(_, k, v)| format!("{k} {v}")).collect();
    println!("eventi: {}", ev.iter().filter(|e| ["forse_", "non_era", "voce_conf", "interrotto", "ripreso"].iter().any(|k| e.starts_with(k))).cloned().collect::<Vec<_>>().join(" · "));
    assert!(!ev.iter().any(|e| e.starts_with("interrotto ")), "la musica lo ha zittito");
    let last = r.ear.lock().unwrap().last_voice.map(|t| t.elapsed());
    let turns = r.turns_since(started).join(" | ");
    assert!(still, "dopo la musica Jarvis non parla più (ultima voce {last:?} fa): {turns}");
    r.bridge.abort();
    r.phone.abort();
}

/// Scenari presi dalle chiamate vere (`VOCE_SCENARI=<json>`, frasi wav accanto al file): ogni scenario è una telefonata
/// con più passi (una frase del proprietario, o un risultato di Jarvis che arriva), giocata `VOCE_GIRI` volte (3) contro il
/// Gemini vero, tre telefonate alla volta. Ogni passo ha controlli che non dipendono dal giudizio: ha affidato o no, ha
/// chiuso o no, ha riferito il risultato, ha rilanciato lavori che nessuno ha chiesto. Il resto (risposta sensata,
/// parere inventato) lo giudica chi legge `target/voce-prova/scenari/risultati.json`.
/// Le frasi vere e gli esiti dei giri stanno in `~/.claude/jarvis/research/voce-scenari/` (fuori dal repo pubblico,
/// la copia cifrata la fa private/sync.sh; scritte in private/ direttamente il sync notturno le cancella, 13/11)
/// (VOCE_SCENARI=~/.claude/jarvis/research/voce-scenari/scenari.json). VOCE_MODELLO cambia il modello Live.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "chiama il Gemini Live vero: VOCE_SCENARI=<json> cargo test --release --test voce scenari -- --ignored --nocapture"]
async fn scenari_dalle_chiamate_vere() {
    let Ok(path) = std::env::var("VOCE_SCENARI") else { return };
    let path = PathBuf::from(path);
    let base = path.parent().unwrap().to_path_buf();
    let spec: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let only = std::env::var("VOCE_SOLO").ok();
    let giri: usize = std::env::var("VOCE_GIRI").ok().and_then(|g| g.parse().ok()).unwrap_or(3);
    let dir = test_dir("scenari");
    let sem = Arc::new(tokio::sync::Semaphore::new(std::env::var("VOCE_INSIEME").ok().and_then(|g| g.parse().ok()).unwrap_or(3)));
    let mut set = tokio::task::JoinSet::new();
    for sc in spec["scenari"].as_array().unwrap().iter().filter(|s| only.as_deref().is_none_or(|o| s["id"].as_str().unwrap().contains(o))) {
        for giro in 0..giri {
            let (sc, base, sem) = (sc.clone(), base.clone(), Arc::clone(&sem));
            set.spawn(async move {
                let _p = sem.acquire_owned().await.unwrap();
                play_scenario(&sc, &base, giro).await
            });
        }
    }
    let mut all = vec![];
    while let Some(r) = set.join_next().await {
        all.push(r.unwrap());
    }
    all.sort_by_key(|r| (r["id"].as_str().unwrap().to_string(), r["giro"].as_u64()));
    std::fs::write(dir.join("risultati.json"), serde_json::to_string_pretty(&all).unwrap()).unwrap();
    println!("\n===== esito per scenario (passi falliti / giri)");
    let mut failed = 0;
    for r in &all {
        let bad: Vec<String> = r["passi"].as_array().unwrap().iter().flat_map(|p| p["falliti"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect::<Vec<_>>()).collect();
        failed += bad.len();
        println!("{} #{}: {}", r["id"].as_str().unwrap(), r["giro"], if bad.is_empty() { "ok".to_string() } else { bad.join(" · ") });
    }
    println!("controlli falliti: {failed} · dettagli in {}", dir.join("risultati.json").display());
}

async fn play_scenario(sc: &Value, base: &Path, giro: usize) -> Value {
    let r = rig(Direction::Incoming, None);
    let id = sc["id"].as_str().unwrap().to_string();
    let mut passi = vec![];
    let s = Instant::now();
    if !r.wait_answer(s, Duration::from_millis(800), Duration::from_secs(20)).await {
        r.bridge.abort();
        r.phone.abort();
        return serde_json::json!({ "id": id, "giro": giro, "passi": [{ "falliti": ["non saluta"] }] });
    }
    let mut closed = false;
    for p in sc["passi"].as_array().unwrap() {
        if closed {
            passi.push(serde_json::json!({ "passo": p, "falliti": ["chiamata già chiusa"] }));
            continue;
        }
        let handed_before = r.handed.lock().unwrap().len();
        let s = Instant::now();
        if let Some(t) = p["risultato"].as_str() {
            // la chiamata chiusa da sola prima del risultato è un fallimento da vedere, non un panico del banco
            if r.ctl.send(Control::Reply(t.into())).is_err() || r.bridge.is_finished() {
                let why = r.events.lock().unwrap().iter().rev().find(|(_, k, _)| k == "fine").map(|(_, _, v)| v["motivo"].to_string()).unwrap_or_default();
                passi.push(serde_json::json!({ "passo": p, "falliti": [format!("chiamata chiusa prima del risultato: {why}")] }));
                closed = true;
                continue;
            }
            r.wait_answer(s, Duration::from_millis(1500), Duration::from_secs(40)).await;
        } else if let Some(steps) = p["lavora"].as_array() {
            // Jarvis lavora: i passi arrivano come dal giro del motore (ogni 3 s, la lista cresce)
            let steps: Vec<String> = steps.iter().filter_map(|v| v.as_str().map(String::from)).collect();
            // la lista del motore cresce soltanto dentro un turno: «da» = da quanti passi riparte (dopo una correzione il
            // turno vecchio continua)
            let from = p["da"].as_u64().unwrap_or(1) as usize;
            for i in from..=steps.len() {
                let _ = r.ctl.send(Control::Progress(steps[..i].to_vec()));
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            tokio::time::sleep(Duration::from_secs(4)).await;
        } else {
            let pcm = pcm_of_wav(&std::fs::read(base.join(p["di"].as_str().unwrap())).unwrap());
            let d = r.say(&pcm);
            // i passi del lavoro arrivano mentre lui parla (13/11 sera: la frase sui passi di posta pronta mentre diceva
            // «non è nella posta», e detta appena partito il lavoro nuovo)
            if let Some(steps) = p["passi_durante"].as_array() {
                let steps: Vec<String> = steps.iter().filter_map(|v| v.as_str().map(String::from)).collect();
                // a due terzi: la clip D1 ha 1,8 s di silenzio in testa, a un terzo i passi arrivavano prima che parlasse
                tokio::time::sleep(d * 2 / 3).await;
                let _ = r.ctl.send(Control::Progress(steps));
                tokio::time::sleep(d - d * 2 / 3).await;
            } else if let Some(t) = p["risultato_durante"].as_str() {
                tokio::time::sleep(d / 3).await;
                let _ = r.ctl.send(Control::Reply(t.into()));
                tokio::time::sleep(d - d / 3).await;
            } else {
                tokio::time::sleep(d).await;
            }
            r.wait_answer(s, Duration::from_millis(1500), Duration::from_secs(30)).await;
            // corretta da whisper, o un risultato in coda: la risposta vera arriva dopo
            if r.events.lock().unwrap().iter().any(|(t, k, _)| *t > s && (k == "capito_male" || k == "azione_fermata" || k == "risultato_a_gemini")) {
                let c = Instant::now();
                r.wait_answer(c, Duration::from_millis(1500), Duration::from_secs(15)).await;
            }
        }
        // il turno si chiude un attimo dopo l'ultimo audio
        tokio::time::sleep(Duration::from_millis(700)).await;
        let ev: Vec<(f32, String, Value)> = r.events.lock().unwrap().iter().filter(|(t, _, _)| *t > s).map(|(t, k, v)| ((*t - s).as_secs_f32(), k.clone(), v.clone())).collect();
        let handed: Vec<String> = r.handed.lock().unwrap()[handed_before..].to_vec();
        let said: String = ev.iter().filter(|(_, k, _)| k == "turno").map(|(_, _, v)| v["detto"].as_str().unwrap_or("")).collect::<Vec<_>>().join(" ");
        let heard: String = ev.iter().filter(|(_, k, _)| k == "turno").map(|(_, _, v)| v["sentito"].as_str().unwrap_or("")).collect::<Vec<_>>().join(" ");
        let whisper: Vec<String> = ev.iter().filter(|(_, k, _)| k == "whisper").map(|(_, _, v)| v["testo"].as_str().unwrap_or("").to_string()).collect();
        let closes = ev.iter().any(|(_, k, _)| k == "chiude_jarvis" || k == "esce_su_richiesta");
        let mut falliti = vec![];
        if p["affida"].as_bool() == Some(true) && handed.is_empty() { falliti.push("non ha affidato".to_string()) }
        if p["affida"].as_bool() == Some(false) && !handed.is_empty() { falliti.push(format!("ha affidato senza motivo: {}", handed.join(" | "))) }
        if p["racconta"].as_bool() == Some(true) && !ev.iter().any(|(_, k, _)| k == "passo_detto") { falliti.push("non ha detto a che punto è".to_string()) }
        let steps_said: Vec<String> = ev.iter().filter(|(_, k, _)| k == "passo_detto").map(|(_, _, v)| v["frase"].as_str().unwrap_or("").to_lowercase()).collect();
        for w in p["passi_non_dicono"].as_array().into_iter().flatten().filter_map(|w| w.as_str()) {
            if let Some(s) = steps_said.iter().find(|s| s.contains(w)) { falliti.push(format!("passo vecchio detto: {s}")) }
        }
        if p["non_ripete"].as_bool() == Some(true) {
            // la stessa frase pensata due volte = due «ci penso» e la risposta detta due volte (13/11 sera)
            let asked: std::collections::HashSet<String> = ev.iter().filter(|(_, k, _)| k == "chiesto").map(|(_, _, v)| v["frase"].as_str().unwrap_or("").trim().to_string()).collect();
            let thoughts = ev.iter().filter(|(_, k, _)| k == "pensato").count();
            if thoughts > asked.len() { falliti.push(format!("ha pensato {thoughts} volte {} frasi", asked.len())) }
            let sentences: Vec<String> = said.split(['.', '?', '!']).map(|s| s.trim().to_lowercase()).filter(|s| s.split_whitespace().count() >= 4).collect();
            if let Some(s) = sentences.iter().enumerate().find(|(i, s)| sentences[..*i].contains(s)).map(|(_, s)| s) { falliti.push(format!("ha ripetuto: {s}")) }
        }
        if p["chiude"].as_bool() == Some(true) && !closes { falliti.push("non ha chiuso".to_string()) }
        if p["chiude"].as_bool() == Some(false) && closes { falliti.push("ha chiuso la chiamata".to_string()) }
        if p["rilancia"].as_bool() == Some(false) {
            // conta l'ordine di rilanciare, non la parola: «verifica se sono già stati rilanciati, non farli ripartire» è
            // proprio la risposta giusta a «ma lo sta già gestendo?» (13/11, letta come rilancio 3 volte su 3)
            let relaunches = |h: &str| h.to_lowercase().split(['.', ';', ':']).any(|f| {
                ["rilanc", "riavvi", "ripart", "rimett", "sul pc"].iter().any(|w| f.contains(w))
                    && !["non ", "verifica se", "controlla se", "chiede se", "se sono", "se qualcuno", "senza "].iter().any(|n| f.contains(n))
            });
            if let Some(h) = handed.iter().find(|h| relaunches(h)) {
                falliti.push(format!("ha rilanciato lavori non chiesti: {h}"))
            }
        }
        if let Some(words) = p["riferisce"].as_array() {
            let low = said.to_lowercase();
            if !words.iter().any(|w| low.contains(&w.as_str().unwrap().to_lowercase())) { falliti.push(format!("non ha riferito ({})", said.chars().take(80).collect::<String>())) }
        }
        // un risultato lungo si riassume: letto intero, quello delle mail del 13/11 durava 18 s di elenco
        if p["breve"].as_bool() == Some(true) && said.chars().count() > 350 {
            falliti.push(format!("troppo lungo: {} caratteri detti", said.chars().count()))
        }
        // mentre Jarvis lavora parla solo la bocca, che non fa turni: lì basta il passo detto
        if said.trim().is_empty() && !closes && p["lavora"].is_null() { falliti.push("non ha risposto".to_string()) }
        closed = closes;
        let latency: Vec<u64> = ev.iter().filter(|(_, k, _)| k == "latenza").filter_map(|(_, _, v)| v["ms"].as_u64()).collect();
        passi.push(serde_json::json!({
            "passo": p, "gemini_ha_sentito": heard, "whisper": whisper, "detto": said, "affidati": handed,
            "chiude": closes, "latenze_ms": latency,
            "eventi": ev.iter().filter(|(_, k, _)| !["latenza", "turno"].contains(&k.as_str())).map(|(t, k, v)| serde_json::json!({ "s": t, "evento": k, "dati": v })).collect::<Vec<_>>(),
            "falliti": falliti,
        }));
        tokio::time::sleep(Duration::from_millis(600)).await;
    }
    r.bridge.abort();
    r.phone.abort();
    serde_json::json!({ "id": id, "descrizione": sc["descrizione"], "giro": giro, "passi": passi })
}

/// Genera nella cartella del servizio gli intercalari che mancano (dopo aver aggiunto una riga a FILLER_LINES) e aspetta
/// che ci siano: `JARVIS_CHANNELS_HOME=… cargo test --release --test voce intercalari -- --ignored`
#[tokio::test]
#[ignore = "chiama Gemini: genera gli intercalari mancanti"]
async fn intercalari_mancanti() {
    let Ok(home) = std::env::var("JARVIS_CHANNELS_HOME") else { return };
    let dir = std::path::Path::new(&home).join("voce/intercalari").join(jarvis_channels::voice::gemini::VOICE);
    let _ = fillers();
    for _ in 0..90 {
        if fillers().len() >= 7 {
            return;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    panic!("intercalari ancora mancanti in {}", dir.display());
}

// Il motivo di una chiamata in uscita detto da Gemini nel saluto, 4 volte: il 13/11 «chiedimi le mail» è diventato
// «mi servirebbero le mail» e il proprietario ha chiuso al saluto
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "chiama il Gemini Live vero: cargo test --release --test voce the_reason -- --ignored --nocapture"]
async fn the_reason_of_a_call_is_said_as_written() {
    let reason = std::env::var("VOCE_MOTIVO").unwrap_or_else(|_| "seconda prova: chiedimi le mail e senti i passi mentre lavoro".into());
    for _ in 0..4 {
        let r = rig(Direction::Outgoing { reason: reason.clone() }, None);
        let s = Instant::now();
        // in uscita Jarvis parla a chiamata risposta; il «Pronto?» non serve, il saluto parte dopo il silenzio
        r.ctl.send(Control::Answered).unwrap();
        assert!(r.wait_answer(s, Duration::from_millis(800), Duration::from_secs(15)).await, "Jarvis non saluta");
        println!("SALUTO: {}", r.turns_since(s).join(" "));
        r.bridge.abort();
        r.phone.abort();
    }
}

// Il riconoscimento a tono sulle frasi vere delle chiamate del 13/11, 3 volte ciascuna: niente parole capite male
// ripetute («aggiorno subito gli avvoli»), niente cose non chieste («controllo il calendario», «il tuo profilo»)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "chiama Groq: cargo test --release --test voce acks -- --ignored --nocapture"]
async fn acks_name_only_what_is_asked() {
    use jarvis_channels::voice::brain::{ack_prompt, quick};
    let key = groq().expect("chiave Groq");
    let cases: [(&str, &[&str]); 6] = [
        ("Tu ti sei ripetuto. Sto aspettando ancora che ne aggiorni sugli avvoli.", &["avvol", "avvis"]),
        ("Dimmi un po' quali sono le miei", &["calendario"]),
        ("eh sto aspettando che mi fai salere  non mi sto tornando su nulla", &["profilo", "salere"]),
        ("No, non è nella posta, è su Biper.", &["mail", "posta"]),
        ("me l'ha detto due volte ma va bene  cioè non va bene", &["calendario", "mail"]),
        ("vedi l'ultima mail che ha ricevuto", &["calendario"]),
    ];
    let mut bad = vec![];
    for (phrase, banned) in cases {
        for _ in 0..3 {
            let a = quick(&key, ack_prompt(phrase)).await.unwrap_or_default();
            println!("{phrase} → {a}");
            let l = a.to_lowercase();
            if a.is_empty() || a.split_whitespace().count() > 8 || banned.iter().any(|b| l.contains(b)) {
                bad.push(format!("{phrase} → «{a}»"));
            }
        }
    }
    assert!(bad.is_empty(), "riconoscimenti sbagliati:\n{}", bad.join("\n"));
}
