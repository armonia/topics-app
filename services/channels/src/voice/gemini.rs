//! Gemini Live (BidiGenerateContent) su WebSocket: audio a 16 kHz in, audio a 24 kHz out, più le trascrizioni e le
//! chiamate a strumento. Misurato in italiano il 09/11: 1,1 s dalla fine della domanda al primo audio.
//! I messaggi sono JSON; qui stanno costruzione e lettura (pure, provate) e la connessione che si riaggancia alla stessa
//! sessione quando Google la chiude (`goAway` ogni ~10 minuti, o una caduta di rete).

use base64::Engine as _;
use serde_json::{Value, json};

pub const DEFAULT_MODEL: &str = "gemini-3.8-live";

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// la sessione è pronta (anche dopo un riaggancio)
    Ready { resumed: bool },
    /// voce di Jarvis, PCM a 24 kHz
    Audio(Vec<i16>),
    /// chi chiama ha parlato sopra mentre Gemini generava: quello che non è ancora uscito va buttato
    Interrupted,
    /// il modello ha finito di generare. Il turnComplete arriva solo quando a tempo reale l'audio sarebbe finito di
    /// suonare: su una risposta da 9 s, 9 s dopo l'ultimo pezzo (13/11), e fino ad allora la chiamata restava ferma
    GenerationDone,
    TurnComplete,
    ToolCall { id: String, name: String, args: Value },
    /// cosa ha sentito Gemini (trascrizione dell'ingresso, a pezzi)
    Heard(String),
    /// cosa sta dicendo (trascrizione dell'uscita, a pezzi)
    Said(String),
    Usage(Usage),
    /// la connessione è caduta e non si riaggancia più: la chiamata va chiusa
    Gone(String),
}

/// Token di un turno come li conta Google. Ogni turno ripaga tutto il contesto: la somma è la bolletta.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Usage {
    pub in_audio: u64,
    pub in_text: u64,
    pub out_audio: u64,
    pub out_text: u64,
}

impl Usage {
    pub fn add(&mut self, o: &Usage) {
        self.in_audio += o.in_audio;
        self.in_text += o.in_text;
        self.out_audio += o.out_audio;
        self.out_text += o.out_text;
    }

    /// Dollari col piano a pagamento (gemini-3.8-live, $ per milione: audio in 3, testo in 0,75, audio out 12,
    /// testo e ragionamento out 4,5).
    pub fn usd(&self) -> f64 {
        (self.in_audio as f64 * 3.0 + self.in_text as f64 * 0.75 + self.out_audio as f64 * 12.0 + self.out_text as f64 * 4.5) / 1e6
    }
}

/// Voce maschile esplicita: senza, Gemini usa la sua predefinita, a 180 Hz di altezza media, che al telefono suona
/// femminile (misurato il 12/11; Algenib 97 Hz, scelta dal proprietario sui campioni; Charon 149, Fenrir 133, Iapetus 137).
pub const VOICE: &str = "Algenib";

/// Silenzio dopo cui Gemini considera finita la frase e risponde.
pub const SILENCE_MS: u32 = 700;

/// Il primo messaggio. Con `handle` riprende la sessione di prima (contesto compreso). La finestra scorrevole tiene
/// il contesto sotto i 32k token: senza, una chiamata lunga ripaga a ogni frase tutto quello che si è detto.
pub fn setup(model: &str, system: &str, tools: &Value, handle: Option<&str>) -> Value {
    json!({ "setup": {
        "model": format!("models/{model}"),
        "generationConfig": generation(model),
        "systemInstruction": { "parts": [{ "text": system }] },
        "tools": tools,
        "inputAudioTranscription": input_transcription(),
        "outputAudioTranscription": {},
        // al telefono si fanno pause a metà frase: col valore di Gemini Jarvis attaccava a parlare dopo 0,4-0,5 s di
        // silenzio, sopra la seconda metà (prova del 10/11: 7 interruzioni in 16 turni)
        "realtimeInputConfig": { "automaticActivityDetection": { "silenceDurationMs": SILENCE_MS } },
        "contextWindowCompression": { "slidingWindow": {}, "triggerTokens": 32000 },
        "sessionResumption": match handle { Some(h) => json!({ "handle": h }), None => json!({}) },
    } })
}

