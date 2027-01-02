//! Il lato WhatsApp delle chiamate: chi può chiamare Jarvis (solo i proprietari), chi Jarvis può chiamare (i
//! proprietari, e per conto loro i contatti di `voce.chiamabili`), rispondere, chiudere, e il filo fra la chiamata e
//! i turni di Jarvis (un compito affidato a voce entra come un messaggio del proprietario; la sua risposta torna alla
//! chiamata se è ancora aperta). L'esito di una chiamata per conto arriva al proprietario come messaggio.

use super::call::{self, Control, Direction};
use super::signals;
use crate::channel::Inbound;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use whatsapp_rust::async_channel;
use whatsapp_rust::voip::{CallEvent, CallHandle};
use whatsapp_rust::wacore::types::call::{CallAction, IncomingCall};
use whatsapp_rust::{Client, Jid};

pub struct VoiceConfig {
    pub key: String,
    pub model: String,
    /// come Jarvis chiama a voce il proprietario
    pub name: String,
    /// «whatsapp:+39…» e «whatsapp:<lid>»: gli unici a cui Jarvis risponde e che può chiamare
    pub owners: Vec<String>,
    /// dove sta il registro delle chiamate (`voce/chiamate.jsonl`)
    pub home: PathBuf,
    /// (nome, numero) dei contatti che Jarvis chiama per conto del proprietario: li sceglie lui, uno per uno
    pub callable: Vec<(String, String)>,
    /// la chat WhatsApp del proprietario, dove arriva l'esito delle chiamate per conto
    pub report_to: Option<String>,
    /// registra le chiamate in `voce/registrazioni/` (30 giorni); quella per conto arriva col suo esito
    pub record: bool,
}

pub struct Voice {
    cfg: VoiceConfig,
    inbox: Mutex<Option<UnboundedSender<Inbound>>>,
    db: Option<crate::store::Db>,
    /// The latest offers seen (call id, who opened the call): their later signals go to the registry
    offers: Mutex<VecDeque<(String, Jid)>>,
}

/// Una chiamata alla volta: la chat (senza dispositivo) serve a riconoscere le risposte dei turni nati da lei.
struct Active {
    call_id: String,
    chat: String,
    ctl: UnboundedSender<Control>,
}

static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);
static LINE_FREE_AT: AtomicI64 = AtomicI64::new(0);

pub fn line_busy() -> bool {
    ACTIVE.lock().unwrap().is_some()
}

pub fn line_free_at() -> i64 {
    LINE_FREE_AT.load(Ordering::SeqCst)
}

/// Per quanto Jarvis risponde a chi richiama dopo una chiamata per conto.
const CALLBACK_WINDOW_MS: i64 = 2 * 3600 * 1000;

/// Prefisso dell'id dei messaggi che una chiamata passa ai turni: la risposta di quei turni torna alla chiamata.
pub const MSG_PREFIX: &str = "chiamata:";

pub fn reply_ready(channel: &str, chat: &str, msg_id: Option<&str>, text: &str) {
    if channel != "whatsapp" || text.trim().is_empty() || !msg_id.is_some_and(|m| m.starts_with(MSG_PREFIX)) {
        return;
    }
    let a = ACTIVE.lock().unwrap();
    if let Some(a) = a.as_ref().filter(|a| crate::rules::norm(&a.chat) == crate::rules::norm(chat)) {
        let _ = a.ctl.send(Control::Reply(text.into()));
    }
}

/// I passi del turno di Jarvis nato da una chiamata aperta: la chiamata ne dice a voce uno ogni tanto.
pub fn progress_ready(channel: &str, chat: &str, msg_id: Option<&str>, steps: &[String]) {
    if channel != "whatsapp" || steps.is_empty() || !msg_id.is_some_and(|m| m.starts_with(MSG_PREFIX)) {
        return;
    }
    let a = ACTIVE.lock().unwrap();
    if let Some(a) = a.as_ref().filter(|a| crate::rules::norm(&a.chat) == crate::rules::norm(chat)) {
        let _ = a.ctl.send(Control::Progress(steps.to_vec()));
    }
}

