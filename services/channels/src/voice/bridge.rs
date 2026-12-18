//! Il filo verso Topics: con `voce/motore` = «topics» la chiamata la conduce Topics (Gemini, la bocca, il cervello, i
//! passi), e qui resta solo la linea WhatsApp. L'audio passa nei due sensi a fotogrammi da 60 ms; i compiti, i passi e
//! le risposte dei turni viaggiano come JSON (`openspec/changes/chiamate-vocali/protocollo.md` in topics-app). La
//! registrazione si fa qui, perché qui passano tutte e due le voci. Se Topics non risponde la chiamata si fa come prima,
//! in locale: meglio Jarvis col codice vecchio che un telefono muto.

use super::call::{self, Call, Control, Direction, Handoff, Io, Log, Outcome};
use super::pcm::{FRAME, Rechunk, i16_from_le, i16_to_le};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio_tungstenite::tungstenite::Message;
use whatsapp_rust::futures::{SinkExt, StreamExt};

pub const DEFAULT_URL: &str = "wss://127.0.0.1:3333/ws/voice/bridge";
/// Dopo `ended` l'esito di Topics si aspetta al più tanto (protocollo).
const OUTCOME_WAIT: Duration = Duration::from_secs(3);
/// Audio di Topics che il telefono non ha ancora preso: oltre, il più vecchio si butta (2,4 s).
const BACKLOG_MAX: usize = 40;

/// `VOCE_MOTORE=topics`, o la stessa parola nel file `voce/motore`: l'indirizzo del ponte (`VOCE_PONTE`, di solito
/// Topics su questa macchina). Altro o niente = la chiamata si fa qui, come prima. Vale dalla chiamata dopo.
pub fn engine() -> Option<String> {
    let file = || {
        let home = crate::envvar::var("JARVIS_CHANNELS_HOME").ok()?;
        std::fs::read_to_string(std::path::Path::new(&home).join("voce/motore")).ok()
    };
    let m = std::env::var("VOCE_MOTORE").ok().or_else(file)?;
    (m.trim() == "topics").then(|| std::env::var("VOCE_PONTE").unwrap_or_else(|_| DEFAULT_URL.into()))
}

pub fn direction_json(d: &Direction) -> Value {
    match d {
        Direction::Incoming => json!({ "kind": "incoming" }),
        Direction::Outgoing { reason } => json!({ "kind": "outgoing", "reason": reason }),
        Direction::OnBehalf { callee, message, callback } => json!({ "kind": "on_behalf", "callee": callee, "message": message, "callback": callback }),
    }
}