/// La lingua e un vocabolario per la trascrizione dell'ingresso: senza, Gemini indovina la lingua frase per frase
/// («Dimmi tutto» → «petit minuto», 100% delle volte). Banco del 13/11, due giri per lato sulle 21 frasi vere: frasi
/// capite male 20 → 9, parole giuste 48% → 78%, controlli falliti uguali (3 e 3)
fn input_transcription() -> Value {
    json!({ "languageCodes": ["it-IT"], "customVocabulary": ["Dimmi tutto", "Jarvis", "Topics", "sottoagenti", "preventivo", "chiudi la chiamata"] })
}

/// La variante che ragiona (`…-extended-thinking`) accetta un livello di pensiero, quella normale lo rifiuta.
fn generation(model: &str) -> Value {
    let mut g = json!({ "responseModalities": ["AUDIO"], "speechConfig": { "languageCode": "it-IT", "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": VOICE } } } });
    if model.contains("thinking") {
        g["thinkingConfig"] = json!({ "thinkingLevel": std::env::var("VOCE_PENSIERO").unwrap_or_else(|_| "low".into()) });
    }
    g
}

pub fn audio(samples_16k: &[i16]) -> Value {
    let data = base64::engine::general_purpose::STANDARD.encode(super::pcm::i16_to_le(samples_16k));
    json!({ "realtimeInput": { "audio": { "data": data, "mimeType": "audio/pcm;rate=16000" } } })
}

/// Il microfono tace: Gemini chiude il turno subito invece di aspettare altro audio.
pub fn stream_end() -> Value {
    json!({ "realtimeInput": { "audioStreamEnd": true } })
}

/// Un messaggio di testo che chiede una risposta (l'inizio della chiamata, il risultato di un lavoro affidato).
pub fn text(t: &str) -> Value {
    json!({ "clientContent": { "turns": [{ "role": "user", "parts": [{ "text": t }] }], "turnComplete": true } })
}

pub fn tool_response(id: &str, name: &str, result: &str) -> Value {
    let mut response = json!({ "result": result });
    // la risposta del cervello a uno strumento che non blocca: si dice quando Gemini ha finito l'«un attimo» che sta dicendo
    if name == "chiedi_a_jarvis" && speaks_while_thinking() {
        response["scheduling"] = json!("WHEN_IDLE");
    }
    json!({ "toolResponse": { "functionResponses": [{ "id": id, "name": name, "response": response }] } })
}

/// Gemini parla mentre il cervello pensa («Vediamo le mail…») invece di lasciare 2-4 s di silenzio coperti da un «Mmh»:
/// chiedi_a_jarvis diventa uno strumento che non blocca (`NON_BLOCKING`). Idea del proprietario nella prima chiamata col
/// cervello (13/11); è anche il guadagno misurato dello schema talker-reasoner (ConvFill, async tools di LiveKit).
pub fn speaks_while_thinking() -> bool {
    // spento di default: col NON_BLOCKING gemini-3.8-live spesso non diceva la risposta del cervello, o la diceva al
    // turno dopo, e gli «un attimo» suonavano storti («Controllo il tuo giudizio»). Banco del 13/11, 21 frasi vere.
    // L'attesa la copre un intercalare registrato (call.rs, ACK_AFTER)
    std::env::var("VOCE_ATTESA_PARLATA").is_ok_and(|v| v == "1")
}

/// Cosa c'è in un messaggio del server, più l'eventuale maniglia per riprendere la sessione e se chiede di
/// riagganciarsi (`goAway`).
#[derive(Debug, Default, PartialEq)]
pub struct Parsed {
    pub events: Vec<Event>,
    pub setup_complete: bool,
    pub handle: Option<String>,
    pub go_away: bool,
}

