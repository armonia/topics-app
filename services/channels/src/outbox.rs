use crate::channel::{Channel, SendResult};
use crate::policy::{Verdict, decide};
use crate::store::{Db, note, now_ms};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{Mutex as AsyncMutex, Notify};

// Tentativi dopo il primo: un canale giù 45 minuti non perde niente (Hermes perdeva oltre i 2 minuti).
pub const BACKOFF_MS: [i64; 5] = [30_000, 120_000, 300_000, 900_000, 1_800_000];
// Finiti quelli (sei tentativi di fila), un errore che non è un rifiuto si ritenta ogni 30 minuti per un giorno,
// ma solo se il canale non consegna niente a nessuno: WhatsApp scollegato un'ora perdeva per sempre tutte le
// risposte di quell'ora. Se intanto gli altri messaggi partono, il guasto è di quel messaggio e diventa `failed`.
pub const LONG_RETRY_MS: i64 = 1_800_000;
pub const GIVE_UP_MS: i64 = 86_400_000;
// Un invio che non torna (connessione appesa, video da convertire) non ferma più tutta la coda.
const SEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);
const FILE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(900);
/// Un turno che manda qualcosa oltre questo tempo dal messaggio che l'ha aperto menziona chi l'ha chiesto (`ping_for`):
/// prima è la conversazione in corso, dopo chi ha chiesto può essersi allontanato.
pub const PING_AFTER_MS: i64 = 3 * 60_000;
/// A message still queued after this long is checked again before it goes out (`superseded`): the chat may have moved on.
pub const STALE_MS: i64 = 30 * 60_000;

/// A channel came back: its queued messages leave now instead of waiting for their retry time. The tick loop wakes
/// every few seconds, so they go out within that. Returns how many were released.
pub fn release_channel(db: &Db, channel: &str) -> usize {
    let now = now_ms();
    let n = db
        .lock()
        .unwrap()
        .execute("UPDATE outbox SET next_at = ?2 WHERE status = 'pending' AND next_at > ?2 AND (channel = ?1 OR channel LIKE ?1 || ':%')", (channel, now))
        .unwrap_or(0);
    if n > 0 {
        note(db, "ripartenza_coda", &format!("{channel} {n}"));
    }
    n
}

/// Like `release_channel`, but for the one account whose send key is `key`: a sibling account stays as it is.
pub fn release_key(db: &Db, key: &str) -> usize {
    let now = now_ms();
    let n = db.lock().unwrap().execute("UPDATE outbox SET next_at = ?2 WHERE status = 'pending' AND next_at > ?2 AND channel = ?1", (key, now)).unwrap_or(0);
    if n > 0 {
        note(db, "ripartenza_coda", &format!("{key} {n}"));
    }
    n
}

/// A system error line («❌ Non riesco a rispondere…»): worthless once the chat got a later answer.
fn is_system_error(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("❌ Non riesco a rispondere") || t.to_lowercase().contains("riprova tra qualche") || t.to_lowercase().contains("riprova fra qualche")
}

/// Origins of the lines the service writes on its own: the resume promises (`ripresa:`), the saturated-limit follow
/// (`segue:`), the quota notices (`quota:`) and «Topics non risponde» (`topics_muto:`).
const NOTICE_ORIGINS: [&str; 4] = ["ripresa:", "segue:", "quota:", "topics_muto:"];
/// The closing lines of a failed turn the service writes in place of the answer (turn.rs): origin `turno:` like an answer.
const FAILURE_LINES: [&str; 3] = ["❌ Il lavoro ci sta mettendo troppo", "❌ Il filtro del modello ha rifiutato", "❌ Non sono riuscito a rispondere"];

/// A line the service wrote on its own (a resume promise, a quota or outage notice, the closing «❌ Non riesco a rispondere»),
/// not an answer of the agent: it goes to `chat_log` as «Sistema», so the owner beat and the stalled-conversation measure
/// do not take it for an answer. 08/12, a client thread: the owner's message was followed only by «⏳ Riprendo da solo»
/// lines, the last line of the chat was ours and the beat never started (12 such silences in 7 days, 2346 minutes).
pub fn is_service_notice(origin: &str, text: &str) -> bool {
    if NOTICE_ORIGINS.iter().any(|p| origin.starts_with(p)) {
        return true;
    }
    // a late line in a group goes out tagging the owner («<@id> ❌ Non riesco…»): the tags in front are not the text
    let mut t = text.trim_start();
    while let Some(rest) = t.strip_prefix("<@").and_then(|r| r.split_once('>')).map(|(_, r)| r.trim_start()) {
        t = rest;
    }
    origin.starts_with("turno:")
        && ((t.starts_with('❌') && is_system_error(t))
            || FAILURE_LINES.iter().any(|l| t.starts_with(l))
            || t == crate::turn::stopped_text()
            || crate::engine::service_failure(t))
}

/// Who said a line we sent, for `chat_log`: «Sistema» for a notice of the service, «Jarvis» for the rest.
fn said_by(origin: &str, text: &str) -> &'static str {
    if is_service_notice(origin, text) { "Sistema" } else { "Jarvis" }
}

/// Il limite di un messaggio per canale: oltre, Telegram rifiuta (4096) e Discord spezza (2000).
fn limit_for(channel: &str) -> usize {
    match channel.split(':').next().unwrap_or(channel) {
        "telegram" => 4000,
        "discord" => 1900,
        _ => 60_000,
    }
}

/// A long text in pieces, cut on line breaks (or spaces, or hard when a line is longer than the limit). Every piece is a
/// row of the queue, so a retry does not resend the pieces already delivered. No line is dropped, and a code fence open at
/// a cut is closed at the end of the piece and reopened (same info string) at the start of the next one.
pub fn split_text(text: &str, max: usize) -> Vec<String> {
    const CLOSE: &str = "\n```";
    let len = |s: &str| s.chars().count();
    if len(text) <= max {
        return if text.is_empty() { vec![] } else { vec![text.to_string()] };
    }
    let mut out: Vec<String> = vec![];
    let mut cur = String::new();
    // the info string of the fence open at the end of `cur`, if any
    let mut open: Option<String> = None;
    let mut flush = |cur: &mut String, open: &Option<String>, out: &mut Vec<String>| {
        if open.is_some() {
            cur.push_str(CLOSE);
        }
        out.push(std::mem::take(cur));
    };
    for line in text.split('\n') {
        let mut line = line.to_string();
        loop {
            let reserve = if open.is_some() { CLOSE.len() } else { 0 };
            let sep = usize::from(!cur.is_empty());
            if len(&cur) + sep + len(&line) + reserve <= max {
                break;
            }
            let reopen = open.as_ref().map(|i| format!("```{i}"));
            let head = reopen.as_deref().map_or(0, |r| len(r) + 1);
            // a line that fits in a fresh piece: flush what we have and retry
            if !cur.is_empty() && cur != reopen.clone().unwrap_or_default() && head + len(&line) + reserve <= max {
                flush(&mut cur, &open, &mut out);
                cur = reopen.unwrap_or_default();
                continue;
            }
            // too long even alone: take as much as fits, preferring a space
            if !cur.is_empty() && cur != reopen.clone().unwrap_or_default() {
                flush(&mut cur, &open, &mut out);
                cur = reopen.clone().unwrap_or_default();
            }
            let sep = usize::from(!cur.is_empty());
            let room = max.saturating_sub(len(&cur) + sep + reserve).max(1);
            let limit = line.char_indices().nth(room).map_or(line.len(), |(i, _)| i);
            let cut = line[..limit].rfind(' ').filter(|&c| c > 0).unwrap_or(limit);
            if sep == 1 {
                cur.push('\n');
            }
            cur.push_str(&line[..cut]);
            line = line[cut..].trim_start().to_string();
            flush(&mut cur, &open, &mut out);
            cur = open.as_ref().map(|i| format!("```{i}")).unwrap_or_default();
        }
        if !cur.is_empty() {
            cur.push('\n');
        }
        cur.push_str(&line);
        if let Some(info) = line.trim_start().strip_prefix("```") {
            open = if open.is_some() { None } else { Some(info.trim().to_string()) };
        }
    }
    if !cur.is_empty() && cur != open.as_ref().map(|i| format!("```{i}")).unwrap_or_default() {
        out.push(cur);
    }
    out
}

/// Private-life terms the owner does not want to surface in group chats. They live in a file OUTSIDE the repo, named by
/// `JARVIS_PRIVATE_TERMS_FILE` (one term per line, `#` comments); without the file the filter is off.
fn private_terms() -> Vec<String> {
    let Ok(path) = crate::envvar::var("JARVIS_PRIVATE_TERMS_FILE") else { return Vec::new() };
    let Ok(raw) = std::fs::read_to_string(path) else { return Vec::new() };
    raw.lines().map(|l| l.trim().to_lowercase()).filter(|l| !l.is_empty() && !l.starts_with('#')).collect()
}