impl Voice {
    pub fn new(cfg: VoiceConfig, db: Option<crate::store::Db>) -> Self {
        Self { cfg, inbox: Mutex::new(None), db, offers: Mutex::default() }
    }

    pub fn set_inbox(&self, tx: UnboundedSender<Inbound>) {
        *self.inbox.lock().unwrap() = Some(tx);
    }

    fn is_owner(&self, ids: &[&str]) -> bool {
        ids.iter().any(|id| !id.is_empty() && crate::rules::in_list(&self.cfg.owners, "whatsapp", id))
    }

    /// Il nome del contatto chiamabile per conto del proprietario, se lo è.
    fn callable_name(&self, id: &str) -> Option<String> {
        // il numero com'è scritto a mano («+39 347 …») contro l'id di WhatsApp (solo cifre); niente jolly
        let digits = |s: &str| crate::rules::norm(s).chars().filter(char::is_ascii_digit).collect::<String>();
        let want = digits(id);
        if want.is_empty() {
            return None;
        }
        self.cfg.callable.iter().find(|(_, n)| digits(n) == want).map(|(name, _)| name.clone())
    }

    /// Chi richiama entro `CALLBACK_WINDOW_MS` una chiamata per conto: il suo nome e il messaggio di allora, dalla coda
    /// (la riga `chiamata` resta col suo testo, e regge un riavvio del servizio).
    fn callback_for(&self, pn: &str) -> Option<(String, String)> {
        let callee = self.callable_name(pn)?;
        let digits = |s: &str| s.chars().filter(char::is_ascii_digit).collect::<String>();
        let since = chrono::Utc::now().timestamp_millis() - CALLBACK_WINDOW_MS;
        let db = self.db.as_ref()?;
        let rows: Vec<(String, String)> = {
            let c = db.lock().unwrap();
            let mut q = c.prepare("SELECT chat, text FROM outbox WHERE origin = 'chiamata' AND status = 'sent' AND created > ?1 ORDER BY id DESC").ok()?;
            q.query_map([since], |r| Ok((r.get(0)?, r.get(1)?))).ok()?.filter_map(Result::ok).collect()
        };
        let want = digits(pn);
        rows.into_iter().find(|(chat, text)| digits(crate::rules::norm(chat).as_str()) == want && !text.trim().is_empty()).map(|(_, text)| (callee, text))
    }

    fn note(&self, what: &str, detail: &str) {
        if let Some(db) = &self.db {
            crate::store::note(db, what, detail);
        }
    }