pub fn parse(raw: &str) -> Parsed {
    let mut p = Parsed::default();
    let Ok(m) = serde_json::from_str::<Value>(raw) else { return p };
    p.setup_complete = m.get("setupComplete").is_some();
    p.go_away = m.get("goAway").is_some();
    if let Some(u) = m.get("sessionResumptionUpdate")
        && u["resumable"].as_bool() != Some(false)
        && let Some(h) = u["newHandle"].as_str().filter(|h| !h.is_empty())
    {
        p.handle = Some(h.into());
    }
    if let Some(sc) = m.get("serverContent") {
        if let Some(t) = sc["inputTranscription"]["text"].as_str().filter(|t| !t.is_empty()) {
            p.events.push(Event::Heard(t.into()));
        }
        if let Some(t) = sc["outputTranscription"]["text"].as_str().filter(|t| !t.is_empty()) {
            p.events.push(Event::Said(t.into()));
        }
        for part in sc["modelTurn"]["parts"].as_array().into_iter().flatten() {
            if let Some(d) = part["inlineData"]["data"].as_str()
                && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(d)
            {
                p.events.push(Event::Audio(super::pcm::i16_from_le(&bytes)));
            }
        }
        if sc["interrupted"].as_bool() == Some(true) {
            p.events.push(Event::Interrupted);
        }
        if sc["generationComplete"].as_bool() == Some(true) {
            p.events.push(Event::GenerationDone);
        }
        if sc["turnComplete"].as_bool() == Some(true) {
            p.events.push(Event::TurnComplete);
        }
    }
    for fc in m["toolCall"]["functionCalls"].as_array().into_iter().flatten() {
        p.events.push(Event::ToolCall { id: fc["id"].as_str().unwrap_or("").into(), name: fc["name"].as_str().unwrap_or("").into(), args: fc["args"].clone() });
    }
    if let Some(u) = m.get("usageMetadata") {
        let mut usage = Usage::default();
        for d in u["promptTokensDetails"].as_array().into_iter().flatten() {
            let n = d["tokenCount"].as_u64().unwrap_or(0);
            if d["modality"] == "AUDIO" { usage.in_audio += n } else { usage.in_text += n }
        }
        for d in u["responseTokensDetails"].as_array().into_iter().flatten() {
            let n = d["tokenCount"].as_u64().unwrap_or(0);
            if d["modality"] == "AUDIO" { usage.out_audio += n } else { usage.out_text += n }
        }
        usage.out_text += u["thoughtsTokenCount"].as_u64().unwrap_or(0);
        p.events.push(Event::Usage(usage));
    }
    p
}

/// Cosa si manda alla sessione.
#[derive(Debug)]
pub enum Cmd {
    Audio(Vec<i16>),
    StreamEnd,
    Text(String),
    ToolResponse { id: String, name: String, result: String },
}

impl Cmd {
    fn to_json(&self) -> Value {
        match self {
            Cmd::Audio(a) => audio(a),
            Cmd::StreamEnd => stream_end(),
            Cmd::Text(t) => text(t),
            Cmd::ToolResponse { id, name, result } => tool_response(id, name, result),
        }
    }
}

pub struct Session {
    pub key: String,
    pub model: String,
    pub system: String,
    pub tools: Value,
}