/// A text for a group chat that names one of the private terms (case-insensitive). Direct chats never match: the owner
/// talks about their own life there. Returns the term, for the log (never sent to the chat).
pub fn private_term_hit(db: &Db, channel: &str, chat: &str, text: &str) -> Option<String> {
    let low = text.to_lowercase();
    let hit = private_terms().into_iter().find(|t| low.contains(t.as_str()))?;
    crate::promises::is_group(db, channel, chat).then_some(hit)
}

/// Il destinatario ha la forma che il canale sa raggiungere. Per ora solo WhatsApp, dove un nome al posto del numero
/// non dà errore e resta appeso: chi scrive lo deve sapere subito (06/11, id 1222).
pub fn check_chat(channel: &str, chat: &str) -> Result<(), String> {
    match channel.split(':').next().unwrap_or(channel) {
        "whatsapp" => crate::channels::whatsapp::check_chat(chat),
        _ => Ok(()),
    }
}

/// Il titolo di un thread aperto da un messaggio: la sua prima riga, senza segni di formato, al più 80 caratteri.
pub fn headline(text: &str) -> String {
    // I tag (<@id>, <@!id>, <@&id>, <#id>) restano fuori: nel titolo diventerebbero un numero davanti al nome (15/11).
    let untagged = strip_tags(text);
    let line = untagged.lines().map(str::trim).find(|l| l.chars().any(char::is_alphanumeric)).unwrap_or("");
    let clean: String = line.chars().filter(|c| !matches!(c, '*' | '_' | '`' | '#' | '>' | '~' | '|')).collect();
    let clean = clean.trim_start_matches(|c: char| !c.is_alphanumeric()).split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = clean.as_str();
    if clean.chars().count() <= 80 {
        return clean.to_string();
    }
    let head: String = clean.chars().take(80).collect();
    let cut = head.rfind(char::is_whitespace).filter(|i| *i > 30).map_or(head.as_str(), |i| &head[..i]);
    format!("{}…", cut.trim_end())
}

fn strip_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let body = tail[1..].trim_start_matches(['@', '#', '!', '&']);
        let digits = body.len() - body.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        if digits > 0 && body[digits..].starts_with('>') {
            rest = &body[digits + 1..];
        } else {
            out.push('<');
            rest = &tail[1..];
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod headline_tags {
    #[test]
    fn a_tag_in_front_does_not_become_a_number_in_the_title() {
        assert_eq!(super::headline("<@100000000000000005> Console Google: non sei loggato"), "Console Google: non sei loggato");
        assert_eq!(super::headline("<@!1> e <#22> fatto"), "e fatto");
        assert_eq!(super::headline("a <b> c"), "a <b c");
    }
}

/// Toglie dalla coda un messaggio che non è partito (in attesa o fallito): `jarvis-channels revoke <id>`.
/// Uno partito non si tocca qui: per cancellarlo a tutti c'è `revoke <canale> <chat> <id del messaggio>`.
pub fn revoke_unsent(db: &Db, id: i64) -> Result<(), String> {
    let found = {
        let c = db.lock().unwrap();
        let done = c.execute("UPDATE outbox SET status = 'revocato', next_at = ?2 WHERE id = ?1 AND status IN ('pending', 'failed')", (id, now_ms())).unwrap();
        if done == 1 { None } else { Some(c.query_row("SELECT status FROM outbox WHERE id = ?1", [id], |r| r.get::<_, String>(0)).ok()) }
    };
    match found {
        None => {
            note(db, "revocato", &format!("coda:{id}"));
            Ok(())
        }
        // «sending»: il servizio lo sta mandando adesso, fra poco è in attesa o partito
        Some(Some(status)) => Err(format!("il messaggio {id} è «{status}»: si tolgono solo quelli in attesa o falliti")),
        Some(None) => Err(format!("il messaggio {id} non c'è")),
    }
}

/// Com'è andato l'aggiornamento del messaggio di avanzamento (`Outbox::progress_renewing`).
#[derive(Debug, PartialEq, Eq)]
pub enum Progressed {
    /// Il primo messaggio: è partito.
    Created(String),
    /// Il messaggio c'era e si è modificato.
    Kept(String),
    /// La modifica non è riuscita: il messaggio vecchio è stato tolto e ne è nato uno nuovo (l'handle è il nuovo).
    Renewed(String),
    /// Niente messaggio: la prima scrittura non è riuscita, o il vecchio è stato tolto e il nuovo non è partito
    /// (`removed`). Si riprova al giro dopo.
    Lost { removed: bool },
}

pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Com'è finito un invio: in coda, già in coda con la stessa chiave, o fermato (col motivo).
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Queued(i64),
    Duplicate,
    Refused(String),
}

pub struct Message<'a> {
    pub channel: &'a str,
    pub chat: &'a str,
    pub thread: Option<&'a str>,
    pub text: &'a str,
    pub origin: &'a str,
    // un file locale da mandare col testo come didascalia
    pub media: Option<&'a str>,
}

struct Row {
    id: i64,
    channel: String,
    chat: String,
    thread: Option<String>,
    text: String,
    attempts: i64,
    media: Option<String>,
    created: i64,
    origin: String,
    // l'ora per cui era fissato questo tentativo: meno l'attesa, è l'ora del tentativo prima
    next_at: i64,
}

/// Una richiesta di chiamata più vecchia di così non squilla più (vedi `send_one`). Se la linea era occupata, i 2
/// minuti si contano da quando si è liberata, ma mai oltre `CALL_QUEUE_MAX_MS` dalla richiesta.
pub const CALL_MAX_DELAY_MS: i64 = 120_000;
pub const CALL_QUEUE_MAX_MS: i64 = 35 * 60_000;
/// L'errore di una richiesta di chiamata in coda dietro una chiamata aperta: `jarvis-channels chiama` lo riconosce.
pub const CALL_WAITING: &str = "in attesa: linea occupata";

/// Quanto resta trattenuto al più ciò che un turno murato manda mentre lavora (vedi `enqueue_held`). Nei passaggi veri
/// del 13/11 il muro chiudeva il turno col `PER JARVIS:` da 2,5 a 5 s dopo il suo `jc s`: 10 s li prendono, e un muro
/// che lavora a lungo da solo non tiene la sua presa in carico oltre.
pub const HOLD_MAX_MS: i64 = 10_000;
/// La presa in carico del muro parte solo se il lavoro passato a Jarvis non ha detto niente in questo tempo.
pub const PRESA_AFTER_MS: i64 = 30_000;

pub struct Outbox {
    db: Db,
    channels: HashMap<String, Arc<dyn Channel>>,
    now: Clock,
    // un giro alla volta: due giri insieme manderebbero lo stesso messaggio due volte
    busy: AsyncMutex<()>,
    pub wake: Notify,
    // ombra: tutto come davvero, ma niente parte; serve a confrontarsi con OpenClaw sugli account veri
    pub shadow: AtomicBool,
    // il servizio si ferma: il giro finisce la riga che sta mandando e non ne prende altre
    stopping: AtomicBool,
    /// La linea telefonica: (c'è una chiamata aperta, quando si è chiusa l'ultima in ms). Nel servizio è quella vera
    /// di `voice`; i test la sostituiscono.
    pub line: Box<dyn Fn() -> (bool, i64) + Send + Sync>,
    /// The owner's private chat (channel, chat): superseded messages of a group go there in one line.
    pub owner_dm: std::sync::Mutex<Option<(String, String)>>,
    /// The primary lease (primary_lease.rs), set only when it is configured and this machine opens the channels:
    /// a row leaves only after a read of the lease confirms that this machine holds it.
    pub lease: std::sync::OnceLock<Arc<crate::primary_lease::Reader>>,
    /// The lines kept for the retrospectives (retro/diary.rs), set only when the feature is on.
    pub diary: std::sync::OnceLock<crate::retro::diary::Diary>,
    // the refusal last written in the notes: one line per change, not one per row and tick
    lease_refused: std::sync::Mutex<Option<String>>,
}

/// L'id di consegna di una riga della coda: lo stesso a ogni tentativo, anche dopo un crash. Il canale che lo sa usare
/// (il `nonce` di Discord, il message id di WhatsApp) scarta da sé il secondo invio di un messaggio già arrivato.
/// Corto (al più 20 caratteri: il nonce di Discord ne ammette 25, e un pezzo aggiunge il suo numero).
pub fn delivery_id(id: i64, created: i64) -> String {
    format!("jc{id:x}t{created:x}")
}

impl Outbox {
    pub fn new(db: Db, channels: HashMap<String, Arc<dyn Channel>>, now: Option<Clock>) -> Self {
        let now = now.unwrap_or_else(|| Arc::new(now_ms));
        // un invio interrotto da un crash può essere arrivato o no: si rimanda, meglio un doppione che un buco
        db.lock().unwrap().execute("UPDATE outbox SET status = 'pending', next_at = ?1 WHERE status = 'sending'", [now()]).unwrap();
        // un avanzamento («⏳ Al lavoro…») del processo di prima non lo chiude più nessuno: il turno ripreso ne scrive uno
        // suo, e quello vecchio restava «in corso» per sempre nella chat. Si toglie come una revoca
        db.lock().unwrap().execute("UPDATE outbox SET origin = 'revoca', status = 'pending', text = remote_id, next_at = ?1 WHERE status = 'avanzamento' AND remote_id IS NOT NULL", [now()]).unwrap();
        // la riga «streaming» dello stesso avanzamento: il turno ripreso non la conosce e restava «non consegnata» per
        // sempre (10/11, sei righe nel conto di `solido`). Il messaggio è appena stato revocato sopra, quindi lo è anche lei
        db.lock().unwrap().execute("UPDATE outbox SET status = 'revocato', error = 'riavvio: streaming del processo di prima' WHERE status = 'streaming'", []).unwrap();
        Self::writer_with(db, channels, now)
    }