    /// Una riga nel registro delle chiamate: cosa è successo, quando, in quale chiamata. Niente numeri di telefono.
    fn logger(&self, call_id: &str) -> call::Log {
        let file = self.cfg.home.join("voce").join("chiamate.jsonl");
        let id = call_id.to_string();
        Box::new(move |kind: &str, data: Value| {
            let mut line = json!({ "t": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true), "chiamata": id, "evento": kind });
            if let (Some(l), Value::Object(d)) = (line.as_object_mut(), data) {
                l.extend(d);
            }
            if let Some(dir) = file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            // una riga in una sola scrittura: il ponte e la diagnostica scrivono insieme, e `writeln!` a pezzi le mescolava
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
                use std::io::Write;
                let _ = f.write_all(format!("{line}\n").as_bytes());
            }
        })
    }

    /// The registry line of an offer, or of a signal for an offer that is not an open call: when an answer fails, they
    /// say what was offered and who closed it.
    fn trace(&self, c: &IncomingCall, own: &[Jid]) {
        const KEPT: usize = 16;
        let id = c.action.call_id();
        let mut offers = self.offers.lock().unwrap();
        let creator = offers.iter().find(|(seen, _)| seen == id).map(|(_, creator)| creator.clone());
        if let CallAction::Offer { call_creator, caller_pn, .. } = &c.action {
            if creator.is_none() {
                offers.truncate(KEPT - 1);
                offers.push_front((id.into(), call_creator.clone()));
            }
            let owner = self.is_owner(&[c.from.user_base(), caller_pn.as_ref().map_or("", |j| j.user_base())]);
            self.logger(id)("offerta", signals::offer(c, owner, creator.is_some(), chrono::Utc::now().timestamp_millis()));
        } else if let Some(line) = creator.and_then(|creator| signals::signal(c, &creator, own)) {
            self.logger(id)("segnale", line);
        }
    }

    /// I segnali di chiamata da WhatsApp: un'offerta di un proprietario si accetta, le risposte e le chiusure
    /// dell'altro arrivano alla chiamata aperta. Chi non è proprietario squilla sul telefono di Jarvis come prima.
    pub async fn on_signal(self: Arc<Self>, client: Arc<Client>, c: IncomingCall) {
        let id = c.action.call_id().to_string();
        let ctl = ACTIVE.lock().unwrap().as_ref().filter(|a| a.call_id == id).map(|a| a.ctl.clone());
        if ctl.is_none() {
            let own: Vec<Jid> = [client.pn(), client.lid()].into_iter().flatten().collect();
            self.trace(&c, &own);
        }
        match &c.action {
            CallAction::Offer { caller_pn, is_video, group_jid, .. } => {
                if group_jid.is_some() {
                    self.note("chiamata_non_accettata", "partita da una chat di gruppo");
                    return;
                }
                if c.offline {
                    return;
                }
                let pn = caller_pn.as_ref().map(|j| j.user_base().to_string()).unwrap_or_default();
                // un contatto chiamato per conto che richiama (la chiamata persa da un numero che non conosce): Jarvis
                // risponde e porta lo stesso messaggio. Tutti gli altri non proprietari squillano come prima
                let dir = if self.is_owner(&[c.from.user_base(), &pn]) {
                    Direction::Incoming
                } else {
                    match self.callback_for(&pn) {
                        Some((callee, message)) => Direction::OnBehalf { callee, message, callback: true },
                        None => {
                            self.note("chiamata_non_accettata", "non proprietario");
                            return;
                        }
                    }
                };
                if ACTIVE.lock().unwrap().is_some() {
                    self.note("chiamata_non_accettata", "già in chiamata");
                    return;
                }
                let (peer_tx, peer_rx) = async_channel::bounded::<Vec<i16>>(32);
                let (mic_tx, mic_rx) = async_channel::bounded::<Vec<i16>>(3);
                let began = std::time::Instant::now();
                let answer = client.voip().accept(&c).audio(mic_rx, peer_tx).start().await;
                let ms = began.elapsed().as_millis() as u64;
                let handle = match answer {
                    Ok(h) => h,
                    Err(e) => {
                        let kind = signals::kind(&c);
                        eprintln!("voce: chiamata non accettata ({kind}, dopo {ms} ms): {e}");
                        self.logger(&id)("non_accettata", json!({ "tipo": kind, "ms": ms, "motivo": e.to_string() }));
                        self.note("chiamata_non_accettata", &format!("{e} ({kind}, dopo {ms} ms)"));
                        return;
                    }
                };
                self.logger(&id)("accettata", json!({ "tipo": signals::kind(&c), "ms": ms }));
                if *is_video {
                    self.note("chiamata_video_solo_voce", &id);
                }
                // la chat è quella dei messaggi del proprietario (…@lid), così il compito affidato finisce nella sua chat
                let chat = c.from.to_non_ad_string();
                let user = if pn.is_empty() { chat.clone() } else { format!("{pn}@s.whatsapp.net") };
                // il proprietario ha aggiunto Jarvis a una chiamata con altri (anche nata a due): la libreria mescola le voci
                let group = c.group.is_some();
                tokio::spawn(self.drive(client, handle, chat, user, dir, group, call::Io { from_peer: peer_rx, to_peer: mic_tx }));
            }
            CallAction::Accept { .. } => {
                if let Some(ctl) = ctl {
                    let _ = ctl.send(Control::Answered);
                }
            }
            // `busy` vuol dire che quel dispositivo non può: gli altri suoi squillano ancora
            CallAction::Reject { reason, .. } if reason.as_deref() != Some("busy") => {
                if let Some(ctl) = ctl {
                    let _ = ctl.send(Control::Ended("rifiutata".into()));
                }
            }
            CallAction::Terminate { .. } => {
                if let Some(ctl) = ctl {
                    let _ = ctl.send(Control::Ended("riattaccato".into()));
                }
            }
            _ => {}
        }
    }

    /// Jarvis chiama: torna l'id della chiamata appena il telefono dell'altro squilla. Un proprietario lo chiama per
    /// sé; un contatto di `voce.chiamabili` per conto del proprietario, col messaggio da portargli.
    pub async fn place(self: Arc<Self>, client: Arc<Client>, chat: &str, reason: &str) -> Result<String, String> {
        let jid: whatsapp_rust::Jid = crate::channels::whatsapp::to_jid(chat).parse().map_err(|e| format!("jid non valido: {e:?}"))?;
        let dir = if self.is_owner(&[jid.user_base()]) {
            Direction::Outgoing { reason: reason.into() }
        } else {
            let callee = self.callable_name(jid.user_base()).ok_or("Jarvis chiama solo i proprietari e i contatti di voce.chiamabili")?;
            if reason.trim().is_empty() {
                return Err(format!("manca il messaggio da portare a {callee}"));
            }
            Direction::OnBehalf { callee, message: reason.trim().into(), callback: false }
        };
        if ACTIVE.lock().unwrap().is_some() {
            return Err("già in chiamata".into());
        }
        let (peer_tx, peer_rx) = async_channel::bounded::<Vec<i16>>(32);
        let (mic_tx, mic_rx) = async_channel::bounded::<Vec<i16>>(3);
        let handle = client.voip().call(&jid).audio(mic_rx, peer_tx).start().await.map_err(|e| e.to_string())?;
        let id = handle.call_id().to_string();
        // la libreria chiama per @lid: è anche la chat dei messaggi del proprietario, dove finiscono i compiti affidati
        // (con il numero sarebbe una seconda chat in Topics). Chi scrive resta il numero, come nei messaggi veri.
        let chat = handle.peer_jid().to_non_ad_string();
        let user = if jid.is_lid() { jid.to_non_ad_string() } else { format!("{}@s.whatsapp.net", jid.user_base()) };
        tokio::spawn(self.drive(client, handle, chat, user, dir, false, call::Io { from_peer: peer_rx, to_peer: mic_tx }));
        Ok(id)
    }

    async fn drive(self: Arc<Self>, client: Arc<Client>, handle: CallHandle, chat: String, user: String, dir: Direction, group: bool, io: call::Io) {
        let id = handle.call_id().to_string();
        let (ctl_tx, ctl_rx) = unbounded_channel();
        *ACTIVE.lock().unwrap() = Some(Active { call_id: id.clone(), chat: chat.clone(), ctl: ctl_tx.clone() });
        let log = self.logger(&id);
        let verso = match dir {
            Direction::Incoming if group => "di gruppo",
            Direction::Incoming => "in arrivo",
            Direction::Outgoing { .. } => "in uscita",
            Direction::OnBehalf { callback: true, .. } => "richiamata per conto",
            Direction::OnBehalf { .. } => "per conto",
        };
        let on_behalf = match &dir {
            Direction::OnBehalf { callee, .. } => Some(callee.clone()),
            _ => None,
        };
        log("inizio", json!({ "verso": verso, "modello": self.cfg.model }));
        self.note("chiamata_iniziata", &format!("{verso} {id}"));
        eprintln!("voce: chiamata {verso} {id}");

        // la fine vista dalla libreria (relè caduto, audio chiuso) e la diagnostica del flusso
        let ended = {
            let (h, tx) = (handle.clone(), ctl_tx.clone());
            tokio::spawn(async move {
                h.wait_ended().await;
                let _ = tx.send(Control::Ended("audio finito".into()));
            })
        };
        let diag = {
            let (events, log) = (handle.take_events(), self.logger(&id));
            tokio::spawn(async move {
                let Some(mut events) = events else { return };
                let mut foreign = 0u32;
                while let Ok(e) = events.recv().await {
                    match e {
                        // pacchetti Opus che il ponte PCM non decodifica: se capitano, si sente a buchi (va aggiunto libopus)
                        CallEvent::ForeignAudio(_) => {
                            foreign += 1;
                            if foreign == 1 || foreign.is_power_of_two() {
                                log("opus_non_decodificato", json!({ "pacchetti": foreign }));
                            }
                        }
                        CallEvent::RelayAllocated => log("rele_pronto", json!({})),
                        // i rapporti RTCP arrivano più volte al secondo e non dicono niente su come va la chiamata
                        CallEvent::RtcpReceived { .. } => {}
                        other => log("evento_chiamata", json!({ "evento": format!("{other:?}").chars().take(200).collect::<String>() })),
                    }
                }
            })
        };

        let handoff: call::Handoff = {
            let (me, chat, user, id) = (Arc::clone(&self), chat.clone(), user.clone(), id.clone());
            let n = std::sync::atomic::AtomicU32::new(0);
            let allowed = on_behalf.is_none();
            Box::new(move |compito: &str| {
                if !allowed {
                    return Err("in una chiamata per conto non si affidano compiti".into());
                }
                let tx = me.inbox.lock().unwrap().clone().ok_or_else(|| "canale non avviato".to_string())?;
                let k = n.fetch_add(1, Ordering::SeqCst) + 1;
                let m = Inbound {
                    channel: "whatsapp".into(),
                    account: "default".into(),
                    chat: chat.clone(),
                    user: user.clone(),
                    user_name: Some(me.cfg.name.clone()),
                    chat_type: "dm",
                    text: format!("📞 (dalla telefonata con Jarvis) {compito}"),
                    msg_id: Some(format!("{MSG_PREFIX}{id}:{k}")),
                    ..Default::default()
                };
                crate::channel::pass(&tx, m);
                Ok(())
            })
        };
        // in gruppo ci sono persone che non sanno di Jarvis né della registrazione: non si registra
        let record = (self.cfg.record && !group).then(|| {
            let dir = self.cfg.home.join("voce").join("registrazioni");
            super::record::sweep(&dir, super::record::KEEP);
            let when = crate::fuso::Zone::Device.format(chrono::Utc::now(), "%Y%m%d-%H%M%S");
            let who = on_behalf.as_deref().map(|c| format!("-{}", c.to_lowercase().replace(|ch: char| !ch.is_alphanumeric(), "-"))).unwrap_or_default();
            dir.join(format!("{when}-{}{who}.wav", verso.replace(' ', "-")))
        });
        let voce = self.cfg.home.join("voce");
        let speed = std::fs::read_to_string(voce.join("velocita")).ok().and_then(|v| v.trim().parse::<f64>().ok()).map(super::natural::clamp_speed).unwrap_or(super::natural::DEFAULT_SPEED);
        let fillers = load_fillers(&voce, &self.cfg.key, &self.cfg.model);
        let stt_key = keychain("groq", "api-key");
        let call = call::Call { id: id.clone(), name: self.cfg.name.clone(), direction: dir, key: self.cfg.key.clone(), model: self.cfg.model.clone(), record, group, speed, fillers, stt_key };
        let mut out = match super::bridge::engine() {
            Some(url) => super::bridge::run(call, io, ctl_rx, handoff, log, &url).await,
            None => call::run(call, io, ctl_rx, handoff, log).await,
        };
        if (out.speed - speed).abs() > 0.001 && let Err(e) = std::fs::write(voce.join("velocita"), format!("{:.2}\n", out.speed)) {
            eprintln!("voce: velocità non salvata: {e}");
        }
        if let Some(wav) = out.recording.take() {
            out.recording = Some(super::record::compress(wav).await);
        }

        // chi chiude per primo lo dice all'altro; se ha riattaccato lui basta liberare l'audio
        if out.ours {
            if let Err(e) = client.voip().terminate(handle.call_id(), &handle.peer_jid(), handle.call_creator()).await {
                eprintln!("voce: chiusura non mandata: {e}");
            }
        }
        handle.hangup_local().await;
        ended.abort();
        diag.abort();
        *ACTIVE.lock().unwrap() = None;
        LINE_FREE_AT.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
        if let Some(callee) = &on_behalf {
            self.report(callee, &out);
        }
        let detail = format!(
            "{id} {}: {} s, {} turni, {} affidati, {:.4} $, registrazione {}",
            out.reason,
            out.talk_s,
            out.turns,
            out.handoffs,
            out.usd(),
            out.recording.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "nessuna".into())
        );
        self.note("chiamata_finita", &detail);
        eprintln!("voce: chiamata finita {detail}");
    }
}