/// Apre la sessione e la tiene viva finché `cmds` resta aperto. Testo e risposte agli strumenti arrivati mentre si
/// riaggancia aspettano; l'audio di quei momenti si butta (è già vecchio quando la sessione torna).
pub fn spawn(s: Session) -> (tokio::sync::mpsc::UnboundedSender<Cmd>, tokio::sync::mpsc::UnboundedReceiver<Event>) {
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();
    let (ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(run(s, cmd_rx, ev_tx));
    (cmd_tx, ev_rx)
}

async fn run(s: Session, mut cmds: tokio::sync::mpsc::UnboundedReceiver<Cmd>, events: tokio::sync::mpsc::UnboundedSender<Event>) {
    use whatsapp_rust::futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let url = format!("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={}", s.key);
    let mut handle: Option<String> = None;
    let mut waiting: std::collections::VecDeque<Cmd> = Default::default();
    let mut failures = 0u32;
    let mut ever_ready = false;
    loop {
        // l'errore di connessione porta con sé l'indirizzo, che contiene la chiave: si tiene solo il tipo
        let ws = match tokio::time::timeout(std::time::Duration::from_secs(10), tokio_tungstenite::connect_async(url.as_str())).await {
            Ok(Ok((ws, _))) => Some(ws),
            Ok(Err(e)) => {
                eprintln!("voce: gemini non raggiungibile ({})", kind_of(&e));
                None
            }
            Err(_) => {
                eprintln!("voce: gemini non risponde in 10 s");
                None
            }
        };
        let mut ready = false;
        let mut go_away = false;
        let mut why = String::from("connessione non riuscita");
        if let Some(ws) = ws {
            let (mut w, mut r) = ws.split();
            let first = setup(&s.model, &s.system, &s.tools, handle.as_deref()).to_string();
            if w.send(Message::Text(first)).await.is_ok() {
                loop {
                    tokio::select! {
                        c = cmds.recv() => match c {
                            // chi ha aperto la sessione l'ha lasciata: fine
                            None => {
                                let _ = w.send(Message::Close(None)).await;
                                return;
                            }
                            Some(c) if !ready => if !matches!(c, Cmd::Audio(_) | Cmd::StreamEnd) { waiting.push_back(c) },
                            Some(c) => if w.send(Message::Text(c.to_json().to_string())).await.is_err() {
                                why = "invio fallito".into();
                                if !matches!(c, Cmd::Audio(_) | Cmd::StreamEnd) { waiting.push_front(c) }
                                break;
                            },
                        },
                        m = r.next() => {
                            let raw = match m {
                                Some(Ok(Message::Text(t))) => t,
                                Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
                                Some(Ok(Message::Close(f))) => {
                                    why = f.map(|f| format!("chiusa {}: {}", u16::from(f.code), f.reason)).unwrap_or_else(|| "chiusa".into());
                                    break;
                                }
                                Some(Ok(_)) => continue,
                                Some(Err(e)) => { why = kind_of(&e); break; }
                                None => { why = "flusso finito".into(); break; }
                            };
                            let p = parse(&raw);
                            if let Some(h) = p.handle { handle = Some(h) }
                            if p.setup_complete {
                                ready = true;
                                failures = 0;
                                let _ = events.send(Event::Ready { resumed: ever_ready });
                                ever_ready = true;
                                while let Some(c) = waiting.pop_front() {
                                    let _ = w.send(Message::Text(c.to_json().to_string())).await;
                                }
                            }
                            // Google chiude fra poco: ci si riaggancia appena finisce il turno in corso
                            go_away |= p.go_away;
                            let turn_over = p.events.iter().any(|e| matches!(e, Event::TurnComplete));
                            for e in p.events {
                                let _ = events.send(e);
                            }
                            if go_away && turn_over {
                                why = "goAway".into();
                                break;
                            }
                        }
                    }
                }
            }
        }
        // il goAway è previsto e non conta; un setup rifiutato (modello o campo sbagliato) o una rete che non torna
        // non si risolvono riprovando: quattro tentativi di fila senza una sessione pronta e la chiamata si chiude
        if !go_away {
            failures += 1;
        }
        if failures > 3 {
            let _ = events.send(Event::Gone(why));
            return;
        }
        eprintln!("voce: gemini si riaggancia ({why}){}", if handle.is_some() { ", stessa sessione" } else { "" });
        tokio::time::sleep(std::time::Duration::from_millis(300 * failures as u64)).await;
    }
}

fn kind_of(e: &tokio_tungstenite::tungstenite::Error) -> String {
    use tokio_tungstenite::tungstenite::Error as E;
    match e {
        E::Http(r) => format!("HTTP {}", r.status()),
        E::ConnectionClosed | E::AlreadyClosed => "chiusa".into(),
        E::Io(e) => format!("rete: {}", e.kind()),
        E::Tls(_) => "TLS".into(),
        E::Protocol(p) => format!("protocollo: {p}"),
        _ => "errore del WebSocket".into(),
    }
}

/// Fa dire a Gemini una frase fissa, con la voce delle chiamate, e ne rende l'audio a 24 kHz. Serve per gli
/// intercalari («Mmh…», «Allora…»), che si generano una volta e si tengono su disco.
pub async fn say_once(key: &str, model: &str, line: &str) -> Option<Vec<i16>> {
    use tokio_tungstenite::tungstenite::Message;
    use whatsapp_rust::futures::{SinkExt, StreamExt};
    let url = format!("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={key}");
    let work = async {
        let (ws, _) = tokio_tungstenite::connect_async(url.as_str()).await.ok()?;
        let (mut w, mut r) = ws.split();
        let system = "Ripeti esattamente il testo che ricevi, in italiano, con il tono di chi riflette un istante al telefono. Nient'altro.";
        w.send(Message::Text(setup(model, system, &json!([]), None).to_string())).await.ok()?;
        let mut pcm = vec![];
        while let Some(Ok(m)) = r.next().await {
            // Google manda anche frame binari col JSON dentro: leggendo solo il testo, dal 13/11 nessun intercalare
            // nuovo si generava più (timeout a ogni riga), come già nel giro della chiamata
            let raw = match m {
                Message::Text(t) => t,
                Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                _ => continue,
            };
            let p = parse(&raw);
            if p.setup_complete {
                w.send(Message::Text(text(line).to_string())).await.ok()?;
            }
            for e in p.events {
                match e {
                    Event::Audio(a) => pcm.extend(a),
                    Event::GenerationDone | Event::TurnComplete => {
                        let _ = w.send(Message::Close(None)).await;
                        return (!pcm.is_empty()).then_some(pcm);
                    }
                    _ => {}
                }
            }
        }
        None
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), work).await.ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setup_asks_for_audio_transcripts_a_bounded_context_and_resumption() {
        let tools = json!([{ "functionDeclarations": [] }]);
        let s = setup("gemini-3.8-live", "Sei Jarvis", &tools, None);
        assert_eq!(s["setup"]["model"], "models/gemini-3.8-live");
        assert_eq!(s["setup"]["generationConfig"]["responseModalities"][0], "AUDIO");
        assert_eq!(s["setup"]["generationConfig"]["speechConfig"]["voiceConfig"]["prebuiltVoiceConfig"]["voiceName"], VOICE);
        assert_eq!(s["setup"]["sessionResumption"], json!({}));
        assert!(s["setup"]["contextWindowCompression"]["slidingWindow"].is_object());
        let r = setup("m", "x", &tools, Some("H1"));
        assert_eq!(r["setup"]["sessionResumption"]["handle"], "H1");
    }

    #[test]
    fn audio_goes_out_as_little_endian_pcm_and_comes_back_the_same() {
        let a = audio(&[1, -2, 300]);
        assert_eq!(a["realtimeInput"]["audio"]["mimeType"], "audio/pcm;rate=16000");
        let msg = json!({ "serverContent": { "modelTurn": { "parts": [{ "inlineData": { "mimeType": "audio/pcm;rate=24000", "data": a["realtimeInput"]["audio"]["data"] } }] } } });
        assert_eq!(parse(&msg.to_string()).events, vec![Event::Audio(vec![1, -2, 300])]);
    }

    #[test]
    fn generation_end_comes_before_the_turn_end() {
        let p = parse(&json!({ "serverContent": { "generationComplete": true } }).to_string());
        assert_eq!(p.events, vec![Event::GenerationDone]);
    }

    #[test]
    fn reads_transcripts_interruptions_turn_end_tools_and_usage() {
        let m = json!({
            "serverContent": { "inputTranscription": { "text": "quanto fa" }, "outputTranscription": { "text": "Fa" }, "interrupted": true, "turnComplete": true },
            "toolCall": { "functionCalls": [{ "id": "c1", "name": "affida_a_jarvis", "args": { "compito": "mail di Dario" } }] },
            "usageMetadata": {
                "promptTokensDetails": [{ "modality": "AUDIO", "tokenCount": 100 }, { "modality": "TEXT", "tokenCount": 900 }],
                "responseTokensDetails": [{ "modality": "AUDIO", "tokenCount": 50 }],
                "thoughtsTokenCount": 10
            }
        });
        let p = parse(&m.to_string());
        assert_eq!(p.events, vec![
            Event::Heard("quanto fa".into()),
            Event::Said("Fa".into()),
            Event::Interrupted,
            Event::TurnComplete,
            Event::ToolCall { id: "c1".into(), name: "affida_a_jarvis".into(), args: json!({ "compito": "mail di Dario" }) },
            Event::Usage(Usage { in_audio: 100, in_text: 900, out_audio: 50, out_text: 10 }),
        ]);
        let u = Usage { in_audio: 1_000_000, in_text: 0, out_audio: 1_000_000, out_text: 0 };
        assert!((u.usd() - 15.0).abs() < 1e-9);
    }

    #[test]
    fn keeps_the_resumption_handle_only_when_the_session_can_resume() {
        let ok = json!({ "sessionResumptionUpdate": { "newHandle": "H2", "resumable": true } });
        assert_eq!(parse(&ok.to_string()).handle.as_deref(), Some("H2"));
        let no = json!({ "sessionResumptionUpdate": { "newHandle": "H3", "resumable": false } });
        assert_eq!(parse(&no.to_string()).handle, None);
        assert!(parse(&json!({ "goAway": { "timeLeft": "10s" } }).to_string()).go_away);
        assert!(parse(&json!({ "setupComplete": {} }).to_string()).setup_complete);
        assert_eq!(parse("non json"), Parsed::default());
    }
}