    /// Solo scrittura, per `jarvis-channels send` mentre il processo gira: non tocca gli invii in corso.
    pub fn writer(db: Db) -> Self {
        Self::writer_with(db, HashMap::new(), Arc::new(now_ms))
    }

    fn writer_with(db: Db, channels: HashMap<String, Arc<dyn Channel>>, now: Clock) -> Self {
        let line = Box::new(|| (crate::voice::line_busy(), crate::voice::line_free_at()));
        Self { db, channels, now, busy: AsyncMutex::new(()), wake: Notify::new(), shadow: AtomicBool::new(false), stopping: AtomicBool::new(false), line, owner_dm: Default::default(), lease: Default::default(), diary: Default::default(), lease_refused: Default::default() }
    }

    /// Passa dalle regole d'uscita e scrive su disco. Ritorna l'id, o None se il messaggio è annullato.
    /// Un segnale di lavoro (reazione, «sta scrivendo…») sul canale vivo; senza canale (scrittori da riga di comando) niente.
    pub fn show_activity(&self, channel: &str, chat: &str, thread: Option<&str>, msg_id: Option<&str>, s: crate::channel::Activity) {
        if self.shadow.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let Some(ch) = self.channels.get(channel).cloned() else { return };
        let (chat, thread, msg_id) = (chat.to_string(), thread.map(str::to_string), msg_id.map(str::to_string));
        tokio::spawn(async move { ch.show_activity(&chat, thread.as_deref(), msg_id.as_deref(), s).await });
    }

    /// Cosa sa fare il canale: chi decide guarda questo, non il nome. Senza canale (o in ombra) niente.
    pub fn capabilities(&self, channel: &str) -> crate::channel::Capabilities {
        if self.shadow.load(Ordering::SeqCst) {
            return Default::default();
        }
        self.channels.get(channel).map(|c| c.capabilities()).unwrap_or_default()
    }

    /// L'avanzamento sul canale vivo; in ombra o senza canale niente. Il messaggio nuovo lascia una riga `avanzamento` finché
    /// non si chiude: se il servizio muore prima, il servizio nuovo lo toglie (vedi `new`).
    pub async fn progress(&self, channel: &str, chat: &str, thread: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
        if self.shadow.load(Ordering::SeqCst) {
            return None;
        }
        let h = self.channels.get(channel)?.progress(chat, thread, handle, text).await;
        if let (None, Some(new)) = (handle, &h) {
            let now = (self.now)();
            self.exec(
                "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created, remote_id) VALUES (?1, ?2, ?3, '', 'avanzamento', 'avanzamento', ?4, ?4, ?5)",
                (channel, chat, thread, now, new),
            );
        }
        h
    }

    /// Come `progress`, ma un messaggio che la piattaforma non lascia più modificare non ferma l'avanzamento: WhatsApp
    /// accetta la modifica solo nei primi 15 minuti, e un turno più lungo restava fermo in silenzio sull'ultimo passo, cioè
    /// diceva una cosa falsa. Se la modifica non riesce si toglie il messaggio vecchio e se ne scrive uno nuovo col testo
    /// di ora. Vale per ogni canale, qualunque sia il suo limite (Telegram modifica per 48 ore).
    pub async fn progress_renewing(&self, channel: &str, chat: &str, thread: Option<&str>, handle: Option<&str>, text: &str) -> Progressed {
        if let Some(h) = self.progress(channel, chat, thread, handle, text).await {
            return if handle.is_some() { Progressed::Kept(h) } else { Progressed::Created(h) };
        }
        let Some(old) = handle else { return Progressed::Lost { removed: false } };
        self.progress_end(channel, chat, thread, old).await;
        match self.progress(channel, chat, thread, None, text).await {
            Some(h) => Progressed::Renewed(h),
            None => Progressed::Lost { removed: true },
        }
    }

    pub async fn progress_end(&self, channel: &str, chat: &str, thread: Option<&str>, handle: &str) {
        if let Some(ch) = self.channels.get(channel) {
            ch.progress_end(chat, thread, handle).await;
        }
        self.progress_closed(channel, handle);
    }

    /// L'avanzamento è chiuso (tolto, o diventato la risposta): niente da togliere a un riavvio.
    fn progress_closed(&self, channel: &str, handle: &str) {
        self.exec("DELETE FROM outbox WHERE status = 'avanzamento' AND channel = ?1 AND remote_id = ?2", (channel, handle));
    }

    /// Il primo messaggio di una risposta in streaming è partito: la riga nasce subito, perché le ricevute di consegna
    /// e lettura arrivano mentre la risposta cresce, molto prima della fine del turno.
    pub fn stream_open(&self, m: Message, remote_id: &str) {
        let now = (self.now)();
        self.exec(
            "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created, sent_at, remote_id) VALUES (?1, ?2, ?3, '', ?4, 'streaming', ?5, ?5, ?5, ?6)",
            (m.channel, m.chat, m.thread, m.origin, now, remote_id),
        );
    }

    /// La risposta in streaming è diventata il messaggio finale: la riga resta come ogni invio (origine `turno:<id>`,
    /// testo vuoto). Senza riga aperta prima, la crea ora.
    ///
    /// Il testo finale (`m.text`) passa da promesse e registro della chat come ogni invio riuscito (`tick`): fino al 02/12
    /// la risposta in streaming non entrava in `chat_log` né nel registro delle promesse, e il turno dopo non sapeva cosa
    /// avevamo risposto (5 conversazioni su 6 date per «senza risposta» avevano risposto in streaming).
    pub fn record_streamed(&self, m: Message, remote_id: Option<&str>) {
        // il messaggio di avanzamento è diventato la risposta: a un riavvio non va tolto
        if let Some(h) = remote_id {
            self.progress_closed(m.channel, h);
        }
        if !m.text.trim().is_empty() {
            let now = (self.now)();
            crate::promises::record_sent(&self.db, m.channel, m.chat, m.thread, m.text, m.origin, now, now);
            crate::store::chat_said(&self.db, m.channel, m.chat, m.thread, said_by(m.origin, m.text), m.text);
            if let Some(d) = self.diary.get() {
                d.said(m.channel, m.chat, m.thread, m.origin, m.text, is_service_notice(m.origin, m.text));
            }
        }
        let c = self.db.lock().unwrap();
        let done = c.execute("UPDATE outbox SET status = 'sent' WHERE origin = ?1 AND channel = ?2 AND chat = ?3 AND status = 'streaming'", (m.origin, m.channel, m.chat)).unwrap();
        if done == 0 {
            let now = (self.now)();
            c.execute(
                "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created, sent_at, remote_id) VALUES (?1, ?2, ?3, '', ?4, 'sent', ?5, ?5, ?5, ?6)",
                (m.channel, m.chat, m.thread, m.origin, now, remote_id),
            )
            .unwrap();
        }
    }

    /// Il messaggio in streaming è stato tolto (la risposta parte come messaggio nuovo, o il turno è finito male).
    pub fn stream_dropped(&self, origin: &str, channel: &str, chat: &str) {
        self.exec("UPDATE outbox SET status = 'revocato' WHERE origin = ?1 AND channel = ?2 AND chat = ?3 AND status = 'streaming'", (origin, channel, chat));
    }

    /// Come `enqueue`, ma una riga con la stessa origine già in coda (in attesa, partita o fallita) vince: chi accoda e
    /// poi segna «fatto» con due scritture (le righe dei lavori in background) non manda il doppione se un riavvio cade
    /// fra le due.
    pub fn enqueue_once(&self, m: Message) -> Option<i64> {
        let there = self.db.lock().unwrap().query_row("SELECT 1 FROM outbox WHERE origin = ?1 AND status <> 'revocato' LIMIT 1", [m.origin], |_| Ok(())).is_ok();
        if there {
            note(&self.db, "gia_in_coda", m.origin);
            return None;
        }
        self.enqueue(m)
    }

    pub fn enqueue(&self, m: Message) -> Option<i64> {
        self.enqueue_with(m, None, false)
    }

    /// Come `enqueue`, ma la riga resta trattenuta (`trattenuto`): non parte finché `release_held` o `hold_for_handoff` non
    /// decidono, o al più `HOLD_MAX_MS` dopo. Per ciò che un turno murato manda con `jc s` mentre lavora: se il turno passa
    /// la richiesta a Jarvis (`PER JARVIS:`), nel gruppo deve partire una risposta sola, quella di chi la esegue.
    pub fn enqueue_held(&self, m: Message) -> Option<i64> {
        self.enqueue_with(m, None, true)
    }