/// Gli intercalari con la voce delle chiamate, uno per file in `voce/intercalari/<voce>/` (PCM a 16 kHz). Se mancano
/// si generano in sottofondo una volta per processo, per le chiamate dopo: questa parte senza.
/// Le ultime (da ACK_FROM) dicono che ci sta pensando: col cervello acceso l'attesa è certa, e un «Dunque…» non basta
/// («sarebbe figo che dicessi tipo ok, dammi un attimo», il proprietario nella prima chiamata col cervello, 13/11)
const FILLER_LINES: [&str; 7] = ["Un attimo…", "Allora…", "Vediamo…", "Dunque…", "Ok, dammi un attimo.", "Fammi vedere un secondo.", "Mmh, ci penso un attimo."];

pub fn load_fillers(voce: &std::path::Path, key: &str, model: &str) -> Vec<Vec<i16>> {
    static MAKING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let dir = voce.join("intercalari").join(super::gemini::VOICE);
    let have: Vec<Vec<i16>> = (0..FILLER_LINES.len())
        .filter_map(|i| std::fs::read(dir.join(format!("{i}.pcm"))).ok())
        .map(|b| b.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect())
        .collect();
    if have.len() < FILLER_LINES.len() && !MAKING.swap(true, Ordering::SeqCst) {
        let (dir, key, model) = (dir.clone(), key.to_string(), model.to_string());
        tokio::spawn(async move {
            let _ = std::fs::create_dir_all(&dir);
            for (i, line) in FILLER_LINES.iter().enumerate() {
                // quelli che ci sono restano: rigenerarli cambierebbe la voce di un intercalare già sentito
                if dir.join(format!("{i}.pcm")).exists() {
                    continue;
                }
                let Some(a) = super::gemini::say_once(&key, &model, line).await else {
                    eprintln!("voce: intercalare «{line}» non generato");
                    continue;
                };
                let pcm = trim_silence(super::pcm::Resampler::new().push(&a));
                // un intercalare lungo non è più un intercalare: Gemini ogni tanto aggiunge una frase
                // «Ok, dammi un attimo» detto con calma sta fra 1,6 e 2,3 s: per quelle il tetto è più largo
                let max_ms = if i >= super::call::ACK_FROM { 2600 } else { 1500 };
                if pcm.len() > 16 * max_ms || pcm.len() < 16000 / 5 {
                    eprintln!("voce: intercalare «{line}» scartato ({} ms)", pcm.len() / 16);
                    continue;
                }
                let _ = std::fs::write(dir.join(format!("{i}.pcm")), super::pcm::i16_to_le(&pcm));
            }
            MAKING.store(false, Ordering::SeqCst);
        });
    }
    have
}