/// Topics su questa macchina ha un certificato suo, non firmato da nessuno: si accetta solo su loopback, dove chi
/// risponde è per forza un processo di questo Mac.
#[derive(Debug)]
struct Loopback(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for Loopback {
    fn verify_server_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &rustls::pki_types::CertificateDer<'_>,
        d: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &rustls::pki_types::CertificateDer<'_>,
        d: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn is_loopback(url: &str) -> bool {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    ["127.0.0.1:", "127.0.0.1/", "localhost:", "localhost/", "[::1]:"].iter().any(|h| rest.starts_with(h))
}

fn connector(url: &str) -> Option<tokio_tungstenite::Connector> {
    if !url.starts_with("wss://") || !is_loopback(url) {
        return None;
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .ok()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Loopback(provider)))
        .with_no_client_auth();
    Some(tokio_tungstenite::Connector::Rustls(Arc::new(cfg)))
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(url: &str) -> Result<Ws, String> {
    let go = tokio_tungstenite::connect_async_tls_with_config(url, None, true, connector(url));
    match tokio::time::timeout(Duration::from_secs(3), go).await {
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("nessuna risposta in 3 s".into()),
    }
}

/// La chiamata condotta da Topics. Stessi argomenti e stesso esito di `call::run`, che resta il ripiego.
pub async fn run(call: Call, io: Io, ctl: UnboundedReceiver<Control>, handoff: Handoff, log: Log, url: &str) -> Outcome {
    match connect(url).await {
        Ok(ws) => talk(ws, call, io, ctl, handoff, log).await,
        Err(e) => {
            log("ponte_non_raggiungibile", json!({ "errore": e }));
            call::run(call, io, ctl, handoff, log).await
        }
    }
}

async fn talk(ws: Ws, call: Call, io: Io, mut ctl: UnboundedReceiver<Control>, handoff: Handoff, log: Log) -> Outcome {
    let (mut w, mut r) = ws.split();
    let mut answered_at = matches!(call.direction, Direction::Incoming | Direction::OnBehalf { callback: true, .. }).then(Instant::now);
    let mut out = Outcome { speed: call.speed, ..Default::default() };
    let mut rec = call.record.as_deref().and_then(|p| match super::record::Recorder::create(p) {
        Ok(r) => Some(r),
        Err(e) => {
            log("registrazione_fallita", json!({ "errore": e.to_string() }));
            None
        }
    });
    let start = json!({ "type": "start", "id": call.id, "name": call.name, "direction": direction_json(&call.direction), "group": call.group, "speed": call.speed, "record": false });
    let mut first = vec![Message::Text(start.to_string())];
    if answered_at.is_some() {
        first.push(Message::Text(json!({ "type": "answered" }).to_string()));
    }
    log("ponte_aperto", json!({}));
    let (mut from_peer, mut from_topics) = (Rechunk::default(), Rechunk::default());
    let mut backlog: VecDeque<Vec<i16>> = VecDeque::new();
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    // chi ha chiuso: Some((motivo, nostra)) e da lì si aspetta solo l'esito
    let mut closing: Option<(String, bool, Instant)> = None;
    let mut got_outcome = false;
    let mut sent_ok = true;
    for m in first {
        sent_ok &= w.send(m).await.is_ok();
    }
    if !sent_ok {
        closing = Some(("ponte caduto".into(), true, Instant::now()));
    }
    loop {
        if let Some((_, _, at)) = &closing && (got_outcome || at.elapsed() > OUTCOME_WAIT) {
            break;
        }
        tokio::select! {
            m = r.next() => {
                let m = match m {
                    Some(Ok(m)) => m,
                    // socket caduto a metà = chiamata finita per tutti e due: si riattacca
                    _ => {
                        if closing.is_none() {
                            log("ponte_caduto", json!({}));
                            closing = Some(("ponte caduto".into(), true, Instant::now()));
                        }
                        break;
                    }
                };
                match m {
                    Message::Binary(b) => {
                        for f in from_topics.push(&i16_from_le(&b)) {
                            backlog.push_back(f);
                        }
                        while backlog.len() > BACKLOG_MAX {
                            backlog.pop_front();
                        }
                    }
                    Message::Text(t) => {
                        let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                        match v.get("type").and_then(Value::as_str).unwrap_or_default() {
                            "handoff" => {
                                let reply = match handoff(&s("text")) {
                                    Ok(()) => json!({ "type": "handoff_ok", "id": v.get("id") }),
                                    Err(e) => json!({ "type": "handoff_err", "id": v.get("id"), "error": e }),
                                };
                                let _ = w.send(Message::Text(reply.to_string())).await;
                            }
                            "error" => log("ponte_errore", json!({ "errore": s("error") })),
                            "hangup" => if closing.is_none() {
                                closing = Some((s("why"), true, Instant::now()));
                            },
                            // «inizio» e «fine» li scrive il filo: il primo c'è già, il secondo sa quanto è durata la linea
                            "log" if !matches!(s("event").as_str(), "inizio" | "fine") => log(&s("event"), v.get("data").cloned().unwrap_or(json!({}))),
                            "outcome" => {
                                got_outcome = true;
                                out.report = v.get("report").and_then(Value::as_str).map(String::from);
                                out.heard = s("heard");
                                if let Some(sp) = v.get("speed").and_then(Value::as_f64) {
                                    out.speed = sp as f32;
                                }
                                out.turns = v.get("turns").and_then(Value::as_u64).unwrap_or(0) as u32;
                                out.handoffs = v.get("handoffs").and_then(Value::as_u64).unwrap_or(0) as u32;
                                out.usd = v.get("usd").and_then(Value::as_f64);
                                // se ha chiuso Topics, il motivo vero (silenzio, saluto, Gemini caduto) lo sa lui
                                let why = Some(s("reason")).filter(|r| !r.is_empty()).unwrap_or_else(|| "chiusa da Topics".into());
                                match &mut closing {
                                    None => closing = Some((why, true, Instant::now())),
                                    Some((r, true, _)) => *r = why,
                                    Some(_) => {}
                                }
                            }
                            _ => {}
                        }
                    }
                    Message::Close(_) => {
                        if closing.is_none() {
                            closing = Some(("ponte chiuso".into(), true, Instant::now()));
                        }
                        break;
                    }
                    _ => {}
                }
            }
            f = io.from_peer.recv(), if closing.is_none() => {
                let Ok(f) = f else {
                    let _ = w.send(Message::Text(json!({ "type": "ended", "why": "audio chiuso" }).to_string())).await;
                    closing = Some(("audio chiuso".into(), false, Instant::now()));
                    continue;
                };
                if answered_at.is_none() { continue }
                for f in from_peer.push(&f) {
                    if let Some(rc) = rec.as_mut() {
                        rc.heard(&f);
                    }
                    if w.send(Message::Binary(i16_to_le(&f))).await.is_err() {
                        closing = Some(("ponte caduto".into(), true, Instant::now()));
                        break;
                    }
                }
            }
            c = ctl.recv(), if closing.is_none() => {
                let msg = match c {
                    Some(Control::Answered) => {
                        if answered_at.is_some() { continue }
                        answered_at = Some(Instant::now());
                        json!({ "type": "answered" })
                    }
                    Some(Control::Ended(why)) => {
                        closing = Some((why.clone(), false, Instant::now()));
                        json!({ "type": "ended", "why": why })
                    }
                    Some(Control::Reply(text)) => json!({ "type": "reply", "text": text }),
                    Some(Control::Progress(steps)) => json!({ "type": "progress", "steps": steps }),
                    None => continue,
                };
                let _ = w.send(Message::Text(msg.to_string())).await;
            }
            _ = tick.tick() => {}
        }
        // l'audio di Topics va al telefono appena c'è posto: Topics batte il tempo, qui non si aspetta
        while let Some(f) = backlog.front() {
            match io.to_peer.try_send(f.clone()) {
                Ok(()) => {
                    let f = backlog.pop_front();
                    if let (Some(rc), Some(f)) = (rec.as_mut(), f) {
                        let _ = rc.said(&f);
                    }
                }
                Err(whatsapp_rust::async_channel::TrySendError::Full(_)) => break,
                Err(whatsapp_rust::async_channel::TrySendError::Closed(_)) => {
                    backlog.clear();
                    if closing.is_none() {
                        closing = Some(("audio chiuso".into(), false, Instant::now()));
                    }
                }
            }
        }
    }
    let _ = w.send(Message::Close(None)).await;
    let (reason, ours, _) = closing.unwrap_or_else(|| ("ponte chiuso".into(), true, Instant::now()));
    if !got_outcome {
        log("esito_non_arrivato", json!({}));
    }
    out.recording = rec.and_then(|r| r.finish().ok()).and_then(|p| {
        if answered_at.is_some() {
            Some(p)
        } else {
            let _ = std::fs::remove_file(&p);
            None
        }
    });
    debug_assert!(FRAME == 960);
    out.reason = reason;
    out.ours = ours;
    out.answered = answered_at.is_some();
    out.talk_s = answered_at.map(|a| a.elapsed().as_secs()).unwrap_or(0);
    log("fine", json!({ "motivo": out.reason, "secondi": out.talk_s, "turni": out.turns, "affidati": out.handoffs, "usd": (out.usd() * 10000.0).round() / 10000.0, "motore": "topics" }));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::net::TcpListener;

    fn call(dir: Direction) -> Call {
        Call { id: "c1".into(), name: "Owner".into(), direction: dir, key: String::new(), model: String::new(), record: None, group: false, speed: 1.0, fillers: vec![], stt_key: None }
    }

    #[test]
    fn accepts_any_certificate_only_on_loopback() {
        assert!(connector("wss://127.0.0.1:3333/ws/voice/bridge").is_some());
        assert!(connector("wss://localhost:3333/x").is_some());
        assert!(connector("wss://example.com/ws").is_none());
        assert!(connector("wss://127.0.0.1.example.com/ws").is_none());
        assert!(connector("ws://127.0.0.1:1/ws").is_none());
    }

    /// Un finto Topics: riceve start, l'audio e i messaggi dei turni, affida un compito, parla, chiude con l'esito.
    #[tokio::test]
    async fn the_line_carries_audio_and_messages_both_ways() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/voice/bridge", l.local_addr().unwrap());
        let fake = tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(s).await.unwrap();
            let mut seen: Vec<Value> = vec![];
            let mut audio = 0usize;
            let text = |m: Message| match m {
                Message::Text(t) => serde_json::from_str::<Value>(&t).ok(),
                _ => None,
            };
            // start + answered (in entrata arrivano insieme)
            while seen.len() < 2 {
                if let Some(v) = text(ws.next().await.unwrap().unwrap()) {
                    seen.push(v);
                }
            }
            ws.send(Message::Text(json!({ "type": "handoff", "id": "h1", "text": "guarda la posta" }).to_string())).await.unwrap();
            ws.send(Message::Text(json!({ "type": "log", "event": "chiesto", "data": { "frase": "ciao" } }).to_string())).await.unwrap();
            // mezzo fotogramma e uno e mezzo: il filo li rimette a 960
            ws.send(Message::Binary(i16_to_le(&vec![7i16; 480]))).await.unwrap();
            ws.send(Message::Binary(i16_to_le(&vec![7i16; 1440]))).await.unwrap();
            loop {
                match ws.next().await.unwrap().unwrap() {
                    Message::Binary(b) => audio += b.len() / 2,
                    m => if let Some(v) = text(m) {
                        let t = v["type"].as_str().unwrap_or_default().to_string();
                        seen.push(v);
                        if t == "reply" { break }
                    },
                }
            }
            ws.send(Message::Text(json!({ "type": "hangup", "why": "saluto" }).to_string())).await.unwrap();
            ws.send(Message::Text(json!({ "type": "outcome", "reason": "saluto detto", "ours": true, "report": null, "heard": "ciao jarvis", "speed": 1.1, "turns": 2, "handoffs": 1, "usd": 0.0123, "recording": null }).to_string())).await.unwrap();
            (seen, audio)
        });

        let (peer_tx, peer_rx) = whatsapp_rust::async_channel::bounded(64);
        let (to_tx, to_rx) = whatsapp_rust::async_channel::bounded(64);
        let (ctl_tx, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
        let tasks: Arc<Mutex<Vec<String>>> = Default::default();
        let logs: Arc<Mutex<Vec<String>>> = Default::default();
        let handoff: Handoff = {
            let t = tasks.clone();
            Box::new(move |s: &str| {
                t.lock().unwrap().push(s.into());
                Ok(())
            })
        };
        let log: Log = {
            let l = logs.clone();
            Box::new(move |k: &str, _| l.lock().unwrap().push(k.into()))
        };
        // la voce dell'altro a pezzi da 320 campioni, poi un passo e la risposta del turno
        let driver = tokio::spawn(async move {
            for _ in 0..6 {
                peer_tx.send(vec![1i16; 320]).await.unwrap();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            ctl_tx.send(Control::Progress(vec!["Bash: gws-mail".into()])).unwrap();
            ctl_tx.send(Control::Reply("tre mail nuove".into())).unwrap();
            (peer_tx, ctl_tx)
        });
        let out = tokio::time::timeout(Duration::from_secs(5), run(call(Direction::Incoming), Io { from_peer: peer_rx, to_peer: to_tx }, ctl_rx, handoff, log, &url))
            .await
            .expect("il filo non ha chiuso");
        let _keep = driver.await.unwrap();
        let (seen, audio) = fake.await.unwrap();

        assert_eq!(seen[0]["type"], "start");
        assert_eq!(seen[0]["direction"]["kind"], "incoming");
        assert_eq!(seen[0]["record"], false);
        assert_eq!(seen[1]["type"], "answered");
        assert!(seen.iter().any(|v| v["type"] == "handoff_ok" && v["id"] == "h1"));
        assert!(seen.iter().any(|v| v["type"] == "progress" && v["steps"][0] == "Bash: gws-mail"));
        assert!(seen.iter().any(|v| v["type"] == "reply" && v["text"] == "tre mail nuove"));
        assert_eq!(audio, 1920, "6×320 campioni dell'altro arrivano a Topics come due fotogrammi da 960");
        assert_eq!(*tasks.lock().unwrap(), vec!["guarda la posta".to_string()]);
        let frames: Vec<Vec<i16>> = std::iter::from_fn(|| to_rx.try_recv().ok()).collect();
        assert_eq!(frames.len(), 2);
        assert!(frames.iter().all(|f| f.len() == FRAME));
        assert!(out.ours);
        assert_eq!(out.reason, "saluto detto", "il motivo dell'esito di Topics vince su quello di hangup");
        assert_eq!((out.turns, out.handoffs, out.heard.as_str()), (2, 1, "ciao jarvis"));
        assert!((out.speed - 1.1).abs() < 1e-6);
        assert_eq!(out.usd, Some(0.0123));
        let logs = logs.lock().unwrap();
        assert!(logs.contains(&"chiesto".to_string()));
        assert_eq!(logs.last().map(String::as_str), Some("fine"));
    }

    /// In uscita l'audio dell'altro non parte prima che risponda; riattacca lui → `ended`, e l'esito si aspetta.
    #[tokio::test]
    async fn outgoing_waits_for_the_answer_and_reports_the_hangup() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/voice/bridge", l.local_addr().unwrap());
        let fake = tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(s).await.unwrap();
            let mut kinds = vec![];
            let mut audio_before_answer = 0usize;
            let mut answered = false;
            while let Some(Ok(m)) = ws.next().await {
                match m {
                    Message::Binary(b) => if !answered { audio_before_answer += b.len() },
                    Message::Text(t) => {
                        let v: Value = serde_json::from_str(&t).unwrap();
                        let k = v["type"].as_str().unwrap().to_string();
                        if k == "start" {
                            assert_eq!(v["direction"]["reason"], "le mail di oggi");
                        }
                        answered |= k == "answered";
                        kinds.push(k.clone());
                        if k == "ended" {
                            ws.send(Message::Text(json!({ "type": "outcome", "report": null, "heard": "", "speed": 1.0, "turns": 0, "handoffs": 0, "usd": 0.0, "recording": null }).to_string())).await.unwrap();
                        }
                    }
                    _ => {}
                }
            }
            (kinds, audio_before_answer)
        });
        let (peer_tx, peer_rx) = whatsapp_rust::async_channel::bounded(64);
        let (to_tx, _to_rx) = whatsapp_rust::async_channel::bounded(64);
        let (ctl_tx, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
        let driver = tokio::spawn(async move {
            peer_tx.send(vec![1i16; 960]).await.unwrap();
            tokio::time::sleep(Duration::from_millis(80)).await;
            ctl_tx.send(Control::Answered).unwrap();
            peer_tx.send(vec![1i16; 960]).await.unwrap();
            tokio::time::sleep(Duration::from_millis(80)).await;
            ctl_tx.send(Control::Ended("ha riattaccato".into())).unwrap();
            (peer_tx, ctl_tx)
        });
        let out = tokio::time::timeout(
            Duration::from_secs(5),
            run(call(Direction::Outgoing { reason: "le mail di oggi".into() }), Io { from_peer: peer_rx, to_peer: to_tx }, ctl_rx, Box::new(|_| Ok(())), Box::new(|_, _| {}), &url),
        )
        .await
        .expect("il filo non ha chiuso");
        let _keep = driver.await.unwrap();
        let (kinds, before) = fake.await.unwrap();
        assert_eq!(kinds, vec!["start", "answered", "ended"]);
        assert_eq!(before, 0, "prima della risposta la linea dell'altro non va a Topics");
        assert!(!out.ours, "ha riattaccato lui: non tocca a noi chiudere");
        assert_eq!(out.reason, "ha riattaccato");
        assert!(out.answered);
    }

    /// Il Topics vero di questa macchina, col suo certificato non firmato: `/ws` risponde all'aggancio TLS.
    #[tokio::test]
    #[ignore]
    async fn the_local_topics_accepts_the_tls_handshake() {
        let url = std::env::var("VOCE_PONTE").unwrap_or_else(|_| "wss://127.0.0.1:3333/ws".into());
        connect(&url).await.expect("Topics non accetta il ponte");
    }

    /// Il ponte vero di Topics (`tests/voice/bridge-server.ts` di topics-app, `VOCE_PONTE=ws://127.0.0.1:13334/ws/voice/bridge`):
    /// in entrata Jarvis saluta, l'audio torna a fotogrammi da 960, il registro arriva e «riattacca lui» chiude con l'esito.
    #[tokio::test]
    #[ignore]
    async fn the_topics_bridge_greets_and_closes_with_an_outcome() {
        let url = std::env::var("VOCE_PONTE").unwrap_or_else(|_| "ws://127.0.0.1:13334/ws/voice/bridge".into());
        let (peer_tx, peer_rx) = whatsapp_rust::async_channel::bounded(64);
        let (to_tx, to_rx) = whatsapp_rust::async_channel::bounded::<Vec<i16>>(400);
        let (ctl_tx, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
        let logs: Arc<Mutex<Vec<String>>> = Default::default();
        let log: Log = {
            let l = logs.clone();
            Box::new(move |k: &str, d| {
                eprintln!("  {k} {d}");
                l.lock().unwrap().push(k.into())
            })
        };
        // il telefono: silenzio a ritmo reale, legge ciò che arriva, dopo 12 s riattacca
        let phone = tokio::spawn(async move {
            let (mut frames, mut voiced, mut wrong) = (0usize, 0usize, 0usize);
            let t0 = Instant::now();
            while t0.elapsed() < Duration::from_secs(12) {
                let _ = peer_tx.try_send(vec![0i16; FRAME]);
                tokio::time::sleep(Duration::from_millis(60)).await;
                while let Ok(f) = to_rx.try_recv() {
                    frames += 1;
                    wrong += (f.len() != FRAME) as usize;
                    voiced += f.iter().any(|s| s.unsigned_abs() > 800) as usize;
                }
            }
            let _ = ctl_tx.send(Control::Ended("ha riattaccato".into()));
            (frames, voiced, wrong, peer_tx)
        });
        let out = tokio::time::timeout(Duration::from_secs(25), run(call(Direction::Incoming), Io { from_peer: peer_rx, to_peer: to_tx }, ctl_rx, Box::new(|_| Ok(())), log, &url))
            .await
            .expect("il ponte non ha chiuso");
        let (frames, voiced, wrong, _p) = phone.await.unwrap();
        let logs = logs.lock().unwrap().clone();
        eprintln!("fotogrammi {frames}, con voce {voiced}, storti {wrong}; esito {:?}; registro {:?}", (&out.reason, out.ours, out.turns, out.usd), logs);
        assert!(logs.contains(&"ponte_aperto".to_string()), "non è passato dal ponte");
        assert_eq!(wrong, 0, "fotogrammi di lunghezza sbagliata: la libreria li butta");
        assert!(frames > 100, "Topics deve battere il tempo: ~200 fotogrammi in 12 s, arrivati {frames}");
        assert!(voiced > 10, "il saluto non si è sentito");
        assert!(!out.ours && out.reason == "ha riattaccato");
        assert!(!logs.contains(&"esito_non_arrivato".to_string()), "Topics non ha mandato l'esito entro 3 s");
    }

    /// Topics spento: la chiamata parte lo stesso, col codice di prima.
    #[tokio::test]
    async fn without_topics_the_call_falls_back_to_the_local_engine() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/voice/bridge", l.local_addr().unwrap());
        drop(l);
        let (peer_tx, peer_rx) = whatsapp_rust::async_channel::bounded(4);
        let (to_tx, _to_rx) = whatsapp_rust::async_channel::bounded(4);
        let (_ctl_tx, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
        drop(peer_tx);
        let logs: Arc<Mutex<Vec<String>>> = Default::default();
        let log: Log = {
            let l = logs.clone();
            Box::new(move |k: &str, _| l.lock().unwrap().push(k.into()))
        };
        let out = tokio::time::timeout(Duration::from_secs(20), run(call(Direction::Incoming), Io { from_peer: peer_rx, to_peer: to_tx }, ctl_rx, Box::new(|_| Ok(())), log, &url))
            .await
            .expect("il ripiego non ha chiuso");
        let logs = logs.lock().unwrap();
        assert_eq!(logs.first().map(String::as_str), Some("ponte_non_raggiungibile"));
        assert!(!logs.contains(&"ponte_aperto".to_string()));
        assert!(!out.reason.is_empty());
    }
}