    /// Il turno murato si è chiuso senza passare niente a Jarvis: ciò che aveva mandato parte, nell'ordine in cui l'aveva scritto.
    pub fn release_held(&self, origin: &str) {
        let now = (self.now)();
        self.exec("UPDATE outbox SET status = 'pending', next_at = ?2 WHERE origin = ?1 AND status = 'trattenuto'", (origin, now));
        self.wake.notify_one();
    }

    /// Il turno murato ha passato la richiesta a Jarvis: risponde lui, nel gruppo. Ciò che il muro aveva scritto non parte,
    /// tranne l'ultimo messaggio, tenuto come presa in carico (`presa`): parte solo se in `PRESA_AFTER_MS` nella chat non
    /// parte nient'altro (il lavoro di Jarvis è lungo), e lo toglie il primo messaggio nuovo di quella chat. Il 13/11 nel
    /// gruppo di un cliente il muro rispondeva nel merito e poi Jarvis rispondeva di nuovo: 9 messaggi in 4 minuti.
    pub fn hold_for_handoff(&self, origin: &str) -> usize {
        let now = (self.now)();
        let c = self.db.lock().unwrap();
        let last: Option<i64> = c.query_row("SELECT MAX(created) FROM outbox WHERE origin = ?1 AND status = 'trattenuto'", [origin], |r| r.get(0)).ok().flatten();
        let Some(last) = last else { return 0 };
        let dropped = c
            .execute("UPDATE outbox SET status = 'revocato', error = 'passato a Jarvis' WHERE origin = ?1 AND status = 'trattenuto' AND created < ?2", (origin, last))
            .unwrap_or(0);
        let _ = c.execute("UPDATE outbox SET status = 'presa', next_at = ?3 WHERE origin = ?1 AND status = 'trattenuto' AND created = ?2", (origin, last, now + PRESA_AFTER_MS));
        dropped
    }

    /// I trattenuti di un turno murato che lavora da più di `HOLD_MAX_MS` (o che un riavvio ha lasciato senza decisione)
    /// partono: chi scrive non resta senza una riga. Una presa in carico dovuta parte, una per chat, e le altre della stessa
    /// chat si tolgono.
    fn release_due(&self, now: i64) {
        let c = self.db.lock().unwrap();
        let _ = c.execute("UPDATE outbox SET status = 'pending', next_at = ?1 WHERE status = 'trattenuto' AND created <= ?2", (now, now - HOLD_MAX_MS));
        let due: Vec<(i64, String, String)> = c
            .prepare("SELECT MIN(id), channel, chat FROM outbox WHERE status = 'presa' AND next_at <= ?1 GROUP BY channel, chat")
            .and_then(|mut q| q.query_map([now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map(|m| m.flatten().collect()))
            .unwrap_or_default();
        for (id, channel, chat) in due {
            let origin: String = c.query_row("SELECT origin FROM outbox WHERE id = ?1", [id], |r| r.get(0)).unwrap_or_default();
            let created: i64 = c.query_row("SELECT created FROM outbox WHERE id = ?1", [id], |r| r.get(0)).unwrap_or(0);
            let _ = c.execute("UPDATE outbox SET status = 'pending', next_at = ?2 WHERE status = 'presa' AND origin = ?1 AND created = ?3", (&origin, now, created));
            let _ = c.execute(
                "UPDATE outbox SET status = 'revocato', error = 'presa già data' WHERE status = 'presa' AND channel = ?1 AND chat = ?2",
                (&channel, &chat),
            );
        }
    }

    /// Come `enqueue`, una volta per chiave: la chiave si scrive nella stessa transazione delle righe. Per chi accoda e
    /// poi chiude il suo lavoro con un'altra scrittura (la risposta di un turno, l'uscita di un cron): un riavvio fra le
    /// due rifà la chiusura, e la risposta già in coda partiva una seconda volta (09/11, revisione).
    pub fn enqueue_keyed(&self, m: Message, key: &str) -> Option<i64> {
        self.enqueue_with(m, Some(key), false)
    }

    /// La chiave è già stata accodata.
    pub fn keyed_done(&self, key: &str) -> bool {
        self.db.lock().unwrap().query_row("SELECT 1 FROM outbox_once WHERE key = ?1", [key], |_| Ok(())).is_ok()
    }

    fn enqueue_with(&self, m: Message, once: Option<&str>, held: bool) -> Option<i64> {
        match self.enqueue_outcome(m, once, held) {
            Outcome::Queued(id) => Some(id),
            Outcome::Duplicate | Outcome::Refused(_) => None,
        }
    }

    /// Come `enqueue_keyed`, ma dice perché non è entrato niente: chi chiama da fuori (`send-to`) distingue il doppione
    /// (già in coda, va bene) dal rifiuto delle regole d'uscita (non è partito, deve saperlo).
    pub fn enqueue_checked(&self, m: Message, key: Option<&str>) -> Outcome {
        self.enqueue_outcome(m, key, false)
    }

    fn enqueue_outcome(&self, m: Message, once: Option<&str>, held: bool) -> Outcome {
        if let Some(k) = once.filter(|k| self.keyed_done(k)) {
            note(&self.db, "gia_in_coda", k);
            return Outcome::Duplicate;
        }
        // una riga `MEDIA:<file>` nel testo è l'allegato (il testo finale di un turno la porta come negli invii): senza, il
        // percorso del Mac partiva come parole (17/11, outbox 8422). Chi ha già un file suo non la cerca
        // da un turno murato no: il percorso lo sceglie l'ospite (vedi `turn::origin_walled`)
        let (body, found) = if m.media.is_none() && !crate::turn::origin_walled(&self.db, m.origin) { crate::media::deliver_media_lines(m.text) } else { (m.text.to_string(), None) };
        let media: Option<String> = m.media.map(str::to_string).or(found);
        let m = Message { text: &body, media: media.as_deref(), ..m };
        // un file senza didascalia passa: le regole d'uscita guardano il testo, e qui non ce n'è
        let verdict = if m.media.is_some() && m.text.trim().is_empty() { Verdict::Pass(String::new()) } else { decide(m.text) };
        let text = match verdict {
            // la didascalia fermata non ferma il file
            Verdict::Cancel(why) if m.media.is_some() => {
                note(&self.db, &format!("didascalia_tolta:{why}"), &format!("{} {}", m.origin, m.text));
                String::new()
            }
            Verdict::Cancel(why) => {
                note(&self.db, &format!("annullato:{why}"), &format!("{} {}", m.origin, m.text));
                return Outcome::Refused(format!("le regole d'uscita l'hanno fermato ({why})"));
            }
            Verdict::Change(t) => {
                note(&self.db, "cambiato", &format!("{} {}", m.origin, m.text));
                t
            }
            Verdict::Pass(t) => t,
        };
        if let Some(term) = private_term_hit(&self.db, m.channel, m.chat, &text) {
            note(&self.db, "termine_privato", &format!("{} {}", m.origin, term.chars().count()));
            return Outcome::Refused("il testo nomina la vita privata del proprietario: riscrivilo senza quei riferimenti".to_string());
        }
        let now = (self.now)();
        // un destinatario che il canale non sa raggiungere non entra in coda: resta come riga fallita, così health
        // la vede anche quando chi ha scritto non può saperlo (un cron, un lavoro); la riga di comando lo dice prima
        if let Err(why) = check_chat(m.channel, m.chat) {
            self.exec(
                "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created, error, media) VALUES (?1, ?2, ?3, ?4, ?5, 'failed', ?6, ?6, ?7, ?8)",
                (m.channel, m.chat, m.thread, &text, m.origin, now, &why, m.media),
            );
            if let Some(k) = once {
                self.exec("INSERT OR IGNORE INTO outbox_once (key, t) VALUES (?1, ?2)", (k, now));
            }
            note(&self.db, "consegna_fallita", &format!("{}:{} {why}", m.channel, m.chat));
            return Outcome::Refused(why);
        }
        // un discorso nuovo in un canale di un server apre un thread suo (threads.rs): tutte le parti nello stesso
        let mut rerouted = None;
        let opened = match self.thread_for(&m, &text, &mut rerouted) {
            Ok(t) => t,
            Err(why) => {
                note(&self.db, "riepilogo_da_dividere", &format!("{} {}:{}", m.origin, m.channel, m.chat));
                return Outcome::Refused(why);
            }
        };
        let thread = opened.as_deref().or(m.thread);
        // dopo il thread: la menzione non entra nel suo titolo
        let text = if m.channel.starts_with("discord") && !m.chat.starts_with("user:") { crate::tags::tag_named(&self.db, m.channel, m.chat, &text) } else { text };
        // the first message of a thread opened on someone's message tags them even when they are the owner: the
        // thread does not notify, and on 05/12 the owner did not see three answers sitting outside the channel
        let first_on_anchor = thread.filter(|t| crate::threads::anchor(t).is_some()).is_some_and(|t| {
            !self.db.lock().unwrap().query_row("SELECT EXISTS (SELECT 1 FROM outbox WHERE thread = ?1)", [t], |r| r.get::<_, bool>(0)).unwrap_or(true)
        });
        let text = match self.ping_for(&m, &text, now, first_on_anchor || rerouted.is_some()) {
            Some(p) => format!("{p} {text}"),
            None => text,
        };
        // la didascalia di un file resta intera col file; un testo lungo va in più righe
        let parts = if m.media.is_some() { vec![text] } else { split_text(&text, limit_for(m.channel)) };
        let id = {
            let c = self.db.lock().unwrap();
            // le parti e la chiave insieme: un crash in mezzo non lascia né mezzo messaggio né un messaggio senza chiave
            let tx = c.unchecked_transaction().unwrap();
            let mut first = None;
            let status = if held { "trattenuto" } else { "pending" };
            // un messaggio che parte davvero rende inutile la presa in carico che aspetta in quella chat (vedi `hold_for_handoff`)
            if !held {
                tx.execute("UPDATE outbox SET status = 'revocato', error = 'arrivato altro' WHERE status = 'presa' AND channel = ?1 AND chat = ?2", (m.channel, m.chat)).unwrap();
            }
            for p in &parts {
                tx.execute(
                    "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created, media) VALUES (?1, ?2, ?3, ?4, ?5, ?8, ?6, ?6, ?7)",
                    (m.channel, m.chat, thread, p, m.origin, now, m.media, status),
                )
                .unwrap();
                first.get_or_insert(tx.last_insert_rowid());
            }
            // delivery empties the text: what an agent sent is kept here for the round of a joined question (`turn::joined_sends`)
            if let Some(n) = first.filter(|_| (m.origin.starts_with("invio:") || m.origin.starts_with("manda:")) && !m.text.is_empty()) {
                tx.execute("INSERT INTO log (t, what, detail) VALUES (?1, 'invio_testo', ?2)", (now, format!("outbox:{n} {}", m.text))).unwrap();
            }
            if let Some(k) = once {
                tx.execute("INSERT OR IGNORE INTO outbox_once (key, t) VALUES (?1, ?2)", (k, now)).unwrap();
            }
            let id = first.unwrap_or_else(|| tx.last_insert_rowid());
            tx.commit().unwrap();
            id
        };
        // scrivere a «user:<id>» è invitare quella persona a rispondere: il suo privato entra (04/11)
        // un `invia` del turno di un ospite che lo invita in privato conta subito, a metà turno: il testo si svuota alla consegna
        if let Some(turn) = m.origin.strip_prefix("invio:").and_then(|t| t.parse::<i64>().ok()) {
            crate::turn::invite_from_text(&self.db, turn, m.text);
            crate::launch::note_announced_eta(&self.db, turn, m.text, (self.now)());
        }
        crate::launch::note_delivery_time(&self.db, &m, (self.now)());
        if let Some(u) = m.chat.strip_prefix("user:") {
            crate::store::invite(&self.db, m.channel, u);
        }
        // the one-line pointer in the main channel, once per turn: the thread does not show there on its own (card 5e7af567)
        if let (Some(title), Some(thread), Some(turn)) = (rerouted, opened.as_deref(), m.origin.split(':').nth(1)) {
            let link = crate::threads::link_of(&self.db, thread).map(|l| format!(" {l}")).unwrap_or_default();
            let line = format!("↪️ Ti rispondo nel thread «{title}»{link}");
            let key = format!("rimando:{turn}:{thread}");
            self.enqueue_with(Message { channel: m.channel, chat: m.chat, thread: None, text: &line, origin: &format!("rimando:{turn}"), media: None }, Some(&key), held);
        }
        if !held {
            self.wake.notify_one();
        }
        Outcome::Queued(id)
    }

    /// La menzione di chi aspetta questo messaggio su Discord, perché gli arrivi la notifica: senza, in un canale di un server
    /// non suona niente (11/11: in quattro giorni 50 esiti su 174 partiti senza, e il proprietario non sapeva che i lavori erano
    /// finiti). Dal 16/11 sempre, non più solo dopo `PING_AFTER_MS` («dovrebbe taggare sempre le persone a cui si
    /// riferisce», il proprietario, dopo la risposta a un ospite partita senza tag): l'esito di un lavoro, ciò che un turno manda nella
    /// sua chat. Mai sugli avanzamenti (suonerebbero ogni quarto d'ora), mai nei privati (suonano già), mai se il testo
    /// menziona già chi ha chiesto, mai senza un mittente vero (cron, script). il proprietario resta alla regola di prima (solo dopo
    /// `PING_AFTER_MS`): nei suoi thread risponde dal vivo. Dal 20/11 `status_dots::needs_reply` non legge più il suo tag
    /// come richiesta (il pallino 🟢 vuole una domanda o una formula di richiesta), quindi il tag non tiene acceso il thread.
    fn ping_for(&self, m: &Message, text: &str, now: i64, moved: bool) -> Option<String> {
        if !m.channel.starts_with("discord") || m.chat.starts_with("user:") || text.trim().is_empty() {
            return None;
        }
        let mut it = m.origin.split(':');
        let (kind, id) = (it.next()?, it.next()?.parse::<i64>().ok()?);
        let c = self.db.lock().unwrap();
        let row = |r: &rusqlite::Row| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?));
        let (chat, chat_type, meta, since): (String, String, Option<String>, i64) = match kind {
            // «bg:<lavoro>:<segno>»: i segni numerici sono gli avanzamenti (15, 45, 90 minuti), gli altri esito, guasto, perso
            "bg" if it.next().is_some_and(|mark| !mark.chars().all(|c| c.is_ascii_digit())) => {
                c.query_row("SELECT chat, chat_type, meta, 0 FROM bg_jobs WHERE id = ?1", [id], row).ok()?
            }
            "turno" | "invio" | "manda" => c.query_row("SELECT chat, chat_type, meta, created FROM turns WHERE id = ?1", [id], row).ok()?,
            _ => return None,
        };
        // chi ha chiesto in una chat non si menziona in un'altra (un turno che scrive a un altro gruppo per conto suo)
        if chat != m.chat || chat_type == "dm" {
            return None;
        }
        let meta: serde_json::Value = serde_json::from_str(meta.as_deref()?).ok()?;
        if meta["owner"].as_bool().unwrap_or(false) && !moved && (now - since < PING_AFTER_MS || text.contains("<@")) {
            return None;
        }
        let who = meta["sender_id"].as_str().or(meta["mittente"].as_str())?;
        // un nostro bot (Visione che passa un lavoro: è l'unico turno a risposta singola) non si tagga, lo sveglierebbe di nuovo
        let ours = meta["single_reply"].as_bool().unwrap_or(false) || crate::route::OURS.of(m.channel.split(':').next().unwrap_or("discord")).iter().any(|i| i.id == who);
        let tagged = text.contains(&format!("<@{who}>")) || text.contains(&format!("<@!{who}>"));
        (!who.is_empty() && who.chars().all(|c| c.is_ascii_digit()) && !ours && !tagged).then(|| format!("<@{who}>"))
    }