fn trim_silence(mut pcm: Vec<i16>) -> Vec<i16> {
    let loud = |s: &i16| s.unsigned_abs() > 400;
    let end = pcm.iter().rposition(loud).map(|i| (i + 1600).min(pcm.len())).unwrap_or(0);
    pcm.truncate(end);
    let start = pcm.iter().position(loud).map(|i| i.saturating_sub(480)).unwrap_or(0);
    pcm.drain(..start);
    pcm
}

fn keychain(service: &str, account: &str) -> Option<String> {
    crate::secrets::lookup(service, account)
}

impl Voice {
    /// L'esito di una chiamata per conto, nella chat del proprietario: senza, non saprebbe com'è andata.
    fn report(&self, callee: &str, out: &call::Outcome) {
        let (Some(db), Some(chat)) = (&self.db, &self.cfg.report_to) else { return };
        let text = report_text(callee, out);
        // la registrazione va con l'esito: si ascolta dalla chat, senza cercarla sul Mac
        let media = out.recording.as_ref().and_then(|p| p.to_str());
        let m = crate::outbox::Message { channel: "whatsapp", chat, thread: None, text: &text, origin: "chiamata_esito", media };
        if crate::outbox::Outbox::writer(db.clone()).enqueue(m).is_none() {
            eprintln!("voce: esito della chiamata a {callee} non messo in coda");
        }
    }
}

fn report_text(callee: &str, out: &call::Outcome) -> String {
    if !out.answered {
        return format!("📞 Ho chiamato {callee} per te: {}.", if out.reason == "rifiutata" { "ha rifiutato la chiamata" } else { "non ha risposto" });
    }
    let mins = if out.talk_s < 60 { format!("{} s", out.talk_s) } else { format!("{} min", (out.talk_s + 30) / 60) };
    match (&out.report, out.heard.is_empty()) {
        // l'esito è la lettura di Gemini: accanto vanno le parole trascritte, che una lettura sbagliata non le copre
        (Some(r), true) => format!("📞 Ho sentito {callee} ({mins}). {r}"),
        (Some(r), false) => format!("📞 Ho sentito {callee} ({mins}). {r}\nHa detto (trascritto): «{}»", out.heard.chars().take(800).collect::<String>()),
        (None, false) => format!("📞 Ho sentito {callee} ({mins}), la chiamata è finita prima dei saluti. Ha detto: «{}»", out.heard.chars().take(800).collect::<String>()),
        (None, true) => format!("📞 Ho chiamato {callee}: ha risposto ma non ha detto niente ({mins})."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_reply_to_a_turn_born_in_the_call_goes_back_to_it() {
        let (tx, mut rx) = unbounded_channel();
        *ACTIVE.lock().unwrap() = Some(Active { call_id: "c1".into(), chat: "123@lid".into(), ctl: tx });
        reply_ready("whatsapp", "123@lid", Some("chiamata:c1:1"), "fatto");
        reply_ready("whatsapp", "123@lid", Some("3EB0AB"), "risposta a un messaggio scritto");
        reply_ready("whatsapp", "999@lid", Some("chiamata:c1:2"), "altra chat");
        reply_ready("discord", "123@lid", Some("chiamata:c1:3"), "altro canale");
        *ACTIVE.lock().unwrap() = None;
        assert!(matches!(rx.try_recv(), Ok(Control::Reply(t)) if t == "fatto"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn only_owners_can_call_and_be_called() {
        let v = Voice::new(
            VoiceConfig {
                key: String::new(),
                model: String::new(),
                name: "Owner".into(),
                owners: vec!["whatsapp:+39331".into(), "whatsapp:1234".into(), "discord:9".into()],
                home: PathBuf::new(),
                callable: vec![("Mamma".into(), "+39 347 000".into())],
                report_to: None,
                record: false,
            },
            None,
        );
        assert!(v.is_owner(&["1234", ""]));
        assert!(v.is_owner(&["555", "39331"]));
        assert!(!v.is_owner(&["555", "9"]));
        assert!(!v.is_owner(&["", ""]));
        // la mamma si chiama per conto, ma non è proprietaria: se chiama lei, Jarvis non risponde
        assert_eq!(v.callable_name("39347000").as_deref(), Some("Mamma"));
        assert!(!v.is_owner(&["39347000"]));
        assert_eq!(v.callable_name("39331"), None);
    }

    #[test]
    fn a_lost_answer_leaves_in_the_registry_the_offer_and_who_closed_it() {
        use whatsapp_rust::{NodeBuilder, Server, wacore::stanza::call::parse_call_stanza};
        let home = std::env::temp_dir().join(format!("voce-registro-{}", std::process::id()));
        let v = Voice::new(VoiceConfig { home: home.clone(), ..config(&[]) }, None);
        let (owner, own) = (Jid::new("100000000000001", Server::Lid), Jid::new("100000000000002", Server::Lid));
        let signal = |tag: &'static str, id: &str, from: &Jid| {
            let mut action = NodeBuilder::new(tag).attr("call-id", id).attr("call-creator", owner.clone());
            action = match tag {
                "offer" => action.attr("caller_pn", Jid::new("39331", Server::Pn)),
                _ => action.attr("reason", "unavailable"),
            };
            let node = NodeBuilder::new("call").attr("from", from.clone()).attr("id", "S").attr("t", "1798899000").children([action.build()]).build();
            v.trace(&parse_call_stanza(&node.as_node_ref()).unwrap().unwrap(), std::slice::from_ref(&own));
        };
        signal("offer", "C1", &owner);
        signal("reject", "C1", &own.with_device(5));
        signal("terminate", "MAI-VISTA", &owner);
        signal("offer", "C1", &owner);
        let text = std::fs::read_to_string(home.join("voce").join("chiamate.jsonl")).unwrap();
        let _ = std::fs::remove_dir_all(&home);
        let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        let events: Vec<&str> = lines.iter().map(|l| l["evento"].as_str().unwrap()).collect();
        assert_eq!(events, ["offerta", "segnale", "offerta"], "{text}");
        assert_eq!((&lines[0]["tipo"], &lines[0]["proprietario"], &lines[0]["ripetuta"]), (&json!("diretta"), &json!(true), &json!(false)));
        assert_eq!((&lines[1]["tipo"], &lines[1]["da"]), (&json!("reject"), &json!("un_nostro_dispositivo")));
        assert_eq!(lines[2]["ripetuta"], true);
        assert!(!text.contains("39331") && !text.contains("10000000000000"), "{text}");
    }

    fn config(callable: &[(&str, &str)]) -> VoiceConfig {
        VoiceConfig {
            key: String::new(),
            model: String::new(),
            name: "Owner".into(),
            owners: vec!["whatsapp:+39331".into()],
            home: PathBuf::new(),
            callable: callable.iter().map(|(n, k)| (n.to_string(), k.to_string())).collect(),
            report_to: None,
            record: false,
        }
    }

    #[test]
    fn whoever_jarvis_called_on_behalf_and_calls_back_within_two_hours_hears_the_same_message() {
        let db = crate::store::open(":memory:").unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        {
            let c = db.lock().unwrap();
            let row = "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', ?1, ?2, 'chiamata', 'sent', ?3, ?3)";
            c.execute(row, ("+39347000", "dille che le vuole bene", now - 60_000)).unwrap();
            c.execute(row, ("+39347111", "una chiamata di ieri", now - 3 * 3600 * 1000)).unwrap();
        }
        let v = Voice::new(config(&[("Mamma", "+39347000"), ("Zia", "+39347111")]), Some(db));
        assert_eq!(v.callback_for("39347000"), Some(("Mamma".into(), "dille che le vuole bene".into())));
        assert_eq!(v.callback_for("39347111"), None, "oltre le 2 ore non risponde più");
        assert_eq!(v.callback_for("39999"), None, "chi non è chiamabile non entra");
        assert_eq!(v.callback_for(""), None);
    }

    #[test]
    fn the_owner_hears_how_the_call_on_his_behalf_went() {
        let mut o = call::Outcome { answered: true, talk_s: 95, report: Some("Sta bene, ti aspetta a pranzo.".into()), ..Default::default() };
        assert_eq!(report_text("Mamma", &o), "📞 Ho sentito Mamma (2 min). Sta bene, ti aspetta a pranzo.");
        o.heard = "sto bene grazie".into();
        assert!(report_text("Mamma", &o).ends_with("Ha detto (trascritto): «sto bene grazie»"));
        o.report = None;
        assert!(report_text("Mamma", &o).contains("finita prima dei saluti") && report_text("Mamma", &o).contains("«sto bene grazie»"));
        let missed = call::Outcome { reason: "nessuna risposta".into(), ..Default::default() };
        assert!(report_text("Mamma", &missed).ends_with("non ha risposto."));
    }
}