    /// The thread of this message, if it goes into one. A reply to someone who wrote in the main channel of a server
    /// STAYS in the channel (the owner, 22/12: "you are opening threads everywhere"; it replaces the rule of 04/11,
    /// where every such reply opened a thread). A thread is for long work only: the turn that answers started a
    /// background job that already has one, or the message is a follow-up of a discourse that already has a thread. A
    /// reply written in a thread stays there.
    /// A new thread is born only from a progress line of a job (work past 15 minutes), or when asked for (`--title`,
    /// `--card`). Everything else (outcomes, cron rounds, notices, sends) goes into the thread of its work when there
    /// is one: the same job, the same conversation or outside sender in the last two hours, the same card (threads.rs);
    /// otherwise into the channel. A file with no caption from outside a turn follows the last message of the chat.
    fn thread_for(&self, m: &Message, text: &str, rerouted: &mut Option<String>) -> Result<Option<String>, String> {
        let now = (self.now)();
        // `send-to --card`: la card ha già un thread in questa chat, e ci si resta
        if let Some(card) = m.thread.filter(|t| crate::threads::is_marker(Some(t))).and_then(crate::threads::parse).and_then(|p| p.1) {
            return Ok(crate::threads::of_card_or_mother(&self.db, m.channel, m.chat, &card));
        }
        if !crate::threads::opens_thread(&self.db, m.channel, m.chat, m.thread) {
            return Ok(None);
        }
        let kind = m.origin.split(':').next().unwrap_or("");
        let turn = m.origin.split(':').nth(1).and_then(|t| t.parse::<i64>().ok());
        // progress lines of a background job follow the thread of its work, never the main channel (09/12): the job's own
        // thread, or the one its turn answers in
        if kind == "bg" {
            let Some(id) = m.origin.split(':').nth(1).and_then(|t| t.parse::<i64>().ok()) else { return Ok(None) };
            let Some((known, launcher)) = self
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT coalesce(nullif(j.thread, ''), t.thread), j.turn_id FROM bg_jobs j LEFT JOIN turns t ON t.id = j.turn_id WHERE j.id = ?1 AND j.chat = ?2",
                    (id, m.chat),
                    |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)),
                )
                .ok()
            else {
                return Ok(None);
            };
            if let Some(known) = known.filter(|t| !t.is_empty()) {
                return Ok(Some(known));
            }
            // the jobs of one turn share its thread: the turn itself has none when its reply stayed in the channel
            let existing = crate::threads::of_turn(&self.db, launcher, m.chat)
                .flatten()
                .or_else(|| crate::threads::work_of(&self.db, m.origin).and_then(|w| crate::threads::of_work(&self.db, m.channel, m.chat, &w, now)));
            // only a progress line (`bg:<job>:<minutes>`, the first at 15) is work long enough for a new thread: a start
            // line, an outcome or a stuck notice of a job that has none stays in the channel
            let progress = matches!(m.origin.split(':').collect::<Vec<_>>()[..], [_, _, minutes] if minutes.parse::<u32>().is_ok());
            let Some(thread) = existing.or_else(|| progress.then(|| self.job_thread(id, launcher, m.chat, text)).flatten()) else { return Ok(None) };
            self.exec("UPDATE bg_jobs SET thread = ?2 WHERE id = ?1 AND (thread IS NULL OR thread = '')", (id, &thread));
            return Ok(Some(thread));
        }
        let initiative = match kind {
            "cron" | "cron-guasto" => true,
            // gli avvisi dei lavori (bg) seguono già il thread del turno che li ha lanciati
            "manda" | "invio" | "turno" | "conferma" => match turn {
                // un `send-to` da fuori di un turno (script, terminale)
                None => kind == "manda",
                Some(t) => {
                    let row: Option<(String, String, Option<String>, Option<String>)> = self
                        .db
                        .lock()
                        .unwrap()
                        .query_row("SELECT chat, chat_type, thread, json_extract(meta, '$.msg_id') FROM turns WHERE id = ?1", [t], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                        .ok();
                    let who: (String, String) = self
                        .db
                        .lock()
                        .unwrap()
                        .query_row("SELECT coalesce(json_extract(meta, '$.sender_id'), ''), text FROM turns WHERE id = ?1", [t], |r| Ok((r.get(0)?, r.get(1)?)))
                        .unwrap_or_default();
                    match row {
                        // il turno ha già un thread in questa chat (aperto o da aprire): ci si resta
                        Some((chat, _, Some(th), _)) if chat == m.chat && !th.is_empty() => return Ok(Some(th)),
                        // someone wrote in the main channel: the reply stays there, unless it continues a thread or
                        // the work of the turn already has one (a thread for long work opens on its progress line)
                        Some((chat, _, _, Some(msg))) if chat == m.chat && !msg.is_empty() && !headline(text).is_empty() => {
                            // a follow-up of a discourse that already has an open thread goes there, with a pointer left
                            // in the channel (09/12: five follow-ups opened four threads)
                            if let Some((thread, title)) = crate::threads::continuing(&self.db, m.channel, m.chat, &who.0, &who.1, now) {
                                self.exec("UPDATE turns SET thread = ?2 WHERE id = ?1 AND (thread IS NULL OR thread = '')", (t, &thread));
                                *rerouted = Some(title);
                                return Ok(Some(thread));
                            }
                            // the job's lines already opened the thread of this work: the reply goes there, with the
                            // pointer in the channel. No thread yet, job or not: the reply stays in the channel
                            let Some(thread) = crate::threads::of_turn(&self.db, t, m.chat).flatten() else { return Ok(None) };
                            *rerouted = Some(crate::threads::title_of(&self.db, &thread)).filter(|title| !title.is_empty());
                            self.exec("UPDATE turns SET thread = ?2 WHERE id = ?1 AND (thread IS NULL OR thread = '')", (t, &thread));
                            self.adopt_jobs(t, &thread, m.chat);
                            return Ok(Some(thread));
                        }
                        // a voice note or a file with no words is part of that reply: it stays in the channel with it
                        Some((chat, _, _, Some(msg))) if chat == m.chat && !msg.is_empty() && headline(text).is_empty() && crate::threads::of_turn(&self.db, t, m.chat).is_none() => {
                            return Ok(None);
                        }
                        // another channel, a cron round, a turn with no message to answer: the thread of its work, if any
                        Some(_) => true,
                        None => kind == "manda",
                    }
                }
            },
            _ => false,
        };
        if !initiative {
            return Ok(None);
        }
        let title = headline(text);
        // a `send-to` recap that would open one new thread in a channel while it speaks of works that already have their
        // thread there is refused with those threads, so the sender splits it (18/12 night, outbox 25766: a recap from a
        // turn of another channel opened its own thread instead of going into the threads of the works it summed up)
        if kind == "manda" && !title.is_empty() {
            let spanned = crate::threads::spanned(&self.db, m.channel, m.chat, text, now);
            if spanned.len() >= 2 {
                let list = spanned.iter().map(|(t, title)| format!("--thread {t} ({title})")).collect::<Vec<_>>().join(", ");
                return Err(format!("il testo parla di {} lavori che hanno già un thread in questa chat: manda ogni parte nel suo thread: {list}", spanned.len()));
            }
            // a list of three or more items is a recap of several works: word matching alone may catch one thread by
            // chance or none (18/12 real data: five works, one match on «accesso»), so with other works live in the chat
            // it is refused to be split, never poured whole into one thread nor opened as a thread of its own
            if crate::threads::list_items(text) >= 3 && crate::threads::has_live_thread(&self.db, m.channel, m.chat, now) {
                let list = spanned.iter().map(|(t, title)| format!("--thread {t} ({title})")).collect::<Vec<_>>().join(", ");
                return Err(format!("il testo è un riepilogo di più lavori e questa chat ha thread di lavoro attivi: dividilo, una parte per lavoro, ognuna col suo --thread (o con --card){}{list}", if list.is_empty() { "" } else { ": " }));
            }
            // a recap of ONE work that already has its thread belongs there, not in a thread of its own
            if let [(thread, _)] = spanned.as_slice() {
                if let Some(t) = turn {
                    self.exec("UPDATE turns SET thread = ?2 WHERE id = ?1 AND chat = ?3 AND (thread IS NULL OR thread = '')", (t, thread, m.chat));
                }
                return Ok(Some(thread.clone()));
            }
        }
        // nothing here opens a thread: the one the work already has, or the channel
        let existing = if title.is_empty() {
            // senza parole proprie segue l'ultimo messaggio, o resta nella chat
            crate::threads::follow_last(&self.db, m.channel, m.chat, m.origin, now)
        } else {
            crate::threads::work_of(&self.db, m.origin)
                .and_then(|w| crate::threads::of_work(&self.db, m.channel, m.chat, &w, now))
                .or_else(|| turn.and_then(|t| crate::threads::of_turn(&self.db, t, m.chat).flatten()))
        };
        let Some(thread) = existing else { return Ok(None) };
        // il turno nella stessa chat prende il thread: le sue risposte finali e i suoi lavori lo seguono
        if let Some(t) = turn {
            self.exec("UPDATE turns SET thread = ?2 WHERE id = ?1 AND chat = ?3 AND (thread IS NULL OR thread = '')", (t, &thread, m.chat));
            self.adopt_jobs(t, &thread, m.chat);
        }
        Ok(Some(thread))
    }

    /// The thread a job gets on its first progress line: named after the job, on the message that asked for the work
    /// when that was written in this chat.
    fn job_thread(&self, job: i64, launcher: i64, chat: &str, text: &str) -> Option<String> {
        let (label, asked): (String, Option<String>) = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT coalesce(j.label, ''), json_extract(t.meta, '$.msg_id') FROM bg_jobs j LEFT JOIN turns t ON t.id = ?2 AND t.chat = ?3 WHERE j.id = ?1",
                (job, launcher, chat),
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok()?;
        let title = Some(headline(&label)).filter(|t| !t.is_empty()).unwrap_or_else(|| headline(text));
        if title.is_empty() {
            return None;
        }
        Some(match asked.filter(|msg| !msg.is_empty()) {
            Some(msg) => crate::threads::marker_on(&title, &msg),
            None => crate::threads::marker(&title, None),
        })
    }

    /// The background jobs a turn started before it had a thread follow the thread the turn gets afterwards: without
    /// this their outcome had no thread to go to and opened a second one (card 6cf9a7e9, family b32bdaa4).
    fn adopt_jobs(&self, turn: i64, thread: &str, chat: &str) {
        self.exec("UPDATE bg_jobs SET thread = ?2 WHERE turn_id = ?1 AND chat = ?3 AND (thread IS NULL OR thread = '')", (turn, thread, chat));
    }

    /// Manda ciò che è dovuto.
    pub async fn tick(&self) {
        let Ok(_guard) = self.busy.try_lock() else { return };
        let now = (self.now)();
        self.release_due(now);
        let pending: Vec<(Row, i64)> = {
            let c = self.db.lock().unwrap();
            let mut q = c.prepare("SELECT id, channel, chat, thread, text, attempts, media, next_at, created, origin FROM outbox WHERE status = 'pending' ORDER BY id").unwrap();
            q.query_map([], |r| {
                Ok((Row { id: r.get(0)?, channel: r.get(1)?, chat: r.get(2)?, thread: r.get(3)?, text: r.get(4)?, attempts: r.get(5)?, media: r.get(6)?, created: r.get(8)?, origin: r.get(9)?, next_at: r.get(7)? }, r.get(7)?))
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect()
        };
        // nell'ordine in cui sono nati, per chat: un messaggio che aspetta il suo ritentativo trattiene quelli dopo
        // di lui nella stessa chat, che altrimenti arrivavano prima
        let mut held = std::collections::HashSet::new();
        for (r, next_at) in pending {
            if self.stopping.load(Ordering::SeqCst) {
                return;
            }
            let chat = (r.channel.clone(), r.chat.clone(), r.thread.clone());
            if let Some(why) = self.superseded(&r, now) {
                self.drop_superseded(&r, &why, now);
                continue;
            }
            if held.contains(&chat) {
                continue;
            }
            // una telefonata in coda (linea occupata) non trattiene i messaggi della sua chat: sono due cose diverse,
            // e le risposte ai compiti dati al telefono devono arrivare mentre la chiamata è aperta
            if next_at > now {
                if r.origin != "chiamata" {
                    held.insert(chat);
                }
                continue;
            }
            if !self.send_one(r).await {
                held.insert(chat);
            }
        }
    }

    /// Why a queued message no longer makes sense, if so. Three cases: a system error older than `STALE_MS` while the chat
    /// got a later answer; a background-job progress notice (`bg:<job>:<n>`) with a newer line of the same job; two
    /// replies to the same incoming message (two turns on the same text), where only the newest goes.
    fn superseded(&self, r: &Row, now: i64) -> Option<String> {
        let c = self.db.lock().unwrap();
        let exists = |sql: &str, p: &[&dyn rusqlite::ToSql]| c.query_row(sql, p, |x| x.get::<_, bool>(0)).unwrap_or(false);
        if now - r.created > STALE_MS && is_system_error(&r.text) {
            let later = exists(
                "SELECT EXISTS (SELECT 1 FROM outbox WHERE channel = ?1 AND chat = ?2 AND thread IS ?3 AND id > ?4 AND created >= ?5 AND status IN ('sent', 'pending', 'sending')
                 AND (origin LIKE 'turno:%' OR origin LIKE 'invio:%' OR origin LIKE 'manda:%') AND NOT (status = 'pending' AND (text LIKE '❌ Non riesco a rispondere%' OR lower(text) LIKE '%riprova tra qualche%' OR lower(text) LIKE '%riprova fra qualche%')))",
                &[&r.channel, &r.chat, &r.thread, &r.id, &r.created],
            );
            if later {
                return Some("errore superato da una risposta successiva".into());
            }
        }
        let mut parts = r.origin.split(':');
        let (kind, a, b) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        if now - r.created > STALE_MS && kind == "bg" && !a.is_empty() && !b.is_empty() && b.chars().all(|ch| ch.is_ascii_digit()) {
            let newer = exists("SELECT EXISTS (SELECT 1 FROM outbox WHERE origin LIKE ?1 AND id > ?2 AND status IN ('sent', 'pending', 'sending'))", &[&format!("bg:{a}:%"), &r.id]);
            if newer {
                return Some("avviso superato da uno più nuovo dello stesso lavoro".into());
            }
        }
        if now - r.created > STALE_MS && matches!(kind, "turno" | "invio" | "manda") {
            if let Ok(t) = a.parse::<i64>() {
                let dup = exists(
                    "SELECT EXISTS (SELECT 1 FROM turns a JOIN turns b ON b.id > a.id AND b.channel = a.channel AND b.chat = a.chat AND b.thread IS a.thread
                       AND json_extract(b.meta, '$.msg_id') = json_extract(a.meta, '$.msg_id')
                     WHERE a.id = ?1 AND COALESCE(json_extract(a.meta, '$.msg_id'), '') <> '' AND EXISTS (SELECT 1 FROM outbox o WHERE o.status = 'pending' AND o.id <> ?2 AND o.chat = ?3 AND o.channel = ?4
                       AND (o.origin = 'turno:' || b.id OR o.origin = 'invio:' || b.id OR o.origin = 'manda:' || b.id)))",
                    &[&t, &r.id, &r.chat, &r.channel],
                );
                if dup {
                    return Some("doppione: c'è la risposta più recente allo stesso messaggio".into());
                }
            }
        }
        None
    }

    /// Takes a superseded line out of the queue. In a group the owner gets one private line instead.
    fn drop_superseded(&self, r: &Row, why: &str, now: i64) {
        let changed = self.db.lock().unwrap().execute("UPDATE outbox SET status = 'superato', error = ?1 WHERE id = ?2 AND status = 'pending'", (why, r.id)).unwrap_or(0);
        if changed == 0 {
            return;
        }
        note(&self.db, "superato", &format!("{}:{} {} {why}", r.channel, r.chat, r.origin));
        let Some((ch, dm)) = self.owner_dm.lock().unwrap().clone() else { return };
        if r.text.trim().is_empty() || !crate::promises::is_group(&self.db, &r.channel, &r.chat) {
            return;
        }
        let head: String = r.text.chars().take(100).collect();
        let line = format!("Non mandato in {} ({why}): «{}»", r.chat, head.replace('\n', " "));
        self.exec(
            "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?5)",
            (&ch, &dm, &line, format!("superato:{}", r.id), now),
        );
    }

    /// All'uscita del servizio: nessuna riga nuova parte, e si aspetta al più `cap` quella in volo. Una riga rimasta a
    /// metà torna in attesa all'avvio e riparte col suo id di consegna (vedi `delivery_id`).
    pub async fn drain(&self, cap: std::time::Duration) -> bool {
        self.stopping.store(true, Ordering::SeqCst);
        tokio::time::timeout(cap, self.busy.lock()).await.is_ok()
    }

    fn exec(&self, sql: &str, params: impl rusqlite::Params) {
        self.db.lock().unwrap().execute(sql, params).unwrap();
    }

    /// Manda una riga; vero se è partita o è chiusa per sempre (la chat può andare avanti).
    async fn send_one(&self, r: Row) -> bool {
        let Some(ch) = self.channels.get(&r.channel) else {
            self.exec("UPDATE outbox SET status = 'failed', error = ?1 WHERE id = ?2", (format!("canale {} assente", r.channel), r.id));
            return true;
        };
        if self.shadow.load(Ordering::SeqCst) {
            self.exec("UPDATE outbox SET status = 'ombra' WHERE id = ?1", [r.id]);
            return true;
        }
        // la riga si prende solo se è ancora in attesa: una revoca arrivata mentre il giro mandava le righe prima vince
        let claimed = self.db.lock().unwrap().execute("UPDATE outbox SET status = 'sending', attempts = attempts + 1 WHERE id = ?1 AND status = 'pending'", [r.id]).unwrap();
        if claimed == 0 {
            return true;
        }
        // the spec's order: the row is "sending" in the DB, then a read of the lease confirms it, then the send
        if let Some(lease) = self.lease.get() {
            let verdict = lease.confirm(crate::primary_lease::Effect::Send).await;
            let why = verdict.as_ref().err().map(|e| e.to_string());
            {
                let mut last = self.lease_refused.lock().unwrap();
                if *last != why {
                    match &why {
                        Some(w) => note(&self.db, "invio_senza_lease", w),
                        None => note(&self.db, "invio_con_lease", "lease confermata, gli invii ripartono"),
                    }
                    *last = why.clone();
                }
            }
            if let Some(w) = why {
                self.exec("UPDATE outbox SET status = 'pending', attempts = attempts - 1, next_at = ?1, error = ?2 WHERE id = ?3", ((self.now)() + 10_000, &w, r.id));
                return false;
            }
        }
        // una cancellazione per tutti (`jarvis-channels revoke`): il testo è l'id del messaggio da togliere
        if r.origin == "revoca" {
            ch.progress_end(&r.chat, r.thread.as_deref(), &r.text).await;
            self.exec("UPDATE outbox SET status = 'sent', sent_at = ?1 WHERE id = ?2", ((self.now)(), r.id));
            note(&self.db, "revocato", &format!("{}:{} {}", r.channel, r.chat, r.text));
            return true;
        }
        // una telefonata (`jarvis-channels chiama`): parte una volta sola e mai in ritardo. Una chiamata ripresa dopo
        // un riavvio o un guasto, minuti dopo la richiesta, squillerebbe fuori tempo: oltre 2 minuti si lascia perdere
        // Chiesta durante un'altra chiamata («chiama mia mamma», detto a Jarvis al telefono) aspetta che la linea si liberi
        if r.origin == "chiamata" {
            let now = (self.now)();
            let (line_busy, line_free_at) = (self.line)();
            let since = r.created.max(line_free_at);
            let expired = now - since > CALL_MAX_DELAY_MS || now - r.created > CALL_QUEUE_MAX_MS;
            if !expired && line_busy {
                self.exec("UPDATE outbox SET status = 'pending', attempts = attempts - 1, next_at = ?1, error = ?2 WHERE id = ?3", (now + 3_000, CALL_WAITING, r.id));
                return true;
            }
            let res = if expired { SendResult::permanent("richiesta scaduta: più di 2 minuti") } else { ch.call(&r.chat, &r.text).await };
            if res.ok {
                self.exec("UPDATE outbox SET status = 'sent', sent_at = ?1, remote_id = ?2 WHERE id = ?3", (now, res.remote_id, r.id));
                note(&self.db, "chiamata", &format!("{}:{} {}", r.channel, r.chat, r.text));
            } else {
                self.exec("UPDATE outbox SET status = 'failed', error = ?1 WHERE id = ?2", (&res.error, r.id));
                note(&self.db, "chiamata_fallita", &format!("{}:{} {}", r.channel, r.chat, res.error));
            }
            return true;
        }
        // un discorso nuovo: il thread si apre al primo invio, e il segnaposto diventa l'id vero per tutte le righe
        let mut r = r;
        if let Some(m) = r.thread.clone().filter(|t| crate::threads::is_marker(Some(t))) {
            match crate::threads::resolved(&self.db, &m) {
                Some(t) => r.thread = Some(t),
                None => {
                    let title = crate::threads::parse(&m).map(|p| p.0).unwrap_or_default();
                    let opened = match crate::threads::anchor(&m) {
                        Some(msg) => ch.open_thread_on(&r.chat, &msg, &title).await,
                        None => ch.open_thread(&r.chat, &title).await,
                    };
                    match opened {
                        Ok((thread, link)) => {
                            crate::threads::record(&self.db, &r.channel, &r.chat, &m, &r.origin, &crate::threads::Opened { thread: thread.clone(), link });
                            note(&self.db, "thread_aperto", &format!("{}:{} {thread} {title}", r.channel, r.chat));
                            self.card_note(&m);
                            r.thread = Some(thread);
                        }
                        // un canale senza thread (o senza permesso): il messaggio parte nella chat, mai perso
                        Err(e) if e.permanent => {
                            note(&self.db, "thread_non_aperto", &format!("{}:{} {}", r.channel, r.chat, e.error));
                            self.exec("UPDATE outbox SET thread = NULL WHERE thread = ?1", [&m]);
                            r.thread = None;
                        }
                        Err(e) => {
                            self.exec("UPDATE outbox SET status = 'pending', next_at = ?1, error = ?2 WHERE id = ?3", ((self.now)() + BACKOFF_MS[0], &e.error, r.id));
                            return false;
                        }
                    }
                }
            }
        }
        let delivery = delivery_id(r.id, r.created);
        let work = async {
            match &r.media {
                Some(p) => ch.send_file_once(&r.chat, p, &r.text, r.thread.as_deref(), &delivery).await,
                None => ch.send_once(&r.chat, &r.text, r.thread.as_deref(), &delivery).await,
            }
        };
        let limit = if r.media.is_some() { FILE_TIMEOUT } else { SEND_TIMEOUT };
        // with the lease on, a send may not outlast it: it gives up below the 15 s margin and the row stays pending (a
        // file that needs longer waits for its retry; it never leaves past the lease it was confirmed under)
        let limit = if self.lease.get().is_some() { limit.min(crate::primary_lease::EFFECT_TIMEOUT) } else { limit };
        let res: SendResult = tokio::time::timeout(limit, work).await.unwrap_or_else(|_| SendResult::err(format!("nessuna risposta dal canale in {} s", limit.as_secs())));
        if res.ok {
            // il testo sta per sparire: prima si guarda se era una promessa (o la sua chiusura)
            crate::promises::record_sent(&self.db, &r.channel, &r.chat, r.thread.as_deref(), &r.text, &r.origin, r.created, (self.now)());
            // e cosa ha visto la chat: il turno dopo, in un'altra sessione, sa cosa abbiamo già detto (store::chat_said)
            let said = if r.text.trim().is_empty() && r.media.is_some() { "[file]" } else { r.text.as_str() };
            crate::store::chat_said(&self.db, &r.channel, &r.chat, r.thread.as_deref(), said_by(&r.origin, &r.text), said);
            if let Some(d) = self.diary.get() {
                d.said(&r.channel, &r.chat, r.thread.as_deref(), &r.origin, said, is_service_notice(&r.origin, &r.text));
            }
            self.exec("UPDATE outbox SET status = 'sent', digest = ?4, text = '', sent_at = ?1, remote_id = ?2 WHERE id = ?3", ((self.now)(), &res.remote_id, r.id, text_digest(&r.text)));
            return true;
        }
        let now = (self.now)();
        // l'ora del tentativo prima di questo: si conta solo da lì, perché un invio riuscito un attimo prima che il
        // canale cadesse non dice che il canale funziona adesso
        let before = r.next_at - BACKOFF_MS.get((r.attempts as usize).saturating_sub(1)).copied().unwrap_or(LONG_RETRY_MS);
        let wait = match BACKOFF_MS.get(r.attempts as usize) {
            Some(w) => Some(*w),
            // il canale ha consegnato altri messaggi dopo il tentativo prima: ritentare questo ogni mezz'ora non lo cura,
            // e ogni giro può costare 90 s di coda ferma (06/11: «il proprietario» al posto del numero, 27 tentativi in 12 ore)
            None if now - r.created < GIVE_UP_MS && !self.delivered_since(&r.channel, before) => Some(LONG_RETRY_MS),
            None => None,
        };
        match wait {
            Some(wait) if !res.permanent => {
                self.exec("UPDATE outbox SET status = 'pending', next_at = ?1, error = ?2 WHERE id = ?3", (now + wait, &res.error, r.id));
                false
            }
            _ => {
                // next_at di una riga chiusa è l'ora in cui si è chiusa: health conta da lì i fallimenti dell'ultima ora
                self.exec("UPDATE outbox SET status = 'failed', next_at = ?1, error = ?2 WHERE id = ?3", (now, &res.error, r.id));
                note(&self.db, "consegna_fallita", &format!("{}:{} {}", r.channel, r.chat, res.error));
                true
            }
        }
    }

    /// Il link del thread sulla card collegata, fuori dalla coda: Topics lento non ferma gli invii.
    fn card_note(&self, marker: &str) {
        if self.channels.is_empty() || crate::threads::parse(marker).and_then(|p| p.1).is_none() {
            return;
        }
        let (db, m) = (self.db.clone(), marker.to_string());
        let Some(home) = db.lock().unwrap().path().and_then(|p| std::path::Path::new(p).parent().map(|d| d.to_path_buf())) else { return };
        tokio::task::spawn_blocking(move || {
            let token = crate::launch::topics_token();
            if let Err(e) = crate::threads::note_on_card(&db, &crate::engine::topics_base(&home), &token, &m) {
                note(&db, "thread_card_non_scritta", &e);
            }
        });
    }

    /// Il canale ha consegnato altri messaggi dopo `t`: è vivo, e un messaggio che intanto fallisce ha un guasto suo.
    fn delivered_since(&self, channel: &str, t: i64) -> bool {
        let c = self.db.lock().unwrap();
        c.query_row("SELECT EXISTS (SELECT 1 FROM outbox WHERE channel = ?1 AND status = 'sent' AND origin <> 'revoca' AND sent_at > ?2)", (channel, t), |r| r.get(0))
            .unwrap_or(false)
    }

    pub fn stats(&self) -> HashMap<String, i64> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT status, COUNT(*) FROM outbox GROUP BY status").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect()
    }
}

#[cfg(test)]
mod split_tests {
    use super::split_text;

    #[test]
    fn long_message_with_fence_and_list_loses_no_line_and_leaves_no_open_fence() {
        let mail: String = (0..40).map(|i| format!("> mail line number {i} with some quoted words in it")).collect::<Vec<_>>().join("\n");
        let list = "Da decidere\n1. First choice to make\n2. Cover letter wording";
        let text = format!("Intro line\n```text\n{mail}\n```\n{list}\nTail");
        let parts = split_text(&text, 300);
        assert!(parts.len() > 1);
        for p in &parts {
            assert!(p.chars().count() <= 300, "piece too long");
            assert_eq!(p.matches("```").count() % 2, 0, "fence left open in: {p}");
        }
        let joined = parts.join("\n");
        for line in text.lines().filter(|l| !l.starts_with("```")) {
            assert!(joined.contains(line), "lost line: {line}");
        }
        assert!(parts.last().unwrap().contains("1. First choice"));
    }

    #[test]
    fn short_text_is_one_piece_and_long_line_is_cut() {
        assert_eq!(split_text("hi", 10), vec!["hi"]);
        let parts = split_text(&"word ".repeat(100), 50);
        assert!(parts.iter().all(|p| p.chars().count() <= 50));
        assert_eq!(parts.join(" ").split_whitespace().count(), 100);
    }
}

/// Whitespace-insensitive fingerprint (FNV-1a, stable across restarts) of a message text, kept after the text itself is
/// emptied so the duplicate check on a turn's final answer still sees what was delivered. None for an empty text.
pub fn text_digest(text: &str) -> Option<String> {
    let norm = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if norm.is_empty() {
        return None;
    }
    let h = norm.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
    Some(format!("{h:016x}"))
}
