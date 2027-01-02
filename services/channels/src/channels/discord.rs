use crate::channel::Inbound;
#[cfg(feature = "discord")]
use crate::channel::{Channel, SendResult};
#[cfg(feature = "discord")]
use async_trait::async_trait;
#[cfg(feature = "discord")]
use tokio::sync::mpsc::UnboundedSender;

// Codici Discord per cui ritentare non serve: canale sparito, nessun accesso, nessun permesso, DM chiusi.
pub const PERMANENT: [isize; 4] = [10003, 50001, 50013, 50007];
// «Thread is archived»: il thread si riapre e il messaggio riparte lì
pub const ARCHIVED: isize = 50083;
// Per aprire un thread vale anche 50024 «Cannot execute action on this channel type»: la chat è già un thread o un
// forum post, ritentare non serve. Prima mancava e il messaggio tornava pending all'infinito (10/11: 156 tentativi
// in 25 minuti, 5 messaggi revocati senza mai partire)
pub const THREAD_PERMANENT: [isize; 5] = [10003, 50001, 50013, 50007, 50024];
/// «A thread has already been created for this message».
pub const THREAD_EXISTS: isize = 160004;

/// Il codice Discord di un errore di apertura thread è definitivo: il messaggio parte nella chat.
pub fn thread_open_permanent(code: Option<isize>) -> bool {
    code.is_some_and(|c| THREAD_PERMANENT.contains(&c))
}

/// Tipi di canale Discord in cui non si apre un thread: thread pubblico/privato e annuncio (10/11/12).
pub fn is_thread_kind(kind: u8) -> bool {
    matches!(kind, 10 | 11 | 12)
}
pub const MAX: usize = 2000;

/// Il buco del taglio: fra lo spegnimento di OpenClaw e la nostra connessione Discord non tiene da parte niente.
/// All'avvio si rileggono i canali dove c'è traffico, dai messaggi dopo `da_ms`, saltando quelli già gestiti da OpenClaw.
#[derive(serde::Deserialize, Clone, Default, Debug)]
pub struct Backfill {
    #[serde(alias = "da_ms")]
    pub from_ms: i64,
    #[serde(rename = "channels", alias = "canali")]
    pub channel_ids: Vec<String>,
    #[serde(default)]
    #[serde(alias = "escludi")]
    pub exclude: Vec<String>,
}

/// Il guardiano della connessione: ogni ACK di un heartbeat (opcode 11) aggiorna la latenza nel ShardManager di
/// serenity, che è nuova a ogni battito. Ferma per `STALE` vuol dire ACK che non arrivano: si rifà il client.
/// Il 04/11 il Mac è passato da 192.0.2.10 a 192.0.2.20, i socket del gateway sono rimasti ESTABLISHED sul
/// vecchio indirizzo e la riconnessione di serenity si è piantata: Jarvis è rimasto muto su Discord per ore.
pub const STALE: std::time::Duration = std::time::Duration::from_secs(150);

#[derive(Debug)]
pub struct AckWatch {
    last: Option<std::time::Duration>,
    since: std::time::Instant,
}

impl AckWatch {
    pub fn new(now: std::time::Instant) -> Self {
        Self { last: None, since: now }
    }

    /// Una lettura della latenza (None = ancora nessun ACK, o runner sparito). true = riconnettiti.
    pub fn observe(&mut self, latency: Option<std::time::Duration>, now: std::time::Instant) -> bool {
        if latency.is_some() && latency != self.last {
            self.last = latency;
            self.since = now;
            return false;
        }
        now.duration_since(self.since) >= STALE
    }
}

/// Il recupero del buco: dopo un IDENTIFY nuovo (il guardiano che rifà il client, o un resume fallito di serenity)
/// Discord non rimanda ciò che è arrivato nel frattempo. Si rilegge la storia dall'ultimo messaggio ricevuto.
/// Fin dove si risponde: 6 ore. Un messaggio più vecchio non apre un turno: chi l'ha scritto ore fa ha già fatto altro, e una
/// notte intera ne aprirebbe decine insieme (nelle 9 ore del buco del 26/11, gli altri giorni, i turni sono 57 in media).
/// Alzare il tetto sposterebbe solo il confine (i blackout del 26 e 30/11 sono di 7 ore, il prossimo può essere una notte):
/// ciò che serve è sapere cosa è rimasto fuori, e per questo si rilegge fino a `RECOVER_LOOK_MS` (`close_recovery`).
pub const RECOVER_MAX_MS: i64 = 6 * 3_600_000;
/// Fin dove si rilegge per contare ciò che non avrà risposta. Oltre si dichiara solo l'intervallo.
pub const RECOVER_LOOK_MS: i64 = 7 * 86_400_000;
/// Quando riprovare, nello stesso recupero, ciò che non si è letto per un errore vero. Il 27/11 alle 01:03:00 la prima
/// lettura è partita a rete ancora giù (36 canali su 36) e venti secondi dopo passava. Dopo l'ultima resta il segno
/// (`store::mark_unread`) e ci pensa il recupero seguente.
pub const RECOVER_RETRY: [std::time::Duration; 4] = [std::time::Duration::from_secs(15), std::time::Duration::from_secs(60), std::time::Duration::from_secs(300), std::time::Duration::from_secs(1800)];
/// I codici Discord per cui in un canale non c'è niente da leggere, e riprovare non serve: canale sparito, nessun accesso,
/// nessun permesso, un tipo di canale senza messaggi (50008, 50024).
pub const UNREADABLE: [isize; 5] = [10003, 50001, 50013, 50008, 50024];

#[derive(Clone)]
pub struct Recovery {
    pub db: crate::store::Db,
    // i canali ammessi per questo account, e i server dove vale «tutti i canali»
    pub chats: Vec<String>,
    pub all_in: Vec<String>,
}

/// La finestra di un recupero: `gap` è da quando può mancare qualcosa, `read` da quando si rilegge, `from` da quando si
/// risponde. Fra `read` e `from` si conta soltanto.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Window {
    pub gap: i64,
    pub read: i64,
    pub from: i64,
}

impl Window {
    /// La stessa finestra, più tardi: fra un giro e la sua riprova il Mac può dormire ore (l'attesa non avanza nel sonno), e
    /// ciò che intanto ha passato le 6 ore non si risponde più.
    pub fn at(self, now: i64) -> Self {
        Self { from: self.gap.max(now - RECOVER_MAX_MS), ..self }
    }
}

/// Da quando manca qualcosa: dall'ultimo messaggio ricevuto, e comunque non dopo il più vecchio messaggio lasciato indietro
/// (`store::skip`); si risponde al più 6 ore indietro. Mai ricevuto né lasciato indietro niente = niente da recuperare.
/// Senza la seconda clausola bastava un altro messaggio (anche la nostra risposta) a spostare la finestra oltre quello
/// lasciato indietro, che non si rileggeva più.
/// Dopo l'ultimo visto niente è arrivato, e si può rileggere fino a `RECOVER_LOOK_MS`; prima, «già arrivato» lo dicono i
/// visti, che durano due giorni (meno un'ora, per ciò che si toglie mentre si legge): più indietro un messaggio con la sua
/// risposta sembrerebbe perso.
pub fn recover_from(last_seen: Option<i64>, oldest_skipped: Option<i64>, now: i64) -> Option<Window> {
    let gap = match (last_seen, oldest_skipped) {
        (Some(l), Some(s)) => l.min(s),
        (l, s) => l.or(s)?,
    };
    let sure = now - crate::store::SEEN_KEEP_MS + 3_600_000;
    let sure = last_seen.map_or(sure, |l| l.min(sure));
    Some(Window { gap, read: gap.max(sure).max(now - RECOVER_LOOK_MS), from: gap }.at(now))
}

/// La finestra del recupero per un account, come la usa `recover`: i visti, i messaggi lasciati indietro e ciò a cui si è
/// appena rinunciato perché più vecchio di 6 ore (`gave_up`, da `store::expire_skipped`): si rilegge ancora una volta, per
/// contarlo. Chi è stato abbandonato per i troppi tentativi invece non la tira più indietro.
pub fn recovery_window(db: &crate::store::Db, key: &str, now: i64, gave_up: &[crate::store::Skipped]) -> Option<Window> {
    let aged = gave_up.iter().map(|g| g.since).filter(|s| *s < now - RECOVER_MAX_MS).min();
    let oldest = [crate::store::oldest_skipped(db, key), aged].into_iter().flatten().min();
    recover_from(crate::store::last_seen(db, key), oldest, now)
}

/// Un canale che non si legge per questo codice Discord non è un buco: non c'è, o il bot non ci entra (e allora non ne riceve
/// nemmeno i messaggi dal vivo). Su Visione sono 18-25 a ogni recupero e nascondevano nel conto i canali non letti davvero.
pub fn no_access(code: Option<isize>) -> bool {
    code.is_some_and(|c| UNREADABLE.contains(&c))
}

/// I messaggi di persone troppo vecchi per una risposta, per canale.
pub type Lost = std::collections::BTreeMap<u64, std::collections::BTreeSet<u64>>;

/// La fine di un recupero. Ciò che è rimasto fuori diventa una riga `recupero_incompleto` con l'intervallo, che `health`
/// porta nel diario: il periodo oltre le 6 ore, solo se dentro c'erano messaggi di persone (un account zitto da ieri sera
/// non è un buco) o se non si è potuto rileggere fin lì; e i canali o gli elenchi non letti per un errore vero. Letto tutto,
/// il segno del recupero si toglie.
pub fn close_recovery(db: &crate::store::Db, key: &str, w: Window, now: i64, lost: &Lost, unread: &[String]) {
    let at = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)).unwrap_or_default();
    if !lost.is_empty() || w.read > w.gap {
        let n: usize = lost.values().map(|ids| ids.len()).sum();
        let mut line = format!("{key} tagliato dal {} al {}: {n} messaggi di persone più vecchi di 6 ore, senza risposta", at(w.gap), at(w.from));
        if w.read > w.gap {
            line.push_str(&format!(", prima del {} non riletto", at(w.read)));
        }
        if !lost.is_empty() {
            line.push_str(&format!(" (canali: {})", lost.iter().map(|(c, ids)| format!("{c} x{}", ids.len())).collect::<Vec<_>>().join(", ")));
        }
        eprintln!("{line}");
        crate::store::note_max(db, "recupero_incompleto", &line, 600);
        // detti: un altro recupero sulla stessa finestra non li riconta
        for id in lost.values().flatten() {
            crate::store::first_seen(db, key, &id.to_string());
        }
    }
    if unread.is_empty() {
        crate::store::read_through(db, key);
        return;
    }
    let line = format!(
        "{}dal {} al {}: {} canali o elenchi, dopo {} riprove; si rileggono al recupero seguente ({})",
        crate::store::unread_prefix(key),
        at(w.gap),
        at(now),
        unread.len(),
        RECOVER_RETRY.len(),
        unread.join(", ")
    );
    eprintln!("{line}");
    crate::store::note_max(db, "recupero_incompleto", &line, 600);
}

pub use crate::channel::discord_snowflake_ms as snowflake_ms;

/// Quali messaggi di un canale riprendere: tutti quelli di persone, dal più vecchio. Che un bot abbia postato dopo non
/// dice che qualcuno abbia risposto a loro: cosa è già arrivato lo dice l'elenco dei visti (`store::first_seen`), che
/// scarta i doppioni. `msgs` = (id, da un bot).
pub fn to_recover(msgs: &[(u64, bool)]) -> Vec<u64> {
    let mut out: Vec<u64> = msgs.iter().filter(|m| !m.1).map(|m| m.0).collect();
    out.sort_unstable();
    out
}

/// Da dove arriva un messaggio. Serenity riempie `guild_id` solo per quelli del gateway: riletti via REST (recupero del
/// buco) non ce l'hanno, e un messaggio in un thread di un server finiva fra i privati, con la conversazione del
/// proprietario (05/11, turno 990070). Il recupero sa già da che elenco viene il canale: privati già visti, o canali e
/// thread di un server (ma il server serve alle regole: senza, il gruppo non ammette il messaggio).
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Origin {
    Gateway,
    RestPrivate,
    RestServer,
    RestUnknown,
}

#[derive(PartialEq, Debug)]
pub enum Place {
    Dm,
    Server(u64),
    // non si sa dove sta (canale illeggibile, o un elenco che non lo conferma): meglio non prenderlo, e quindi non segnarlo
    // visto, che darlo al proprietario o farlo scartare dalle regole di gruppo (senza server nessun gruppo lo ammette)
    Unknown,
}

/// Dove sta un messaggio. `channel_guild`: `None` = il canale non si è potuto leggere, `Some(None)` = letto e non è di
/// un server. Un canale letto di un server vale più dell'elenco dei privati (può contenere thread registrati male).
/// Un messaggio di un server di cui non si conosce il server non si prende: `receive` lo segnerebbe visto e le regole lo
/// scarterebbero, e il recupero seguente lo salterebbe come già visto.
pub fn place_of(msg_guild: Option<u64>, channel_guild: Option<Option<u64>>, origin: Origin) -> Place {
    if let Some(g) = msg_guild.or(channel_guild.flatten()) {
        return Place::Server(g);
    }
    match origin {
        Origin::Gateway => Place::Dm,
        // l'elenco dei privati può contenere un thread registrato male: senza il canale letto non si sa, si riprova
        Origin::RestPrivate | Origin::RestUnknown if channel_guild.is_some() => Place::Dm,
        Origin::RestPrivate | Origin::RestServer | Origin::RestUnknown => Place::Unknown,
    }
}

/// Un canale può uscire da più elenchi: vale quello di un server (un thread registrato fra i privati è un errore vecchio).
pub fn merge_origins(mut chans: Vec<(u64, Origin)>) -> Vec<(u64, Origin)> {
    chans.sort_unstable_by_key(|c| (c.0, c.1 != Origin::RestServer));
    chans.dedup_by_key(|c| c.0);
    chans
}

/// Id Discord (snowflake) del primo istante dopo `ms`.
pub fn snowflake(ms: i64) -> u64 {
    ((ms - 1_420_070_400_000).max(0) as u64) << 22
}

/// Il nonce di ogni messaggio che parte da questo servizio comincia così (come gli id di `outbox::delivery_id`).
pub const NONCE_PREFIX: &str = "jc";

/// Un messaggio del bot è partito da qui (o non si sa, e allora vale come nostro): solo un messaggio normale arrivato dal
/// gateway senza il nostro nonce l'ha scritto qualcun altro col token. La storia letta dal recupero il nonce non ce l'ha, e
/// i messaggi di sistema (thread rinominato dai pallini di stato, thread creato) hanno il bot come autore e nessun nonce.
pub fn sent_here(from_gateway: bool, regular: bool, nonce: Option<&str>) -> bool {
    !from_gateway || !regular || nonce.is_some_and(|n| n.starts_with(NONCE_PREFIX))
}

pub struct Raw<'a> {
    pub account: &'a str,
    pub own_id: &'a str,
    pub author: &'a str,
    pub bot: bool,
    pub channel: &'a str,
    // il canale padre, se il messaggio sta in un thread
    pub parent: Option<&'a str>,
    pub guild: Option<&'a str>,
    pub text: &'a str,
    pub mentions: &'a [String],
    // autore del messaggio a cui risponde: rispondere al bot vale come menzione
    pub reply_to: Option<&'a str>,
    // quanti allegati ha: un messaggio di sola immagine non è un messaggio vuoto
    pub attachments: usize,
    // a forwarded message or a card: with no words of its own it is not an empty message either
    pub cited: Option<String>,
    pub msg_id: &'a str,
    // come mentionPatterns di OpenClaw: «<@&ruolo>» o «@Jarvis» scritti valgono come menzione (03/11: tre messaggi fermati)
    pub mention_patterns: &'a [regex::Regex],
    // un nostro messaggio partito da questo servizio (nonce «jc…»), o letto dalla storia dove il nonce non c'è
    pub sent_here: bool,
}

/// Messaggio in arrivo → Inbound. Un messaggio in un thread resta legato al suo canale.
/// I propri messaggi escono marcati `own`: si contano nell'ombra, ma non diventano mai un turno,
/// perché un bot che si risponde da solo non si ferma più. Quelli scritti col token del bot da fuori dal servizio
/// (`report-visite` alle 8:30) portano anche testo e thread: il registro della chat li deve avere, se no il turno dopo
/// non sa cosa ha detto «Jarvis» (27/11: «quale numero?» su un report appena uscito).
pub fn to_inbound(r: Raw) -> Option<Inbound> {
    if r.text.is_empty() && r.attachments == 0 && r.cited.is_none() {
        return None;
    }
    if r.author == r.own_id && r.sent_here {
        return Some(Inbound { channel: "discord".into(), account: r.account.into(), chat: r.parent.unwrap_or(r.channel).into(), own: true, ..Default::default() });
    }
    let (chat, thread) = match r.parent {
        Some(p) => (p.to_string(), Some(r.channel.to_string())),
        None => (r.channel.to_string(), None),
    };
    Some(Inbound {
        channel: "discord".into(),
        account: r.account.into(),
        space: r.guild.map(Into::into),
        chat,
        category: None,
        thread,
        user: r.author.into(),
        user_name: None,
        chat_title: None,
        chat_type: if r.guild.is_some() { "group" } else { "dm" },
        text: r.text.into(),
        mentioned: r.mentions.iter().any(|m| m == r.own_id) || r.reply_to == Some(r.own_id) || r.mention_patterns.iter().any(|p| p.is_match(r.text)),
        mentions_others: r.mentions.iter().any(|m| m != r.own_id),
        from_bot: r.bot,
        mention_ids: r.mentions.to_vec(),
        reply_to: r.reply_to.map(Into::into),
        quoted_text: None,
        cited_text: r.cited,
        own: r.author == r.own_id,
        media: vec![],
        msg_id: Some(r.msg_id.into()),
        reaction: None,
        seq: 0,
    })
}

/// The system line an agent reads when a thread is born under a channel it follows: who made it, where, its title and
/// the first message. Without it the next turn sees a thread id appear out of nowhere (card e2b44a53).
pub fn thread_created_line(author: &str, channel: &str, title: &str, first: Option<&str>) -> String {
    let first: String = first.map(|f| f.split_whitespace().collect::<Vec<_>>().join(" ")).unwrap_or_default().chars().take(300).collect();
    let mut line = format!("[evento del canale] {author} ha creato il thread \"{title}\" in {channel}");
    if !first.is_empty() {
        line.push_str(&format!(". Primo messaggio: {first}"));
    }
    line
}

/// What the agent reads in place of an attachment that could not be downloaded.
pub fn missing_attachment_line(filename: &str) -> String {
    let name: String = filename.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
    format!("[allegato \"{name}\" non scaricato: il file non è arrivato, va chiesto di nuovo]")
}

/// Records the event in the chat registry of the parent channel and of the new thread: the next turn of either shows it
/// in `<chat-recente>`, with no turn opened for the event itself.
pub fn note_thread_created(db: &crate::store::Db, key: &str, parent: &str, thread: &str, line: &str) {
    crate::store::chat_said(db, key, parent, None, "Sistema", line);
    crate::store::chat_said(db, key, parent, Some(thread), "Sistema", line);
}

/// Splits on line breaks to stay under Discord's limit; code fences are closed and reopened across pieces.
pub fn chunks(text: &str, max: usize) -> Vec<String> {
    crate::outbox::split_text(text, max)
}

/// Un invio che non passerà mai: i codici JSON di `PERMANENT` e l'HTTP 413 (file oltre il limite del server), che non ha
/// codice JSON. Prima il 413 si ritentava per ~49 minuti tenendo ferma la chat, poi il messaggio e la sua didascalia
/// andavano persi senza avviso (26/11 outbox 13986, 28/11 outbox 15027: PNG da 24-25 MB).
pub fn permanent_failure(status: Option<u16>, code: Option<isize>) -> bool {
    status == Some(413) || code.is_some_and(|c| PERMANENT.contains(&c))
}

/// La generazione del client Discord. Il paracadute (nessun ACK per 150 s) rifà il client, ma `run.abort()` ferma solo
/// `client.start()`: i runner dei shard vecchi restano vivi, si riconnettono da soli e consegnano gli stessi eventi al loro
/// handler. Misura 17/11-01/12: 2750 righe `doppione` su 686 messaggi, ogni evento x3 (fino a x17 il 27/11), recuperi e
/// download degli allegati rifatti per ogni sessione. Un handler di una generazione passata tace e chiude la sua sessione.
#[derive(Clone, Default)]
pub struct Generation {
    shared: std::sync::Arc<std::sync::atomic::AtomicU64>,
    mine: u64,
}

impl Generation {
    /// La generazione dopo l'ultima creata: da qui in poi le precedenti non sono più correnti.
    pub fn next(&self) -> Self {
        let mine = self.shared.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        Self { shared: std::sync::Arc::clone(&self.shared), mine }
    }

    pub fn current(&self) -> bool {
        self.shared.load(std::sync::atomic::Ordering::SeqCst) == self.mine
    }
}

#[cfg(feature = "discord")]
mod live {
    use super::*;
    use crate::channel::send_key;
    use crate::channel::Activity;
    use serenity::all::{ChannelId, ChannelType, Context, CreateAttachment, CreateMessage, EventHandler, GatewayIntents, GetMessages, GuildId, Http, Message, MessageId, ReactionType, Ready};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};

    /// Il `nonce` del pezzo `i` di un invio: l'id di consegna più il numero del pezzo, al più 25 caratteri.
    pub(super) fn nonce_of(delivery: &str, i: usize) -> String {
        format!("{delivery}{i}").chars().take(25).collect()
    }

    /// Ogni messaggio che parte da qui ha un nonce «jc…»: è come il gateway distingue i nostri invii da ciò che altri script
    /// scrivono col token del bot (`to_inbound`). Senza id di consegna il nonce non si fa rispettare: nessun rinvio da fermare.
    fn with_nonce(m: CreateMessage, delivery: Option<&str>, i: usize) -> CreateMessage {
        match delivery {
            Some(d) => m.nonce(serenity::all::Nonce::String(nonce_of(d, i))).enforce_nonce(true),
            None => m.nonce(serenity::all::Nonce::String(format!("{NONCE_PREFIX}s{:x}{i}", crate::store::now_ms()))),
        }
    }



    /// The files of a message, its own and those of the messages it forwards (`true`).
    fn files(m: &Message) -> impl Iterator<Item = (&serenity::all::Attachment, bool)> {
        m.attachments.iter().map(|a| (a, false)).chain(m.message_snapshots.iter().flat_map(|s| s.attachments.iter().map(|a| (a, true))))
    }

    /// What others wrote and the message carries: the forwarded messages, and the cards a bot or a webhook puts on it.
    /// The preview Discord makes of a link is left out: nobody wrote it there.
    fn words_of_others(m: &Message) -> Option<String> {
        let mut parts: Vec<String> = vec![];
        for s in &m.message_snapshots {
            let words: Vec<String> = Some(s.content.trim().to_string()).into_iter().chain(cards(&s.embeds)).filter(|t| !t.is_empty()).collect();
            // a forwarded file has no words, and the agent must still know whose it is
            let words = if words.is_empty() && !s.attachments.is_empty() { "[solo allegati]".to_string() } else { words.join("\n") };
            if !words.is_empty() {
                parts.push(format!("Messaggio inoltrato: {words}"));
            }
        }
        parts.extend(cards(&m.embeds).map(|c| format!("Scheda allegata: {c}")));
        (!parts.is_empty()).then(|| parts.join("\n"))
    }

    fn cards(embeds: &[serenity::all::Embed]) -> impl Iterator<Item = String> + '_ {
        embeds.iter().filter(|e| e.kind.as_deref().is_none_or(|k| k == "rich")).filter_map(|e| {
            let fields = e.fields.iter().map(|f| format!("{}: {}", f.name.trim(), f.value.trim()));
            let lines = [e.author.as_ref().map(|a| a.name.clone()), e.title.clone(), e.url.clone(), e.description.clone()].into_iter().flatten();
            let lines: Vec<String> = lines.chain(fields).chain(e.footer.as_ref().map(|f| f.text.clone())).filter(|l| !l.trim().is_empty()).collect();
            (!lines.is_empty()).then(|| lines.join("\n"))
        })
    }

    /// Da messaggio e canale letto all'`Inbound`: è la parte di `handle` che decide gruppo o privato, senza rete, così il
    /// test passa dallo stesso codice del servizio. `fetched` = il canale come l'ha dato Discord (`None` = lettura fallita).
    /// `skips`: dove annotare i messaggi lasciati indietro (il recupero li rilegge anche dopo altro traffico).
    pub(super) fn build_inbound(account: &str, own: &str, m: &Message, fetched: Option<serenity::all::Channel>, origin: Origin, patterns: &[regex::Regex], skips: Option<&crate::store::Db>) -> Option<Inbound> {
        let chan = fetched.clone().and_then(|c| c.guild());
        let is_thread = chan.as_ref().is_some_and(|g| is_thread_kind(u8::from(g.kind)));
        let parent = chan.as_ref().filter(|_| is_thread).and_then(|g| g.parent_id.map(|p| p.to_string()));
        // per un canale il padre è la categoria; per un thread la categoria è quella del canale padre (la legge `handle`)
        let category = chan.as_ref().filter(|_| !is_thread).and_then(|g| g.parent_id.map(|p| p.to_string()));
        // None = canale illeggibile; Some(None) = letto, e non è di un server
        let channel_guild = fetched.map(|_| chan.as_ref().map(|g| g.guild_id.get()));
        let title = chan.map(|g| format!("#{}", g.name));
        let (author, channel, msg_id) = (m.author.id.to_string(), m.channel_id.to_string(), m.id.to_string());
        let place = place_of(m.guild_id.map(|g| g.get()), channel_guild, origin);
        let key = send_key("discord", account);
        if place == Place::Unknown {
            eprintln!("{account}: messaggio {msg_id} non preso: canale {channel} illeggibile, resta non visto e si riprova al recupero seguente");
            if let Some(db) = skips {
                crate::store::skip(db, &key, &channel, &msg_id, snowflake_ms(m.id.get()) - 1);
            }
            return None;
        }
        // deciso (preso, o scartato per altro): non serve più riprovarlo
        if let Some(db) = skips.filter(|_| origin != Origin::Gateway) {
            crate::store::unskip(db, &key, &msg_id);
        }
        let guild = match place {
            Place::Server(g) => Some(g.to_string()),
            _ => None,
        };
        let mentions: Vec<String> = m.mentions.iter().map(|u| u.id.to_string()).collect();
        let reply_to = m.referenced_message.as_ref().map(|r| r.author.id.to_string());
        let raw = Raw {
            account,
            own_id: own,
            author: &author,
            bot: m.author.bot,
            channel: &channel,
            parent: parent.as_deref(),
            guild: guild.as_deref(),
            text: &m.content,
            mentions: &mentions,
            reply_to: reply_to.as_deref(),
            attachments: files(m).count(),
            cited: words_of_others(m),
            msg_id: &msg_id,
            mention_patterns: patterns,
            sent_here: sent_here(
                origin == Origin::Gateway,
                matches!(m.kind, serenity::all::MessageType::Regular | serenity::all::MessageType::InlineReply),
                match &m.nonce {
                    Some(serenity::all::Nonce::String(s)) => Some(s.as_str()),
                    _ => None,
                },
            ),
        };
        let mut i = to_inbound(raw)?;
        i.category = category;
        i.quoted_text = m.referenced_message.as_ref().and_then(|r| Some(r.content.trim().to_string()).filter(|t| !t.is_empty()).or_else(|| words_of_others(r)));
        i.chat_title = title;
        i.user_name = m.member.as_ref().and_then(|mb| mb.nick.clone()).or_else(|| m.author.global_name.clone()).or_else(|| Some(m.author.name.clone()));
        Some(i)
    }

    /// Every message, before the rules decide whether it opens a turn: a mention of the owner goes in the list that
    /// local apps read (mentions.rs), a message of the owner answers the earlier ones of that channel or thread. Any
    /// other message stops at `concerns`, with no database and no network.
    async fn note_owner_mention(http: &Http, db: &crate::store::Db, m: &Message, fetched: Option<&serenity::all::Channel>) {
        let owner = crate::engine::owner_discord();
        let author_id = m.author.id.to_string();
        let mention_ids: Vec<String> = m.mentions.iter().map(|u| u.id.to_string()).collect();
        if !crate::mentions::concerns(owner, &author_id, &mention_ids, &m.content) {
            return;
        }
        let chan = fetched.and_then(|c| c.clone().guild());
        let is_thread = chan.as_ref().is_some_and(|g| is_thread_kind(u8::from(g.kind)));
        let parent_id = chan.as_ref().filter(|_| is_thread).and_then(|g| g.parent_id);
        // the parent's name costs a call: only for a mention, never for the owner's own messages
        let parent_name = match parent_id.filter(|_| author_id != owner) {
            Some(p) => match p.to_channel(http).await {
                Ok(serenity::all::Channel::Guild(g)) => Some(g.name),
                _ => None,
            },
            None => None,
        };
        let seen = crate::mentions::Seen {
            msg_id: m.id.to_string(),
            guild_id: m.guild_id.map(|g| g.to_string()).or_else(|| chan.as_ref().map(|g| g.guild_id.to_string())),
            channel_id: m.channel_id.to_string(),
            channel_name: chan.as_ref().map(|g| g.name.clone()),
            parent_id: parent_id.map(|p| p.to_string()),
            parent_name,
            author_name: m.member.as_ref().and_then(|mb| mb.nick.clone()).or_else(|| m.author.global_name.clone()).unwrap_or_else(|| m.author.name.clone()),
            author_id,
            author_bot: m.author.bot,
            at: crate::channel::discord_snowflake_ms(m.id.get()),
            text: m.content.clone(),
            mention_ids,
        };
        crate::mentions::observe(db, owner, &seen, crate::store::now_ms());
    }

    pub(super) struct Handler {
        inbox: UnboundedSender<Inbound>,
        account: String,
        own_id: Arc<OnceLock<String>>,
        backfill: Option<Backfill>,
        // ready torna a ogni riconnessione: il recupero si fa una volta sola
        backfilled: AtomicBool,
        recovery: Option<Recovery>,
        mention_patterns: Vec<regex::Regex>,
        status_owners: Vec<String>,
        generation: super::Generation,
        // quanti recuperi sono partiti su questo client: il più recente fa per tutti
        pub(super) recoveries: AtomicU64,
    }

    #[cfg(test)]
    impl Handler {
        pub(super) fn for_test(inbox: UnboundedSender<Inbound>) -> Self {
            let own_id = Arc::new(OnceLock::new());
            let _ = own_id.set("1".to_string());
            Self { inbox, account: "default".into(), own_id, backfill: None, backfilled: AtomicBool::new(false), recovery: None, mention_patterns: vec![], status_owners: vec![], generation: super::Generation::default().next(), recoveries: AtomicU64::new(0) }
        }
    }

    /// Cosa resta da leggere in un recupero: i canali, e i server di cui rifare l'elenco di canali e thread (un elenco non
    /// letto nasconde tutti i suoi canali, e prima non si contava nemmeno).
    #[derive(Default)]
    struct ToRead {
        chans: Vec<(u64, Origin)>,
        guilds: Vec<GuildId>,
    }

    impl ToRead {
        fn is_empty(&self) -> bool {
            self.chans.is_empty() && self.guilds.is_empty()
        }

        fn names(&self) -> Vec<String> {
            self.guilds.iter().map(|g| format!("elenco del server {g}")).chain(self.chans.iter().map(|c| c.0.to_string())).collect()
        }
    }

    /// Un giro di lettura di un recupero.
    struct Pass<'a> {
        rec: &'a Recovery,
        key: &'a str,
        w: Window,
        run: u64,
        abandoned: usize,
        what: String,
    }

    #[derive(Clone, Copy, Default, PartialEq, Debug)]
    pub(super) enum Outcome {
        #[default]
        Read,
        // il canale non c'è o il bot non ci entra: non è un buco
        Denied,
        // rete giù, errore di Discord: si riprova
        Failed,
    }

    pub(super) fn outcome_of(e: &serenity::Error) -> Outcome {
        if no_access(code_of(e)) { Outcome::Denied } else { Outcome::Failed }
    }

    /// La storia di un canale riletta da `w.read`: i messaggi da riprendere in ordine, quelli troppo vecchi per una risposta,
    /// e i conti di ciò che si salta.
    #[derive(Default)]
    pub(super) struct Reread {
        pub fresh: Vec<Message>,
        pub old: std::collections::BTreeSet<u64>,
        pub already: usize,
        pub bots: usize,
        pub outcome: Outcome,
    }

    /// Un errore a metà storia tiene le pagine già lette: ciò che c'era si riprende subito, il resto alla riprova.
    pub(super) async fn reread(http: &Http, db: &crate::store::Db, key: &str, w: Window, ch: u64) -> Reread {
        let mut out = Reread::default();
        let mut all: Vec<Message> = vec![];
        let mut cursor = MessageId::new(snowflake(w.read).max(1));
        loop {
            let page = match ChannelId::new(ch).messages(http, GetMessages::new().after(cursor).limit(100)).await {
                Ok(p) => p,
                Err(e) => {
                    out.outcome = outcome_of(&e);
                    // i canali senza accesso si contano nella riga del recupero: uno per riga erano 3708 righe in due settimane
                    if out.outcome == Outcome::Failed {
                        eprintln!("{key}: recupero del canale {ch} non riuscito: {e}");
                    }
                    break;
                }
            };
            let full = page.len() == 100;
            if let Some(m) = page.iter().map(|m| m.id).max() {
                cursor = m;
            }
            all.extend(page);
            if !full {
                break;
            }
        }
        let keep = to_recover(&all.iter().map(|m| (m.id.get(), m.author.bot)).collect::<Vec<_>>());
        out.bots = all.len() - keep.len();
        all.sort_by_key(|m| m.id);
        for m in all.into_iter().filter(|m| keep.contains(&m.id.get())) {
            // già arrivato prima del buco: ha il suo turno, o un motivo per non averlo
            if crate::store::already_seen(db, key, &m.id.to_string()) {
                out.already += 1;
            } else if snowflake_ms(m.id.get()) < w.from {
                // adesivi, messaggi fissati, thread aperti: non diventano un turno nemmeno dal vivo (`to_inbound`)
                let regular = matches!(m.kind, serenity::all::MessageType::Regular | serenity::all::MessageType::InlineReply);
                if regular && !(m.content.is_empty() && files(&m).next().is_none() && words_of_others(&m).is_none()) {
                    out.old.insert(m.id.get());
                }
            } else {
                out.fresh.push(m);
            }
        }
        out
    }

    impl Handler {
        /// Un handler di un client già sostituito: non consegna niente e chiude la sua sessione col gateway.
        fn retired(&self, ctx: &Context) -> bool {
            if self.generation.current() {
                return false;
            }
            ctx.shard.shutdown_clean();
            true
        }

        /// Rilegge i canali ammessi e i thread attivi dall'ultimo messaggio ricevuto: passa tutto da `message`, quindi
        /// dalla stessa coda e dalle stesse regole; un id già visto la coda lo scarta.
        pub(super) async fn recover(&self, http: &Http, guilds: Vec<GuildId>, rec: &Recovery, waits: &[std::time::Duration]) {
            let key = send_key("discord", &self.account);
            let now = crate::store::now_ms();
            let run = self.recoveries.fetch_add(1, Ordering::SeqCst) + 1;
            // chi è stato lasciato indietro troppe volte, o è ormai fuori dalle 6 ore, si abbandona: con una traccia
            let gave_up = crate::store::expire_skipped(&rec.db, &key, now - RECOVER_MAX_MS);
            for g in gave_up.iter().filter(|g| g.msg_id != crate::store::UNREAD) {
                crate::store::note(&rec.db, "recupero_abbandonato", &format!("{key} messaggio {} canale {} dopo {} tentativi", g.msg_id, g.chat, g.tries));
            }
            let Some(mut w) = recovery_window(&rec.db, &key, now, &gave_up) else { return };
            // prima di leggere: il primo messaggio ripreso sposta `last_seen`, e un riavvio a metà perdeva il resto
            crate::store::mark_unread(&rec.db, &key, w.gap);
            let ids = |chats: &[String], origin: Origin| chats.iter().filter_map(|c| c.parse::<u64>().ok()).map(|c| (c, origin)).collect::<Vec<_>>();
            let mut todo = ToRead { chans: ids(&rec.chats, Origin::RestServer), guilds };
            // Discord non elenca i privati a un bot: si ripassano quelli già visti (turni e scarti)
            todo.chans.extend(ids(&crate::store::dm_chats(&rec.db, &key), Origin::RestPrivate));
            // e i canali dei messaggi lasciati indietro: se non vengono da un elenco, la provenienza resta ignota
            todo.chans.extend(ids(&crate::store::skipped_chats(&rec.db, &key), Origin::RestUnknown));
            let abandoned = gave_up.iter().filter(|g| g.msg_id != crate::store::UNREAD).count();
            let mut lost = Lost::new();
            let mut waits = waits.iter();
            let mut label = "recupero del buco";
            loop {
                w = w.at(crate::store::now_ms());
                let what = format!("{label} dal {}", chrono::DateTime::from_timestamp_millis(w.from).map(|d| d.to_rfc3339()).unwrap_or_default());
                let pass = Pass { rec, key: &key, w, run, abandoned, what };
                todo = self.read_pass(http, &pass, todo, &mut lost).await;
                if todo.is_empty() {
                    break;
                }
                let Some(wait) = waits.next() else { break };
                tokio::time::sleep(*wait).await;
                if self.overtaken(run) {
                    return;
                }
                label = "riprova del recupero";
            }
            if !self.overtaken(run) {
                close_recovery(&rec.db, &key, w.at(crate::store::now_ms()), now, &lost, &todo.names());
            }
        }

        /// Un `ready` più recente (di questo client, o di quello che l'ha sostituito) rilegge la stessa finestra: la tiene
        /// indietro il segno lasciato da questo recupero, che qui si ferma senza toglierlo.
        fn overtaken(&self, run: u64) -> bool {
            !self.generation.current() || self.recoveries.load(Ordering::SeqCst) != run
        }

        /// Un giro di lettura: riprende ciò che trova e torna ciò che non si è letto per un errore vero.
        async fn read_pass(&self, http: &Http, pass: &Pass<'_>, todo: ToRead, lost: &mut Lost) -> ToRead {
            let Pass { rec, key, w, run, abandoned, what } = pass;
            let after = MessageId::new(snowflake(w.read).max(1));
            let ToRead { mut chans, guilds } = todo;
            let mut again = ToRead::default();
            for g in guilds {
                let mut errors = vec![];
                if rec.all_in.contains(&g.to_string()) {
                    match g.channels(http).await {
                        Ok(cs) => chans.extend(cs.values().filter(|c| matches!(c.kind, ChannelType::Text | ChannelType::News) && c.last_message_id.is_some_and(|m| m > after)).map(|c| (c.id.get(), Origin::RestServer))),
                        Err(e) => errors.push(e),
                    }
                }
                match g.get_active_threads(http).await {
                    Ok(t) => chans.extend(t.threads.iter().filter(|c| c.last_message_id.is_some_and(|m| m > after)).map(|c| (c.id.get(), Origin::RestServer))),
                    Err(e) => errors.push(e),
                }
                if let Some(e) = errors.iter().find(|e| outcome_of(e) == Outcome::Failed) {
                    eprintln!("{}: recupero, elenco del server {g} non letto: {e}", self.account);
                    again.guilds.push(g);
                }
            }
            // i saltati si contano: un recupero che tace su ciò che non ha ripreso nasconde il buco
            let (mut n, mut already, mut bots, mut denied, mut old, mut left) = (0, 0, 0, 0, 0, 0);
            for (ch, origin) in merge_origins(chans) {
                // chi l'ha superato rilegge anche i canali che restano: due insieme scaricano due volte gli allegati
                if self.overtaken(*run) {
                    break;
                }
                // il confine della risposta si rifà a ogni canale: il Mac può dormire anche in mezzo a un giro
                let got = reread(http, &rec.db, key, w.at(crate::store::now_ms()), ch).await;
                match got.outcome {
                    Outcome::Read => {}
                    Outcome::Denied => denied += 1,
                    Outcome::Failed => again.chans.push((ch, origin)),
                }
                already += got.already;
                bots += got.bots;
                if !got.old.is_empty() {
                    old += got.old.len();
                    lost.entry(ch).or_default().extend(got.old);
                }
                for m in got.fresh {
                    let id = m.id.to_string();
                    self.handle(http, m, origin).await;
                    // lasciato indietro non è ripassato: si conta a parte e si riprova al recupero seguente
                    if crate::store::is_skipped(&rec.db, key, &id) {
                        left += 1;
                    } else {
                        n += 1;
                    }
                }
            }
            let line = format!(
                "{what}: {n} messaggi ripassati, {left} lasciati indietro (si riprovano al prossimo recupero), {abandoned} abbandonati, {already} già visti, {bots} di bot, {old} troppo vecchi, {} canali o elenchi non letti, {denied} senza accesso",
                again.chans.len() + again.guilds.len()
            );
            eprintln!("{}: {line}", self.account);
            // il tetto di `note` tagliava via proprio i conti in fondo
            crate::store::note_max(&rec.db, "recupero_buco", &format!("{key} {line}"), 400);
            again
        }
    }

    #[serenity::async_trait]
    impl EventHandler for Handler {
        /// Le reazioni arrivano come un Inbound senza testo: `receive` registra quelle del proprietario.
        async fn reaction_add(&self, ctx: Context, r: serenity::all::Reaction) {
            if self.retired(&ctx) {
                return;
            }
            let Some(own) = self.own_id.get() else { return };
            let Some(user) = r.user_id.map(|u| u.to_string()).filter(|u| u != own) else { return };
            let _ = self.inbox.send(Inbound {
                channel: "discord".into(),
                account: self.account.clone(),
                space: r.guild_id.map(|g| g.to_string()),
                chat: r.channel_id.to_string(),
                user,
                chat_type: if r.guild_id.is_some() { "group" } else { "dm" },
                msg_id: Some(r.message_id.to_string()),
                reaction: Some(r.emoji.to_string()),
                ..Default::default()
            });
        }

        /// Collegato o caduto: a un bot caduto gli altri account non cedono i messaggi (route.rs). `ready` lo rimette su.
        async fn shard_stage_update(&self, ctx: Context, e: serenity::gateway::ShardStageUpdateEvent) {
            if self.retired(&ctx) {
                return;
            }
            crate::route::OURS.set_alive("discord", &self.account, e.new == serenity::gateway::ConnectionStage::Connected);
        }

        /// A short drop heals with a Resume, which raises no `ready`: the queue still leaves at once.
        async fn resume(&self, ctx: Context, _e: serenity::all::ResumedEvent) {
            if self.retired(&ctx) {
                return;
            }
            if let Some(rec) = &self.recovery {
                crate::outbox::release_key(&rec.db, &crate::channel::send_key("discord", &self.account));
            }
        }

        async fn ready(&self, ctx: Context, r: Ready) {
            if self.retired(&ctx) {
                return;
            }
            // prima di `own_id`, che apre `handle`: la coda deve sapere quali bot sono nostri per scegliere chi risponde (route.rs)
            crate::route::OURS.register("discord", &self.account, &r.user.id.to_string(), &self.mention_patterns);
            let _ = self.own_id.set(r.user.id.to_string());
            if let Some(rec) = &self.recovery {
                crate::outbox::release_key(&rec.db, &crate::channel::send_key("discord", &self.account));
                self.recover(&ctx.http, r.guilds.iter().map(|g| g.id).collect(), rec, &RECOVER_RETRY).await;
            }
            let Some(rec) = &self.backfill else { return };
            if self.backfilled.swap(true, Ordering::SeqCst) {
                return;
            }
            let mut n = 0;
            for c in &rec.channel_ids {
                let Ok(id) = c.trim_start_matches("channel:").parse::<u64>() else { continue };
                let mut after = MessageId::new(snowflake(rec.from_ms).max(1));
                // a pagine di 100, dal più vecchio: l'ordine dei turni resta quello della chat
                loop {
                    let mut page = match ChannelId::new(id).messages(&ctx.http, GetMessages::new().after(after).limit(100)).await {
                        Ok(p) => p,
                        Err(e) => {
                            eprintln!("{}: recupero di {id} non riuscito: {e}", self.account);
                            break;
                        }
                    };
                    page.sort_by_key(|m| m.id);
                    let full = page.len() == 100;
                    for m in page {
                        after = m.id;
                        if rec.exclude.contains(&m.id.to_string()) {
                            continue;
                        }
                        n += 1;
                        self.handle(&ctx.http, m, Origin::RestUnknown).await;
                    }
                    if !full {
                        break;
                    }
                }
            }
            eprintln!("{}: recuperati {n} messaggi arrivati durante il taglio", self.account);
        }

        /// A thread born under a followed channel changes the context: the agent gets a system line (see `thread_created_line`).
        async fn thread_create(&self, ctx: Context, thread: serenity::all::GuildChannel) {
            let (Some(own), Some(rec), Some(parent)) = (self.own_id.get(), &self.recovery, thread.parent_id) else { return };
            // our own threads (open_thread) are no news for us
            if thread.owner_id.is_some_and(|o| o.to_string() == *own) {
                return;
            }
            let author = match thread.owner_id {
                Some(o) => o.to_user(&ctx.http).await.map(|u| format!("{} ({})", u.global_name.clone().unwrap_or(u.name.clone()), u.id)).unwrap_or_else(|_| o.to_string()),
                None => "qualcuno".into(),
            };
            let channel = match parent.to_channel(&ctx.http).await {
                Ok(serenity::all::Channel::Guild(g)) => format!("#{}", g.name),
                _ => parent.to_string(),
            };
            // a thread started from a message shares its id with the starter; a forum post has it too
            let first = thread.id.message(&ctx.http, MessageId::new(thread.id.get())).await.ok().map(|m| m.content);
            let line = thread_created_line(&author, &channel, &thread.name, first.as_deref());
            note_thread_created(&rec.db, &send_key("discord", &self.account), &parent.to_string(), &thread.id.to_string(), &line);
        }

        async fn message(&self, ctx: Context, m: Message) {
            if self.retired(&ctx) {
                return;
            }
            self.handle(&ctx.http, m, Origin::Gateway).await;
        }
    }

    impl Handler {
        /// Il corpo di `message`, con la provenienza: il recupero passa da qui, stesse regole e stessa coda del gateway.
        pub(super) async fn handle(&self, http: &Http, m: Message, origin: Origin) {
            let Some(own) = self.own_id.get() else { return };
            // il canale padre serve solo per i thread; la cache è spenta, quindi si chiede a Discord
            let fetched = m.channel(http).await.ok();
            if let Some(rec) = &self.recovery {
                note_owner_mention(http, &rec.db, &m, fetched.as_ref()).await;
            }
            let Some(mut i) = build_inbound(&self.account, own, &m, fetched, origin, &self.mention_patterns, self.recovery.as_ref().map(|r| &r.db)) else { return };
            // Anche una risposta senza menzione toglie il verde, prima delle regole che decidono se aprire un turno.
            if i.space.as_deref() == Some(crate::status_dots::guild())
                && self.status_owners.contains(&i.user)
            {
                if let (Some(rec), Some(thread)) = (&self.recovery, &i.thread) {
                    let (db, thread, msg_id) = (rec.db.clone(), thread.clone(), m.id.to_string());
                    tokio::task::spawn_blocking(move || crate::status_dots::observe_owner(&db, &thread, &msg_id));
                }
            }
            // un thread prende la categoria del suo canale: senza, nei thread di un #nome-con-jarvis valeva la regola «*»
            if i.thread.is_some() && i.category.is_none() && !i.own {
                if let Ok(id) = i.chat.parse::<u64>() {
                    if let Ok(serenity::all::Channel::Guild(g)) = ChannelId::new(id).to_channel(http).await {
                        i.category = g.parent_id.map(|p| p.to_string());
                    }
                }
            }
            // i nostri allegati si contano e basta; quelli degli altri si scaricano per l'agente
            if !i.own {
                for (a, forwarded) in files(&m) {
                    // a GET can be repeated: one fallen connection must not cost the file
                    let got = match a.download().await {
                        Err(_) => a.download().await,
                        ok => ok,
                    };
                    match got {
                        Ok(bytes) => {
                            let ext = std::path::Path::new(&a.filename).extension().and_then(|e| e.to_str()).map(str::to_string);
                            let ext = ext.unwrap_or_else(|| crate::media::ext_for(a.content_type.as_deref(), "bin"));
                            i.media.extend(if forwarded { crate::media::save_forwarded(&bytes, &ext) } else { crate::media::save(&bytes, &ext) });
                        }
                        Err(e) => {
                            eprintln!("{}: allegato {} non scaricato: {e}", self.account, a.filename);
                            // the agent must know there was a file: without the line it answered as if there were none
                            let text = if forwarded { i.cited_text.get_or_insert_default() } else { &mut i.text };
                            if !text.is_empty() {
                                text.push('\n');
                            }
                            text.push_str(&missing_attachment_line(&a.filename));
                        }
                    }
                }
            }
            let _ = self.inbox.send(i);
        }
    }

    pub struct Discord {
        // «default» per Jarvis, «visione» per il secondo bot: chi riceve è chi risponde
        account: String,
        name: String,
        // il token arriva dalla config del nostro processo all'aggancio
        token: String,
        http: Arc<Http>,
        shards: Arc<Mutex<Option<Arc<serenity::gateway::ShardManager>>>>,
        stopping: Arc<AtomicBool>,
        backfill: Option<Backfill>,
        recovery: Option<Recovery>,
        mention_patterns: Vec<regex::Regex>,
        status_owners: Vec<String>,
    }

    fn code_of(e: &serenity::Error) -> Option<isize> {
        match e {
            serenity::Error::Http(serenity::http::HttpError::UnsuccessfulRequest(r)) => Some(r.error.code),
            _ => None,
        }
    }

    fn failure(e: serenity::Error) -> SendResult {
        let (status, code) = match &e {
            serenity::Error::Http(serenity::http::HttpError::UnsuccessfulRequest(r)) => (Some(r.status_code.as_u16()), Some(r.error.code)),
            _ => (None, None),
        };
        if super::permanent_failure(status, code) { SendResult::permanent(e) } else { SendResult::err(e) }
    }

    fn too_large(e: &serenity::Error) -> bool {
        matches!(e, serenity::Error::Http(serenity::http::HttpError::UnsuccessfulRequest(r)) if r.status_code.as_u16() == 413)
    }

    impl Discord {
        /// Il testo a pezzi; con l'id di consegna ogni pezzo porta il suo `nonce` con `enforce_nonce`: Discord rimanda il
        /// messaggio già creato invece di farne un secondo (un rinvio dopo un crash a metà invio, entro pochi minuti).
        async fn send_text(&self, chat: &str, text: &str, thread: Option<&str>, delivery: Option<&str>) -> SendResult {
            let id = match self.target(chat, thread).await {
                Ok(id) => id,
                Err(r) => return r,
            };
            let closed = self.closed_and_archived(id).await;
            let sent = self.post_text(id, text, delivery).await;
            if closed {
                self.rearchive(id).await;
            }
            sent
        }

        /// A thread closed on request and still archived: nobody wrote in it since, so what we post must not reopen it.
        async fn closed_and_archived(&self, id: u64) -> bool {
            let Some(rec) = &self.recovery else { return false };
            if !crate::status_dots::was_closed(&rec.db, &id.to_string()) {
                return false;
            }
            matches!(ChannelId::new(id).to_channel(&self.http).await, Ok(serenity::all::Channel::Guild(g)) if g.thread_metadata.is_some_and(|m| m.archived))
        }

        async fn rearchive(&self, id: u64) {
            if let Err(e) = ChannelId::new(id).edit_thread(&self.http, serenity::builder::EditThread::new().archived(true)).await {
                eprintln!("{}: thread {id} chiuso e rimasto aperto, ci riprova il giro dei pallini: {e}", self.account);
                if let Some(rec) = &self.recovery {
                    crate::status_dots::request_close(&rec.db, &id.to_string());
                }
            }
        }

        async fn post_text(&self, id: u64, text: &str, delivery: Option<&str>) -> SendResult {
            // dell'invio resta l'id del primo pezzo
            let mut first = None;
            for (i, c) in chunks(text, MAX).into_iter().enumerate() {
                let mut sent = ChannelId::new(id).send_message(&self.http, with_nonce(CreateMessage::new().content(c.clone()), delivery, i)).await;
                // un thread archiviato: si riapre e si scrive lì, mai nel canale
                if sent.as_ref().err().and_then(code_of) == Some(ARCHIVED) && self.unarchive(id).await {
                    sent = ChannelId::new(id).send_message(&self.http, with_nonce(CreateMessage::new().content(c), delivery, i)).await;
                }
                match sent {
                    Ok(m) => {
                        first.get_or_insert(m.id.get().to_string());
                    }
                    Err(e) => return failure(e),
                }
            }
            first.map_or_else(SendResult::ok, SendResult::ok_id)
        }

        async fn send_attachment(&self, chat: &str, path: &str, caption: &str, thread: Option<&str>, delivery: Option<&str>) -> SendResult {
            let id = match self.target(chat, thread).await {
                Ok(id) => id,
                Err(r) => return r,
            };
            let closed = self.closed_and_archived(id).await;
            let sent = self.post_attachment(id, chat, path, caption, thread, delivery).await;
            if closed {
                self.rearchive(id).await;
            }
            sent
        }

        async fn post_attachment(&self, id: u64, chat: &str, path: &str, caption: &str, thread: Option<&str>, delivery: Option<&str>) -> SendResult {
            // il file sparito non torna: ritentare non serve
            let file = match CreateAttachment::path(path).await {
                Ok(f) => f,
                Err(e) => return SendResult::permanent(format!("{path}: {e}")),
            };
            // la didascalia oltre il limite va in messaggi a parte, dopo il file
            let mut parts = chunks(caption, MAX).into_iter();
            let mut msg = with_nonce(CreateMessage::new().add_file(file), delivery, 0);
            if let Some(first) = parts.next() {
                msg = msg.content(first);
            }
            let first = match ChannelId::new(id).send_message(&self.http, msg).await {
                Ok(m) => m.id.get().to_string(),
                // il file non passerà mai: il testo sì, con una riga che dice quale file è rimasto qui
                Err(e) if too_large(&e) => {
                    let name = std::path::Path::new(path).file_name().map_or_else(|| path.to_string(), |n| n.to_string_lossy().into_owned());
                    let mb = std::fs::metadata(path).map(|m| m.len() as f64 / 1_048_576.0).unwrap_or(0.0);
                    let note = format!("(allegato non mandato: {name}, {mb:.1} MB, oltre il limite di Discord)");
                    let text = if caption.trim().is_empty() { note } else { format!("{caption}\n\n{note}") };
                    return self.send_text(chat, &text, thread, delivery).await;
                }
                Err(e) => return failure(e),
            };
            for (i, c) in parts.enumerate() {
                if let Err(e) = ChannelId::new(id).send_message(&self.http, with_nonce(CreateMessage::new().content(c), delivery, i + 1)).await {
                    return failure(e);
                }
            }
            SendResult::ok_id(first)
        }

        async fn unarchive(&self, id: u64) -> bool {
            match ChannelId::new(id).edit_thread(&self.http, serenity::builder::EditThread::new().archived(false)).await {
                Ok(_) => true,
                Err(e) => {
                    eprintln!("{}: thread {id} archiviato e non riaperto: {e}", self.account);
                    false
                }
            }
        }

        /// «user:<id>» è un privato con la persona, come nei target di OpenClaw: il canale si apre al primo invio.
        async fn target(&self, chat: &str, thread: Option<&str>) -> Result<u64, SendResult> {
            let target = thread.unwrap_or(chat);
            match target.strip_prefix("user:").map(str::parse::<u64>) {
                Some(Ok(u)) => serenity::model::id::UserId::new(u).create_dm_channel(&self.http).await.map(|c| c.id.get()).map_err(SendResult::err),
                Some(Err(_)) => Err(SendResult::permanent("id utente non valido")),
                None => target.strip_prefix("channel:").unwrap_or(target).parse::<u64>().map_err(|_| SendResult::permanent("id canale non valido")),
            }
        }

        pub fn new(account: &str, token: &str) -> Self {
            Self {
                account: account.into(),
                name: send_key("discord", account),
                token: token.into(),
                http: Arc::new(Http::new(token)),
                shards: Arc::new(Mutex::new(None)),
                stopping: Arc::new(AtomicBool::new(false)),
                backfill: None,
                recovery: None,
                mention_patterns: vec![],
                status_owners: vec![],
            }
        }

        /// Pattern non validi si scartano con un avviso: uno sbagliato non deve spegnere il canale.
        pub fn with_mention_patterns(mut self, patterns: &[String]) -> Self {
            self.mention_patterns = patterns.iter().filter_map(|p| regex::Regex::new(p).map_err(|e| eprintln!("{}: pattern di menzione non valido {p}: {e}", self.account)).ok()).collect();
            self
        }

        pub fn with_status_owners(mut self, owners: Vec<String>) -> Self {
            self.status_owners = owners;
            self
        }

        #[cfg(test)]
        pub(crate) fn with_http(mut self, http: serenity::all::Http) -> Self {
            self.http = Arc::new(http);
            self
        }

        pub fn with_recovery(mut self, r: Recovery) -> Self {
            self.recovery = Some(r);
            self
        }

        pub fn with_backfill(mut self, r: Option<Backfill>) -> Self {
            self.backfill = r;
            self
        }
    }

    #[async_trait]
    impl Channel for Discord {
        fn name(&self) -> &str {
            &self.name
        }

        async fn start(&self, inbox: UnboundedSender<Inbound>) -> Result<(), String> {
            let intents = GatewayIntents::GUILDS | GatewayIntents::GUILD_MESSAGES | GatewayIntents::MESSAGE_CONTENT | GatewayIntents::DIRECT_MESSAGES | GatewayIntents::GUILD_MESSAGE_REACTIONS | GatewayIntents::DIRECT_MESSAGE_REACTIONS;
            let (token, account, backfill, patterns, recovery) = (self.token.clone(), self.account.clone(), self.backfill.clone(), self.mention_patterns.clone(), self.recovery.clone());
            let status_owners = self.status_owners.clone();
            let generations = super::Generation::default();
            let build = move || {
                let handler = Handler { inbox: inbox.clone(), account: account.clone(), own_id: Arc::default(), backfill: backfill.clone(), backfilled: AtomicBool::new(false), recovery: recovery.clone(), mention_patterns: patterns.clone(), status_owners: status_owners.clone(), generation: generations.next(), recoveries: AtomicU64::new(0) };
                serenity::Client::builder(token.clone(), intents).event_handler(handler)
            };
            // il primo client si costruisce qui: un token rifiutato si dice all'avvio
            let mut client = build().await.map_err(|e| e.to_string())?;
            let (name, shards, stopping) = (self.name.clone(), Arc::clone(&self.shards), Arc::clone(&self.stopping));
            tokio::spawn(async move {
                loop {
                    let manager = client.shard_manager.clone();
                    *shards.lock().unwrap() = Some(manager.clone());
                    let n = name.clone();
                    let run = tokio::spawn(async move {
                        if let Err(e) = client.start().await {
                            eprintln!("{n}: {e}");
                        }
                    });
                    // serenity si riconnette da solo; questo è il paracadute per quando la sua riconnessione si pianta
                    let mut watch = AckWatch::new(std::time::Instant::now());
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                        if stopping.load(Ordering::SeqCst) || run.is_finished() {
                            break;
                        }
                        let latency = manager.runners.lock().await.values().next().and_then(|r| r.latency);
                        if watch.observe(latency, std::time::Instant::now()) {
                            eprintln!("{name}: nessun ACK degli heartbeat da {} s, rifaccio la connessione", STALE.as_secs());
                            break;
                        }
                    }
                    if stopping.load(Ordering::SeqCst) {
                        return;
                    }
                    // la chiusura gentile può restare appesa su un socket morto: ha 10 s, poi si butta tutto
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), manager.shutdown_all()).await;
                    run.abort();
                    client = loop {
                        match build().await {
                            Ok(c) => break c,
                            Err(e) => {
                                eprintln!("{name}: {e}");
                                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                            }
                        }
                    };
                }
            });
            Ok(())
        }

        async fn open_thread(&self, chat: &str, title: &str) -> Result<(String, String), SendResult> {
            let id = self.target(chat, None).await?;
            // la chat è già un thread: un discorso nuovo resta lì, senza chiedere a Discord ciò che rifiuterebbe
            if let Ok(serenity::all::Channel::Guild(g)) = ChannelId::new(id).to_channel(&self.http).await {
                if is_thread_kind(u8::from(g.kind)) {
                    return Err(SendResult::permanent("la chat è già un thread"));
                }
            }
            let b = serenity::builder::CreateThread::new(title).kind(ChannelType::PublicThread).auto_archive_duration(serenity::all::AutoArchiveDuration::OneWeek);
            let t = ChannelId::new(id).create_thread(&self.http, b).await.map_err(|e| {
                if thread_open_permanent(code_of(&e)) { SendResult::permanent(e) } else { SendResult::err(e) }
            })?;
            Ok((t.id.to_string(), format!("https://discord.com/channels/{}/{}", t.guild_id, t.id)))
        }

        async fn open_thread_on(&self, chat: &str, message: &str, title: &str) -> Result<(String, String), SendResult> {
            let Ok(msg) = message.parse::<u64>() else { return self.open_thread(chat, title).await };
            let id = self.target(chat, None).await?;
            let b = serenity::builder::CreateThread::new(title).auto_archive_duration(serenity::all::AutoArchiveDuration::OneWeek);
            match ChannelId::new(id).create_thread_from_message(&self.http, MessageId::new(msg), b).await {
                Ok(t) => Ok((t.id.to_string(), format!("https://discord.com/channels/{}/{}", t.guild_id, t.id))),
                // the message already has its thread, and on Discord that thread carries the message's id
                Err(e) if code_of(&e) == Some(THREAD_EXISTS) => {
                    let guild = match ChannelId::new(id).to_channel(&self.http).await {
                        Ok(serenity::all::Channel::Guild(g)) => g.guild_id.to_string(),
                        _ => "@me".into(),
                    };
                    Ok((message.to_string(), format!("https://discord.com/channels/{guild}/{message}")))
                }
                // message deleted, channel without threads on messages, missing permission: a plain thread, never lost
                Err(_) => self.open_thread(chat, title).await,
            }
        }

        async fn send(&self, chat: &str, text: &str, thread: Option<&str>) -> SendResult {
            self.send_text(chat, text, thread, None).await
        }

        async fn send_once(&self, chat: &str, text: &str, thread: Option<&str>, delivery: &str) -> SendResult {
            self.send_text(chat, text, thread, Some(delivery)).await
        }

        fn capabilities(&self) -> crate::channel::Capabilities {
            crate::channel::Capabilities { edits: true, reacts: true }
        }

        async fn show_activity(&self, chat: &str, thread: Option<&str>, msg_id: Option<&str>, s: Activity) {
            let Ok(id) = self.target(chat, thread).await else { return };
            let ch = ChannelId::new(id);
            let msg = msg_id.and_then(|m| m.parse::<u64>().ok()).map(MessageId::new);
            // come OpenClaw: 👀 su Jarvis, 🎯 su Visione appena arriva, poi ✅ o ❌ a lavoro finito
            let ack = ReactionType::Unicode(if self.account == "visione" { "🎯" } else { "👀" }.into());
            match (s, msg) {
                (Activity::Received, m) => {
                    let _ = ch.broadcast_typing(&self.http).await;
                    if let Some(m) = m {
                        let _ = self.http.create_reaction(ch, m, &ack).await;
                    }
                }
                (Activity::Typing, _) => {
                    let _ = ch.broadcast_typing(&self.http).await;
                }
                (Activity::Working, Some(m)) => {
                    let _ = self.http.create_reaction(ch, m, &ReactionType::Unicode("⏳".into())).await;
                }
                (Activity::Working, None) => {
                    let _ = ch.broadcast_typing(&self.http).await;
                }
                (finish_text, Some(m)) => {
                    let _ = self.http.delete_reaction_me(ch, m, &ack).await;
                    let _ = self.http.delete_reaction_me(ch, m, &ReactionType::Unicode("⏳".into())).await;
                    let outcome = ReactionType::Unicode(if finish_text == Activity::Done { "✅" } else { "❌" }.into());
                    let _ = self.http.create_reaction(ch, m, &outcome).await;
                }
                _ => {}
            }
        }

        async fn progress(&self, chat: &str, thread: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
            let ch = ChannelId::new(self.target(chat, thread).await.ok()?);
            let text: String = text.chars().take(MAX).collect();
            match handle.and_then(|h| h.parse::<u64>().ok()) {
                Some(m) => {
                    let edit = serenity::builder::EditMessage::new().content(text);
                    ch.edit_message(&self.http, MessageId::new(m), edit).await.ok().map(|m| m.id.get().to_string())
                }
                None => ch.send_message(&self.http, with_nonce(CreateMessage::new().content(text), None, 0)).await.ok().map(|m| m.id.get().to_string()),
            }
        }

        async fn progress_end(&self, chat: &str, thread: Option<&str>, handle: &str) {
            let (Ok(id), Ok(m)) = (self.target(chat, thread).await, handle.parse::<u64>()) else { return };
            let _ = ChannelId::new(id).delete_message(&self.http, MessageId::new(m)).await;
        }

        async fn send_file(&self, chat: &str, path: &str, caption: &str, thread: Option<&str>) -> SendResult {
            self.send_attachment(chat, path, caption, thread, None).await
        }

        async fn send_file_once(&self, chat: &str, path: &str, caption: &str, thread: Option<&str>, delivery: &str) -> SendResult {
            self.send_attachment(chat, path, caption, thread, Some(delivery)).await
        }
        async fn stop(&self) {
            self.stopping.store(true, Ordering::SeqCst);
            let shards = self.shards.lock().unwrap().take();
            if let Some(s) = shards {
                s.shutdown_all().await;
            }
        }
    }
}

#[cfg(feature = "discord")]
pub use live::Discord;

#[cfg(test)]
mod tests {
    use super::*;

    fn raw<'a>(author: &'a str, channel: &'a str, parent: Option<&'a str>, guild: Option<&'a str>, text: &'a str) -> Raw<'a> {
        Raw { account: "default", own_id: "me", author, bot: false, channel, parent, guild, text, mentions: &[], reply_to: None, attachments: 0, cited: None, msg_id: "1", mention_patterns: &[], sent_here: true }
    }

    #[test]
    fn a_file_over_the_server_limit_is_not_retried_for_fifty_minutes() {
        assert!(permanent_failure(Some(413), Some(0)), "HTTP 413 non ha codice JSON: prima era un errore da ritentare");
        assert!(permanent_failure(Some(403), Some(50013)), "i codici di sempre restano");
        assert!(!permanent_failure(Some(500), Some(0)), "un 5xx si ritenta");
        assert!(!permanent_failure(None, None), "rete giù: si ritenta");
    }

    #[test]
    fn a_rebuilt_client_retires_every_older_handler() {
        let root = Generation::default();
        let first = root.next();
        assert!(first.current());
        let second = root.next();
        let third = root.next();
        assert!(!first.current() && !second.current(), "le sessioni vecchie non consegnano più niente");
        assert!(third.current(), "solo l'ultimo client parla");
    }

    #[test]
    fn a_message_in_a_thread_stays_tied_to_its_channel() {
        let m = to_inbound(raw("u", "t1", Some("c1"), Some("g"), "ciao")).unwrap();
        assert_eq!((m.chat.as_str(), m.thread.as_deref(), m.chat_type, m.space.as_deref()), ("c1", Some("t1"), "group", Some("g")));
    }

    #[test]
    fn a_channel_listed_as_private_and_as_server_is_recovered_as_server() {
        let merged = merge_origins(vec![(9, Origin::RestPrivate), (3, Origin::RestPrivate), (9, Origin::RestServer), (3, Origin::RestPrivate)]);
        assert_eq!(merged, vec![(3, Origin::RestPrivate), (9, Origin::RestServer)]);
    }

    #[test]
    fn place_of_never_files_a_server_message_as_private() {
        // il GET riesce: il server si legge dal canale, anche se il thread era fra i privati già visti
        assert_eq!(place_of(None, Some(Some(77)), Origin::RestServer), Place::Server(77));
        assert_eq!(place_of(None, Some(Some(77)), Origin::RestPrivate), Place::Server(77));
        // canale illeggibile: da un elenco di server o di provenienza ignota non si prende (niente server = niente gruppo)
        assert_eq!(place_of(None, None, Origin::RestServer), Place::Unknown);
        assert_eq!(place_of(None, None, Origin::RestUnknown), Place::Unknown);
        // un privato vero resta un privato
        for (cg, o) in [(Some(None), Origin::RestPrivate), (Some(None), Origin::RestUnknown), (None, Origin::Gateway)] {
            assert_eq!(place_of(None, cg, o), Place::Dm);
        }
        // dal gateway il guild_id del messaggio basta
        assert_eq!(place_of(Some(5), None, Origin::Gateway), Place::Server(5));
    }

    // Message e canale come li deserializza serenity da Discord: un messaggio riletto via REST non ha `guild_id`
    #[cfg(feature = "discord")]
    fn rest_message(channel: &str, guild: Option<&str>) -> serenity::all::Message {
        rest_message_id("900", channel, guild)
    }

    #[cfg(feature = "discord")]
    fn rest_message_id(id: &str, channel: &str, guild: Option<&str>) -> serenity::all::Message {
        serde_json::from_value(serde_json::json!({
            "id": id, "channel_id": channel, "guild_id": guild, "content": "ciao", "timestamp": "2026-11-05T00:25:00.000000+00:00",
            "edited_timestamp": null, "tts": false, "mention_everyone": false, "mentions": [], "mention_roles": [],
            "attachments": [], "embeds": [], "pinned": false, "type": 0,
            "author": { "id": "42", "username": "owner", "discriminator": "0", "avatar": null }
        }))
        .unwrap()
    }

    #[cfg(feature = "discord")]
    fn thread_of_server_77(channel: &str) -> serenity::all::Channel {
        serde_json::from_value(serde_json::json!({
            "id": channel, "guild_id": "77", "type": 11, "name": "lavoro", "parent_id": "55", "position": 0, "permission_overwrites": []
        }))
        .unwrap()
    }

    /// Barra (15/11): un canale di testo porta la sua categoria; un thread no (la legge `handle` dal canale padre).
    #[cfg(feature = "discord")]
    #[test]
    fn a_text_channel_carries_its_category_a_thread_does_not() {
        use super::live::build_inbound;
        let text: serenity::all::Channel = serde_json::from_value(serde_json::json!({
            "id": "123", "guild_id": "77", "type": 0, "name": "mario-con-jarvis", "parent_id": "900", "position": 0, "permission_overwrites": []
        }))
        .unwrap();
        let i = build_inbound("default", "me", &rest_message("123", Some("77")), Some(text), Origin::Gateway, &[], None).unwrap();
        assert_eq!((i.chat.as_str(), i.category.as_deref(), i.thread.as_deref()), ("123", Some("900"), None));
        let t = build_inbound("default", "me", &rest_message("123", Some("77")), Some(thread_of_server_77("123")), Origin::Gateway, &[], None).unwrap();
        assert_eq!((t.chat.as_str(), t.category.as_deref()), ("55", None), "il padre di un thread è un canale, non la categoria");
    }

    #[cfg(feature = "discord")]
    fn dm_channel(channel: &str) -> serenity::all::Channel {
        serde_json::from_value(serde_json::json!({
            "id": channel, "type": 1, "recipients": [{ "id": "42", "username": "owner", "discriminator": "0", "avatar": null }]
        }))
        .unwrap()
    }

    // l'accettazione della card, dal codice che gira nel servizio: build_inbound (come `handle`) e poi `receive` (come il
    // gestore). Un messaggio recuperato (senza guild_id) in un thread di un server fa un turno di gruppo, non entra nella
    // conversazione del proprietario; se il canale non si legge non si prende e non si segna visto, così il recupero seguente
    // lo riprende davvero.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn a_recovered_message_without_guild_id_in_a_server_channel_stays_a_group() {
        use super::live::build_inbound;
        use crate::rules::{Group, Rules};
        // TurnQueue::new cambia il tetto dei turni per tutto il processo: si aspetta che i test del motore finiscano
        let _one = crate::engine::tests::SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let db = crate::store::open(":memory:").unwrap();
        let outbox = std::sync::Arc::new(crate::outbox::Outbox::new(db.clone(), std::collections::HashMap::new(), None));
        // come la config viva: il proprietario, e il gruppo ammesso solo nel suo server (77)
        let rules = Rules {
            owners: vec!["discord:42".into()],
            groups: vec![Group { channel: "discord".into(), space: Some("77".into()), chat: "*".into(), active: true, ..Default::default() }],
            ..Default::default()
        };
        let q = crate::turn::TurnQueue::new(db.clone(), outbox, crate::turn::TurnConfig { cmd: vec!["/bin/cat".into()], max_seconds: 7200 }, rules);
        let build = |ch: Option<serenity::all::Channel>, o: Origin| build_inbound("default", "me", &rest_message("123", None), ch, o, &[], None);
        let key = "discord:default:55:123";
        let owner_conv = |i: &Inbound| crate::engine::conv_key(key, true, i.chat_type);
        let turns = || -> Vec<(String, String)> {
            let c = db.lock().unwrap();
            let mut st = c.prepare("SELECT chat_type, chat FROM turns ORDER BY id").unwrap();
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect()
        };

        // canale illeggibile, provenienza server o ignota: non si prende e non si segna visto
        assert!(build(None, Origin::RestServer).is_none());
        assert!(build(None, Origin::RestUnknown).is_none());
        assert!(turns().is_empty());
        assert!(crate::store::last_seen(&db, "discord").is_none(), "il messaggio scartato non sposta il recupero");

        // il recupero seguente legge il canale: lo stesso messaggio ora fa il suo turno, di gruppo, nella chat del thread
        let i = build(Some(thread_of_server_77("123")), Origin::RestServer).unwrap();
        assert_eq!((i.chat_type, i.space.as_deref(), i.chat.as_str(), i.thread.as_deref()), ("group", Some("77"), "55", Some("123")));
        assert_eq!(owner_conv(&i), key);
        assert!(q.receive(&i), "ammesso dalle regole del gruppo, non un doppione");
        // l'elenco dei privati da solo non basta: senza il canale letto non si sa se è un thread registrato male
        assert!(build(None, Origin::RestPrivate).is_none());
        q.idle().await;
        assert_eq!(turns(), vec![("group".to_string(), "55".to_string())]);
        // ripassato ancora: ora sì, un doppione
        assert!(!q.receive(&i));

        // dal gateway il messaggio ha il suo guild_id anche se il canale non si legge
        let i = build_inbound("default", "me", &rest_message("123", Some("77")), None, Origin::Gateway, &[], None).unwrap();
        assert_eq!((i.chat_type, i.space.as_deref()), ("group", Some("77")));

        // un privato vero resta un privato, con la conversazione del proprietario
        for (ch, o) in [(Some(dm_channel("123")), Origin::RestPrivate), (Some(dm_channel("123")), Origin::RestUnknown)] {
            let i = build(ch, o).unwrap();
            assert_eq!(i.chat_type, "dm");
            assert_eq!(owner_conv(&i), crate::engine::OWNER_CONV);
        }
    }

    #[test]
    fn own_and_empty_messages_stay_out_other_bots_get_in() {
        assert!(to_inbound(raw("me", "c", None, None, "x")).unwrap().own);
        assert!(to_inbound(raw("u", "c", None, None, "")).is_none());
        // solo un'immagine: entra, e i nostri screenshot si contano nell'ombra
        assert!(to_inbound(Raw { attachments: 1, ..raw("u", "c", None, None, "") }).is_some());
        assert!(to_inbound(Raw { attachments: 1, ..raw("me", "c", None, None, "") }).unwrap().own);
        assert!(to_inbound(Raw { bot: true, ..raw("altro", "c", None, None, "x") }).unwrap().from_bot);
    }

    /// 27/11 8:30, #visite-e-conversioni: il report l'ha scritto `report-visite` col token del bot, senza passare da qui. Era
    /// un messaggio «nostro» senza testo e non entrava nel registro: alla domanda del proprietario Jarvis ha chiesto «quale numero?».
    #[test]
    fn a_bot_message_posted_from_outside_the_service_keeps_its_text_and_thread() {
        let i = to_inbound(Raw { sent_here: false, ..raw("me", "t", Some("c"), Some("g"), "Visite ieri: 412, conversioni 9") }).unwrap();
        assert!(i.own);
        assert_eq!((i.chat.as_str(), i.thread.as_deref(), i.chat_type, i.text.as_str()), ("c", Some("t"), "group", "Visite ieri: 412, conversioni 9"));
        // un invio di questo servizio resta un'eco muta, come prima
        let ours = to_inbound(raw("me", "t", Some("c"), Some("g"), "x")).unwrap();
        assert!(ours.own && ours.text.is_empty() && ours.thread.is_none());
        assert!(crate::outbox::delivery_id(1, 2).starts_with(NONCE_PREFIX));
        // solo un messaggio normale dal gateway senza il nostro nonce è di fuori; la storia e i messaggi di sistema no
        assert!(!sent_here(true, true, None));
        assert!(sent_here(true, true, Some("jcs18f3a0")));
        assert!(!sent_here(true, true, Some("altro")));
        assert!(sent_here(true, false, None), "thread rinominato o creato: eco muta");
        assert!(sent_here(false, true, None), "recupero dalla storia: il nonce non c'è");
    }

    #[test]
    fn a_mention_or_a_reply_to_the_bot_counts_as_mention() {
        let me = ["me".to_string()];
        assert!(to_inbound(Raw { mentions: &me, ..raw("u", "c", None, Some("g"), "x") }).unwrap().mentioned);
        assert!(to_inbound(Raw { reply_to: Some("me"), ..raw("u", "c", None, Some("g"), "x") }).unwrap().mentioned);
        assert!(!to_inbound(raw("u", "c", None, Some("g"), "x")).unwrap().mentioned);
        let pats = [regex::Regex::new(r"(?:<@&42>|@Jarvis\b)").unwrap()];
        assert!(to_inbound(Raw { mention_patterns: &pats, ..raw("u", "c", None, Some("g"), "ehi <@&42> guarda") }).unwrap().mentioned);
        assert!(to_inbound(Raw { mention_patterns: &pats, ..raw("u", "c", None, Some("g"), "@Jarvis riprendi") }).unwrap().mentioned);
        assert!(!to_inbound(Raw { mention_patterns: &pats, ..raw("u", "c", None, Some("g"), "@Jarvisone") }).unwrap().mentioned);
    }

    /// Both used to be dropped as empty messages: only text, files and the message replied to were read.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn forwarded_messages_and_cards_arrive_as_the_words_of_others() {
        use super::live::build_inbound;
        let arrives = |fields: serde_json::Value| {
            let mut m = history_message(900, "5", "", false);
            m.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            let channel = serde_json::from_value(server_channel("5", 900)).unwrap();
            build_inbound("default", "me", &serde_json::from_value(m).unwrap(), Some(channel), Origin::Gateway, &[regex::Regex::new("@Jarvis").unwrap()], None)
        };
        let snapshot = |content: &str| serde_json::json!({ "message": { "content": content, "timestamp": "2026-12-31T08:00:00.000000+00:00", "edited_timestamp": null,
            "mentions": [], "mention_roles": [], "attachments": [], "embeds": [], "type": 0, "flags": 0 } });
        let card = |kind: &str| serde_json::json!([{ "type": kind, "title": "Backup fallito", "description": "disco pieno",
            "fields": [{ "name": "Host", "value": "nas", "inline": true }], "footer": { "text": "monitor" } }]);

        let i = arrives(serde_json::json!({ "message_snapshots": [snapshot("@Jarvis stop")] })).expect("a forwarded message is not empty");
        assert_eq!((i.text.as_str(), i.cited_text.as_deref()), ("", Some("Messaggio inoltrato: @Jarvis stop")));
        assert!(!i.mentioned, "a name inside the words of others calls nobody");

        let i = arrives(serde_json::json!({ "embeds": card("rich") })).expect("a card is not an empty message");
        assert_eq!((i.text.as_str(), i.cited_text.as_deref()), ("", Some("Scheda allegata: Backup fallito\ndisco pieno\nHost: nas\nmonitor")));

        let i = arrives(serde_json::json!({ "content": "guarda https://x.it", "embeds": card("link") })).unwrap();
        assert_eq!((i.text.as_str(), i.cited_text), ("guarda https://x.it", None), "the preview of a link is nobody's message");
        assert!(arrives(serde_json::json!({})).is_none(), "still empty");

        // a reply to an alert says which alert
        let mut alert = history_message(899, "5", "", true);
        alert["embeds"] = card("rich");
        let i = arrives(serde_json::json!({ "content": "sistema", "type": 19, "referenced_message": alert })).unwrap();
        assert!(i.quoted_text.unwrap().contains("Backup fallito"));
    }

    /// The file of a forwarded message is saved with its mark; one that does not arrive is named among the words of others.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn a_forwarded_file_is_never_taken_for_the_writers_own() {
        use std::io::{Read, Write};
        crate::media::set_dir(std::env::temp_dir().join(format!("jc-attachments-{}", std::process::id())).join("in"));
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut s in server.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let status = if String::from_utf8_lossy(&buf[..n]).contains("/gone") { "404 Not Found" } else { "200 OK" };
                let _ = write!(s, "HTTP/1.1 {status}\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
            }
        });
        let file = |n: u64, name: &str| serde_json::json!({ "id": n.to_string(), "filename": name, "size": 2, "url": format!("{url}/{name}"), "proxy_url": url });
        let id = at_ms(crate::store::now_ms());
        let http = fake_discord(move |_, _| (200, server_channel("5", id).to_string()));
        let mut m = history_message(id, "5", "", false);
        m["message_snapshots"] = serde_json::json!([{ "message": { "content": "", "timestamp": "2026-12-31T08:00:00.000000+00:00", "edited_timestamp": null, "mentions": [],
            "mention_roles": [], "attachments": [file(1, "voice.ogg"), file(2, "gone.pdf")], "embeds": [], "type": 0, "flags": 0 } }]);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Inbound>();
        super::live::Handler::for_test(tx).handle(&http, serde_json::from_value(m).unwrap(), Origin::RestServer).await;
        let got = rx.recv().await.unwrap();
        assert_eq!(got.text, "");
        assert_eq!(got.cited_text.unwrap(), format!("Messaggio inoltrato: [solo allegati]\n{}", missing_attachment_line("gone.pdf")));
        assert!(got.media.len() == 1 && crate::media::is_forwarded(&got.media[0]), "{:?}", got.media);
    }

    /// ACK che non arrivano più (la latenza resta ferma, o non c'è mai stata): dopo STALE si riconnette.
    #[test]
    fn a_missing_heartbeat_ack_triggers_a_reconnect() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut w = AckWatch::new(t0);
        let ms = |n| Some(Duration::from_millis(n));
        // battiti regolari: la latenza cambia a ogni ACK
        assert!(!w.observe(ms(80), t0 + Duration::from_secs(41)));
        assert!(!w.observe(ms(83), t0 + Duration::from_secs(82)));
        // la rete cambia, gli ACK smettono: la latenza resta 83 ms
        assert!(!w.observe(ms(83), t0 + Duration::from_secs(82 + 120)));
        assert!(w.observe(ms(83), t0 + Duration::from_secs(82 + 150)));
        // un client nuovo che non riceve mai il primo ACK
        let mut fresh = AckWatch::new(t0);
        assert!(!fresh.observe(None, t0 + Duration::from_secs(60)));
        assert!(fresh.observe(None, t0 + Duration::from_secs(151)));
    }

    /// Il recupero riprende i messaggi di persone, anche se un bot ha postato dopo: a decidere cosa è già gestito è
    /// l'elenco dei visti, non la risposta di un bot (04/11: un post di Jarvis nel canale copriva tutto ciò che c'era prima).
    #[test]
    fn the_gap_recovery_keeps_people_messages_even_with_a_bot_post_after_them() {
        // 11 e 14 sono bot: 10, 12, 13 e 15 sono di persone e restano tutti, in ordine
        assert_eq!(to_recover(&[(13, false), (10, false), (11, true), (12, false), (14, true), (15, false)]), vec![10, 12, 13, 15]);
        assert_eq!(to_recover(&[(20, false), (21, false)]), vec![20, 21]);
        assert!(to_recover(&[(30, true)]).is_empty());
        let now = 100 * 3_600_000;
        assert_eq!(recover_from(None, None, now), None);
        let all_at = |t: i64| Some(Window { gap: t, read: t, from: t });
        assert_eq!(recover_from(Some(now - 3_600_000), None, now), all_at(now - 3_600_000));
        // oltre le 6 ore si rilegge tutto ma si risponde solo da lì; oltre i 7 giorni non si rilegge nemmeno
        assert_eq!(recover_from(Some(now - 48 * 3_600_000), None, now), Some(Window { gap: now - 48 * 3_600_000, read: now - 48 * 3_600_000, from: now - RECOVER_MAX_MS }));
        assert_eq!(recover_from(Some(now - 30 * 86_400_000), None, now), Some(Window { gap: now - 30 * 86_400_000, read: now - RECOVER_LOOK_MS, from: now - RECOVER_MAX_MS }));
        // un segno fermo da giorni: prima dell'ultimo visto si rilegge solo finché i visti fanno fede, o ciò che ha già avuto
        // risposta sembrerebbe perso
        let stuck = recover_from(Some(now - 60_000), Some(now - 72 * 3_600_000), now).unwrap();
        assert_eq!((stuck.gap, stuck.read), (now - 72 * 3_600_000, now - 47 * 3_600_000));
        // il Mac ha dormito 5 ore fra il giro e la sua riprova: il confine della risposta si sposta, il buco no
        let w = recover_from(Some(now - 2 * 3_600_000), None, now).unwrap();
        assert_eq!(w.at(now + 5 * 3_600_000), Window { gap: w.gap, read: w.read, from: now - 3_600_000 });
        // un messaggio lasciato indietro tira indietro la finestra, anche se è l'unica cosa che c'è
        assert_eq!(recover_from(Some(now - 60_000), Some(now - 3_600_000), now), all_at(now - 3_600_000));
        assert_eq!(recover_from(None, Some(now - 3_600_000), now), all_at(now - 3_600_000));
        assert_eq!(recover_from(Some(now - 3_600_000), Some(now - 60_000), now), all_at(now - 3_600_000));
    }

    fn logged(db: &crate::store::Db, what: &str) -> Vec<String> {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT detail FROM log WHERE what = ?1 ORDER BY rowid").unwrap();
        q.query_map([what], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    fn seen_at(db: &crate::store::Db, key: &str, t: i64) {
        db.lock().unwrap().execute("INSERT INTO seen (channel, msg_id, t) VALUES (?1, ?2, ?2)", (key, t)).unwrap();
    }

    fn at_ms(ms: i64) -> u64 {
        snowflake(ms) + 1
    }

    // 30/11: Mac in clamshell dalle 12:02 alle 19:25. La fascia oltre le 6 ore si perdeva e nessuno lo sapeva.
    #[test]
    fn a_gap_over_six_hours_is_written_with_its_interval_and_its_channels() {
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        let gap = now - 8 * 3_600_000;
        seen_at(&db, "discord", gap);
        let w = recovery_window(&db, "discord", now, &[]).unwrap();
        assert_eq!((w.gap, w.read, w.from), (gap, gap, now - RECOVER_MAX_MS));
        let old = [at_ms(gap + 60_000), at_ms(gap + 120_000)];
        let lost = Lost::from([(55, old.into())]);

        crate::store::mark_unread(&db, "discord", w.gap);
        close_recovery(&db, "discord", w, now, &lost, &[]);
        let rows = logged(&db, "recupero_incompleto");
        let iso = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert!(rows[0].starts_with(&format!("discord tagliato dal {} al {}: 2 messaggi di persone", iso(w.gap), iso(w.from))), "{rows:?}");
        assert!(rows[0].contains("55 x2"), "il canale si deve sapere: {rows:?}");
        // detti una volta: il recupero seguente non li riconta, e il segno non c'è più
        assert!(old.iter().all(|id| crate::store::already_seen(&db, "discord", &id.to_string())));
        assert!(crate::store::oldest_skipped(&db, "discord").is_none());
    }

    // Una notte zitta (nessuno scrive dalle 23 alle 8) taglia la finestra ma non perde niente: 2 dei 4 tagli misurati dal 05/11.
    #[test]
    fn a_quiet_night_is_not_an_incomplete_recovery() {
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        seen_at(&db, "discord:visione", now - 9 * 3_600_000);
        let w = recovery_window(&db, "discord:visione", now, &[]).unwrap();
        assert!(w.gap < w.from, "finestra tagliata");
        close_recovery(&db, "discord:visione", w, now, &Lost::new(), &[]);
        assert!(logged(&db, "recupero_incompleto").is_empty());
        // oltre ciò che si rilegge invece non si sa: si dice
        let w = recover_from(Some(now - 10 * 86_400_000), None, now).unwrap();
        close_recovery(&db, "discord:visione", w, now, &Lost::new(), &[]);
        let rows = logged(&db, "recupero_incompleto");
        assert!(rows.len() == 1 && rows[0].contains("non riletto"), "{rows:?}");
    }

    // 26/11 18:57: 17-30 canali non letti a rete giù, poi un messaggio dal vivo sposta l'ultimo visto e quei canali non si
    // rileggevano più. Il segno tiene indietro la finestra finché un recupero li legge, e allora la riga non manca più.
    #[test]
    fn unread_channels_hold_the_window_until_a_recovery_reads_them() {
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        let gap = now - 2 * 3_600_000;
        seen_at(&db, "discord", gap);
        let w = recovery_window(&db, "discord", now, &[]).unwrap();
        crate::store::mark_unread(&db, "discord", w.gap);
        close_recovery(&db, "discord", w, now, &Lost::new(), &["55".into(), "elenco del server 77".into()]);
        let rows = logged(&db, "recupero_incompleto");
        assert!(rows.len() == 1 && rows[0].starts_with("discord non letti dal ") && rows[0].contains("2 canali o elenchi") && rows[0].contains("55, elenco del server 77"), "{rows:?}");

        // traffico vivo dopo: la finestra del recupero seguente parte ancora dal buco, e non c'è un canale finto da leggere
        assert!(crate::store::first_seen(&db, "discord", "altro"));
        let again = recovery_window(&db, "discord", crate::store::now_ms(), &[]).unwrap();
        assert_eq!((again.gap, again.from), (gap, gap));
        assert!(crate::store::skipped_chats(&db, "discord").iter().all(|c| c.parse::<u64>().is_err()));
        // il segno non scade a tentativi, per quanti recuperi falliscano
        for _ in 0..2 * crate::store::SKIP_MAX_TRIES {
            crate::store::mark_unread(&db, "discord", again.gap);
        }
        assert!(crate::store::expire_skipped(&db, "discord", now - RECOVER_MAX_MS).is_empty());
        // un altro account che legge tutto non chiude questo
        crate::store::read_through(&db, "discord:visione");
        assert_eq!(logged(&db, "recupero_incompleto").len(), 1);

        // letto tutto: riga ripresa, finestra dall'ultimo visto
        close_recovery(&db, "discord", again, crate::store::now_ms(), &Lost::new(), &[]);
        assert!(logged(&db, "recupero_incompleto").is_empty());
        assert_eq!(logged(&db, "recupero_ripreso"), rows);
        assert_eq!(recovery_window(&db, "discord", crate::store::now_ms(), &[]).map(|w| w.gap), crate::store::last_seen(&db, "discord"));
    }

    // 26/11 17:10 -> 27/11 01:03: il segno è ormai fuori dalle 6 ore. La finestra riparte lo stesso da lì, per contare cosa manca,
    // e si risponde dalle 6 ore: non dall'ultimo visto, che nel frattempo è andato avanti.
    #[test]
    fn an_unfinished_recovery_older_than_six_hours_is_still_counted() {
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        let since = now - 8 * 3_600_000;
        crate::store::mark_unread(&db, "discord", since);
        seen_at(&db, "discord", now - 60_000);
        let gave_up = crate::store::expire_skipped(&db, "discord", now - RECOVER_MAX_MS);
        assert_eq!(gave_up.iter().map(|g| g.msg_id.as_str()).collect::<Vec<_>>(), [crate::store::UNREAD]);
        assert_eq!(recovery_window(&db, "discord", now, &gave_up), Some(Window { gap: since, read: since, from: now - RECOVER_MAX_MS }));
        // chi è stato abbandonato per i tentativi, dentro le 6 ore, non tira indietro niente
        let tired = [crate::store::Skipped { chat: "1".into(), msg_id: "2".into(), since: now - 3_600_000, tries: crate::store::SKIP_MAX_TRIES }];
        assert_eq!(recovery_window(&db, "discord", now, &tired).map(|w| w.gap), Some(now - 60_000));
    }

    // Visione: 18-25 canali «non letti» a ogni recupero erano tutti 50001 Missing Access.
    #[test]
    fn a_channel_without_access_is_not_an_unread_one() {
        assert!([10003, 50001, 50013, 50008, 50024].into_iter().all(|c| no_access(Some(c))));
        // rete giù, 5xx e corpo illeggibile (-1): buchi veri
        assert!(!no_access(None) && !no_access(Some(0)) && !no_access(Some(-1)));
    }

    /// Un Discord finto: `answer` riceve il percorso della richiesta (`/channels/5/messages?after=…`) e quante volte è già stato
    /// chiesto quel percorso (senza i parametri), e torna stato e corpo.
    #[cfg(feature = "discord")]
    fn fake_discord(answer: impl Fn(&str, usize) -> (u16, String) + Send + 'static) -> serenity::all::Http {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.local_addr().unwrap());
        std::thread::spawn(move || {
            let mut asked: std::collections::HashMap<String, usize> = Default::default();
            for mut s in server.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let path = req.split_whitespace().nth(1).unwrap_or("").trim_start_matches("/api/v10").to_string();
                let times = asked.entry(path.split('?').next().unwrap_or("").to_string()).or_default();
                let (code, body) = answer(&path, *times);
                *times += 1;
                let _ = write!(s, "HTTP/1.1 {code} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            }
        });
        serenity::http::HttpBuilder::new("t").proxy(base).ratelimiter_disabled(true).build()
    }

    /// A fake Discord holding one thread (id 5) the way the real one does: a message posted in it reopens it.
    /// Returns its address, whether the thread is archived, and the writes it received in order.
    #[cfg(feature = "discord")]
    #[allow(clippy::type_complexity)]
    fn fake_thread() -> (String, std::sync::Arc<std::sync::Mutex<(bool, String, Vec<String>)>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.local_addr().unwrap());
        let state = std::sync::Arc::new(std::sync::Mutex::new((false, "lavoro".to_string(), Vec::new())));
        let shared = state.clone();
        std::thread::spawn(move || {
            for s in server.incoming().flatten() {
                let mut reader = BufReader::new(s);
                let (mut request, mut line, mut length) = (String::new(), String::new(), 0usize);
                reader.read_line(&mut request).unwrap();
                while reader.read_line(&mut line).unwrap() > 2 {
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap();
                    }
                    line.clear();
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                let mut t = shared.lock().unwrap();
                let answer = if request.starts_with("POST") && request.contains("/messages") {
                    t.0 = false;
                    t.2.push(format!("message {}", body["content"].as_str().unwrap_or("")));
                    history_message(at_ms(crate::store::now_ms()), "5", "x", true)
                } else {
                    if request.starts_with("PATCH") {
                        if let Some(a) = body["archived"].as_bool() {
                            t.0 = a;
                            t.2.push(format!("archived {a}"));
                        }
                        if let Some(n) = body["name"].as_str() {
                            t.1 = n.to_string();
                        }
                    }
                    serde_json::json!({ "id": "5", "guild_id": crate::status_dots::guild(), "type": 11, "name": t.1, "parent_id": "9", "position": 0, "permission_overwrites": [],
                        "thread_metadata": { "archived": t.0, "auto_archive_duration": 1440, "archive_timestamp": "2026-12-26T00:00:00+00:00", "locked": false } })
                };
                drop(t);
                let answer = answer.to_string();
                let _ = write!(reader.into_inner(), "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len());
            }
        });
        (base, state)
    }

    // @covers CHTHREAD-06
    // 20/12 15:12: «thread chiudi» archived, then «Chiuso.» one second later reopened the thread; 26/12 22:22: an
    // automatic notice did it again.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn a_close_asked_during_a_turn_happens_after_the_answer_and_holds() {
        use crate::status_dots::{TEST_API, defer_close, run_pending_closes};
        let (base, thread) = fake_thread();
        TEST_API.with(|b| *b.borrow_mut() = base.clone());
        let db = crate::store::open(":memory:").unwrap();
        db.lock().unwrap().execute("INSERT INTO turns(key,channel,chat,thread,chat_type,text,status,created) VALUES('k','discord','9','5','group','chiudi','pending',0)", []).unwrap();
        // more accounts than are connected: the close runs alone, without the dots round after it
        let dots: crate::status_dots::Config = serde_json::from_value(serde_json::json!({ "enabled": true, "guildId": crate::status_dots::guild() })).unwrap();
        let dots = crate::status_dots::Config { accounts: usize::MAX, ..dots };
        let home = std::env::temp_dir().join(format!("jc-deferred-close-{}", std::process::id()));
        let serve = || run_pending_closes(&db, &dots, "t", "default", &home);
        let discord = super::live::Discord::new("default", "t")
            .with_http(serenity::http::HttpBuilder::new("t").proxy(base).ratelimiter_disabled(true).build())
            .with_recovery(Recovery { db: db.clone(), chats: vec![], all_in: vec![] });
        let channels = std::collections::HashMap::from([("discord".to_string(), std::sync::Arc::new(discord) as std::sync::Arc<dyn Channel>)]);
        let outbox = crate::outbox::Outbox::new(db.clone(), channels, None);
        let say = |text: &str, origin: &str| {
            outbox.enqueue(crate::outbox::Message { channel: "discord", chat: "9", thread: Some("5"), text, origin, media: None }).unwrap();
        };

        assert!(defer_close(&db, "5"));
        serve();
        say("Chiuso.", "turno:1");
        db.lock().unwrap().execute("UPDATE turns SET status='done'", []).unwrap();
        serve();
        assert!(thread.lock().unwrap().2.is_empty(), "closed with the answer still queued");
        outbox.tick().await;
        serve();
        assert_eq!(thread.lock().unwrap().2, ["message Chiuso.", "archived true"]);
        assert!(thread.lock().unwrap().0);

        say("È diventata una card.", "card:1");
        outbox.tick().await;
        assert!(thread.lock().unwrap().0, "an automatic notice reopened the closed thread");

        // a person writes there (Discord reopens it): what we answer leaves it open
        thread.lock().unwrap().0 = false;
        say("Riprendo.", "turno:2");
        outbox.tick().await;
        assert!(!thread.lock().unwrap().0);
        let _ = std::fs::remove_dir_all(home);
    }

    #[cfg(feature = "discord")]
    fn history_message(id: u64, channel: &str, content: &str, bot: bool) -> serde_json::Value {
        serde_json::json!({
            "id": id.to_string(), "channel_id": channel, "content": content, "timestamp": "2026-11-05T00:25:00.000000+00:00",
            "edited_timestamp": null, "tts": false, "mention_everyone": false, "mentions": [], "mention_roles": [],
            "attachments": [], "embeds": [], "pinned": false, "type": 0,
            "author": { "id": "42", "username": "owner", "discriminator": "0", "avatar": null, "bot": bot }
        })
    }

    #[cfg(feature = "discord")]
    fn server_channel(id: &str, last: u64) -> serde_json::Value {
        serde_json::json!({ "id": id, "guild_id": "77", "type": 0, "name": "lavoro", "position": 0, "permission_overwrites": [], "last_message_id": last.to_string() })
    }

    #[cfg(feature = "discord")]
    const BOOM: &str = r#"{"code":0,"message":"boom"}"#;
    #[cfg(feature = "discord")]
    const QUICK: [std::time::Duration; 2] = [std::time::Duration::from_millis(20), std::time::Duration::from_millis(20)];

    /// Un account con la sua coda: chi consuma annota i visti, come `receive`.
    #[cfg(feature = "discord")]
    fn recovering() -> (super::live::Handler, Recovery, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let db = crate::store::open(":memory:").unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Inbound>();
        let got = std::sync::Arc::new(std::sync::Mutex::new(vec![]));
        let (queue, seen) = (got.clone(), db.clone());
        tokio::spawn(async move {
            while let Some(i) = rx.recv().await {
                let id = i.msg_id.unwrap_or_default();
                if crate::store::first_seen(&seen, "discord", &id) {
                    queue.lock().unwrap().push(id);
                }
            }
        });
        (super::live::Handler::for_test(tx), Recovery { db, chats: vec!["5".into()], all_in: vec!["77".into()] }, got)
    }

    // 26/11 18:57, dal codice che gira nel servizio: il canale 5 e l'elenco del server 77 falliscono per la rete, poi passano.
    // Prima il canale si contava e basta, l'elenco nemmeno: i messaggi di entrambi erano persi.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn a_recovery_retries_what_the_network_refused_and_closes_clean() {
        let now = crate::store::now_ms();
        let (five, nine) = (at_ms(now - 3_600_000), at_ms(now - 1_800_000));
        let http = fake_discord(move |path, times| match path.split('?').next().unwrap() {
            "/channels/5/messages" if times < 2 => (500, BOOM.into()),
            "/guilds/77/channels" if times < 1 => (500, BOOM.into()),
            "/channels/5/messages" => (200, serde_json::json!([history_message(five, "5", "a", false)]).to_string()),
            "/channels/9/messages" => (200, serde_json::json!([history_message(nine, "9", "b", false)]).to_string()),
            "/channels/5" => (200, server_channel("5", five).to_string()),
            "/channels/9" => (200, server_channel("9", nine).to_string()),
            "/guilds/77/channels" => (200, serde_json::json!([server_channel("9", nine)]).to_string()),
            _ => (200, r#"{"threads":[],"members":[]}"#.into()),
        });
        let (h, rec, got) = recovering();
        seen_at(&rec.db, "discord", now - 2 * 3_600_000);
        h.recover(&http, vec![serenity::all::GuildId::new(77)], &rec, &QUICK).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let mut ids = got.lock().unwrap().clone();
        ids.sort();
        assert_eq!(ids, [five.to_string(), nine.to_string()], "ripresi tutti e due, una volta sola");
        assert!(logged(&rec.db, "recupero_incompleto").is_empty());
        assert!(crate::store::oldest_skipped(&rec.db, "discord").is_none(), "letto tutto, il segno non c'è più");
        let passes = logged(&rec.db, "recupero_buco");
        assert_eq!(passes.len(), 3, "{passes:?}");
        assert!(passes[0].contains("2 canali o elenchi non letti, 0 senza accesso") && passes[1].contains("riprova del recupero") && passes[2].contains("0 canali o elenchi non letti"), "{passes:?}");
    }

    // An attachment whose download falls once is taken at the second try; one that falls twice, or that Discord refuses
    // twice, is named in the text, and the page of the refusal is not handed over as the file.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn an_attachment_is_tried_twice_and_a_lost_one_is_named_to_the_agent() {
        use std::io::{Read, Write};
        use std::sync::atomic::Ordering;
        // set once per process: a folder of its own, never removed under another test
        crate::media::set_dir(std::env::temp_dir().join(format!("jc-attachments-{}", std::process::id())).join("in"));
        // drops the first `falls` connections, then answers `status` with a body
        let files = |falls: usize, status: &'static str| {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/f", server.local_addr().unwrap());
            let asked = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let count = asked.clone();
            std::thread::spawn(move || {
                for mut s in server.incoming().flatten() {
                    let _ = s.read(&mut [0u8; 4096]);
                    if count.fetch_add(1, Ordering::SeqCst) >= falls {
                        let _ = write!(s, "HTTP/1.1 {status}\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
                    }
                }
            });
            (url, asked)
        };
        let ((once, once_asked), (gone, gone_asked), (refused, refused_asked)) = (files(1, "200 OK"), files(usize::MAX, "200 OK"), files(0, "404 Not Found"));
        let id = at_ms(crate::store::now_ms());
        let http = fake_discord(move |_, _| (200, server_channel("5", id).to_string()));
        let mut m = history_message(id, "5", "guarda", false);
        let file = |n: u64, name: &str, url: &str| serde_json::json!({ "id": n.to_string(), "filename": name, "size": 2, "url": url, "proxy_url": url });
        m["attachments"] = serde_json::json!([file(1, "once.png", &once), file(2, "gone.pdf", &gone), file(3, "refused.png", &refused)]);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Inbound>();
        super::live::Handler::for_test(tx).handle(&http, serde_json::from_value(m).unwrap(), Origin::RestServer).await;
        let got = rx.recv().await.unwrap();
        assert_eq!(got.text, format!("guarda\n{}\n{}", missing_attachment_line("gone.pdf"), missing_attachment_line("refused.png")));
        assert_eq!([&once_asked, &gone_asked, &refused_asked].map(|n| n.load(Ordering::SeqCst)), [2, 2, 2]);
        assert_eq!(got.media.len(), 1, "only the file that arrived: {:?}", got.media);
    }

    // La rete non torna entro le riprove, e intanto arriva altro: il recupero seguente riparte dallo stesso punto.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn a_recovery_that_gives_up_says_so_and_the_next_one_reads_the_same_gap() {
        let now = crate::store::now_ms();
        let five = at_ms(now - 3_600_000);
        let down = fake_discord(|path, _| if path.starts_with("/channels/5/") { (500, BOOM.into()) } else { (200, if path.contains("threads") { r#"{"threads":[],"members":[]}"#.into() } else { "[]".into() }) });
        let up = fake_discord(move |path, _| match path.split('?').next().unwrap() {
            "/channels/5/messages" => (200, serde_json::json!([history_message(five, "5", "a", false)]).to_string()),
            "/channels/5" => (200, server_channel("5", five).to_string()),
            "/guilds/77/channels" => (200, "[]".into()),
            _ => (200, r#"{"threads":[],"members":[]}"#.into()),
        });
        let (h, rec, got) = recovering();
        seen_at(&rec.db, "discord", now - 2 * 3_600_000);
        let guilds = || vec![serenity::all::GuildId::new(77)];
        h.recover(&down, guilds(), &rec, &QUICK).await;
        let rows = logged(&rec.db, "recupero_incompleto");
        assert!(rows.len() == 1 && rows[0].contains("1 canali o elenchi") && rows[0].ends_with("(5)"), "{rows:?}");
        // un messaggio dal vivo altrove sposta l'ultimo visto
        assert!(crate::store::first_seen(&rec.db, "discord", "vivo"));
        h.recover(&up, guilds(), &rec, &QUICK).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(*got.lock().unwrap(), [five.to_string()]);
        assert!(logged(&rec.db, "recupero_incompleto").is_empty() && crate::store::oldest_skipped(&rec.db, "discord").is_none());
        assert_eq!(logged(&rec.db, "recupero_ripreso"), rows);
    }

    // Due `ready` ravvicinati, o un client rifatto: il recupero superato si ferma e non toglie il segno all'altro. E un segno
    // ormai oltre le 6 ore non è un messaggio abbandonato.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn an_overtaken_recovery_stops_without_closing_for_the_other() {
        let now = crate::store::now_ms();
        let http = fake_discord(|path, times| match path.split('?').next().unwrap() {
            // la prima lettura fallisce, la riprova passerebbe: se il superato la facesse, chiuderebbe per l'altro
            "/channels/5/messages" if times < 1 => (500, BOOM.into()),
            "/channels/5/messages" | "/guilds/77/channels" => (200, "[]".into()),
            _ => (200, r#"{"threads":[],"members":[]}"#.into()),
        });
        let (h, rec, _got) = recovering();
        crate::store::mark_unread(&rec.db, "discord", now - 7 * 3_600_000);
        seen_at(&rec.db, "discord", now - 2 * 3_600_000);
        let slow = [std::time::Duration::from_millis(400)];
        let newer = async {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            h.recoveries.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        };
        tokio::join!(h.recover(&http, vec![serenity::all::GuildId::new(77)], &rec, &slow), newer);
        assert_eq!(crate::store::oldest_skipped(&rec.db, "discord"), Some(now - 7 * 3_600_000), "il segno resta, dal punto più vecchio");
        assert_eq!(logged(&rec.db, "recupero_buco").len(), 1, "niente riprova dopo essere stato superato");
        assert!(logged(&rec.db, "recupero_abbandonato").is_empty());
    }

    // Errore alla seconda pagina: i 100 già letti si riprendono subito, la riprova prende il resto senza doppioni.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn an_error_halfway_through_a_channel_keeps_the_pages_already_read() {
        let now = crate::store::now_ms();
        let first = at_ms(now - 3_600_000);
        let last = first + 200;
        let http = fake_discord(move |path, times| match path.split('?').next().unwrap() {
            "/channels/5/messages" => match times {
                0 | 2 => (200, serde_json::Value::from((0..100).rev().map(|i| history_message(first + i, "5", "a", false)).collect::<Vec<_>>()).to_string()),
                1 => (500, BOOM.into()),
                _ => (200, serde_json::json!([history_message(last, "5", "z", false)]).to_string()),
            },
            "/channels/5" => (200, server_channel("5", last).to_string()),
            "/guilds/77/channels" => (200, "[]".into()),
            _ => (200, r#"{"threads":[],"members":[]}"#.into()),
        });
        let (h, rec, got) = recovering();
        seen_at(&rec.db, "discord", now - 2 * 3_600_000);
        h.recover(&http, vec![], &rec, &QUICK).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let ids = got.lock().unwrap().clone();
        assert_eq!((ids.len(), ids.first(), ids.last()), (101, Some(&first.to_string()), Some(&last.to_string())));
        let passes = logged(&rec.db, "recupero_buco");
        assert!(passes[0].contains(": 100 messaggi ripassati") && passes[1].contains(": 1 messaggi ripassati") && passes[1].contains("100 già visti"), "{passes:?}");
    }

    // Il giro di lettura vero, dalla risposta di Discord al conto: senza accesso, errore vero, messaggi vecchi e nuovi.
    #[cfg(feature = "discord")]
    #[tokio::test]
    async fn the_reading_of_a_channel_tells_no_access_from_a_real_error_and_old_from_new() {
        use super::live::{reread, Outcome};
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        let w = recover_from(Some(now - 8 * 3_600_000), None, now).unwrap();
        let message = |id: u64, bot: bool| history_message(id, "3", "ciao", bot);
        let (old, seen, new, bot) = (at_ms(now - 7 * 3_600_000), at_ms(now - 2 * 3_600_000), at_ms(now - 3_600_000), at_ms(now - 60_000));
        assert!(crate::store::first_seen(&db, "discord", &seen.to_string()));
        // un adesivo e un messaggio fissato, di una persona e oltre le 6 ore: nessuno li avrebbe visti nemmeno dal vivo
        let sticker = history_message(old + 1, "3", "", false);
        let mut pinned = history_message(old + 2, "3", "", false);
        pinned["type"] = 6.into();
        let mut renamed = history_message(old + 3, "3", "nome nuovo", false);
        renamed["type"] = 4.into();
        // a forwarded message has no text of its own and counts as one of theirs
        let mut forwarded = history_message(old + 4, "3", "", false);
        forwarded["message_snapshots"] = serde_json::json!([{ "message": { "content": "letto?", "timestamp": "2026-12-31T08:00:00.000000+00:00", "edited_timestamp": null,
            "mentions": [], "mention_roles": [], "attachments": [], "embeds": [], "type": 0, "flags": 0 } }]);
        let history = serde_json::json!([message(bot, true), message(new, false), message(seen, false), forwarded, renamed, pinned, sticker, message(old, false)]).to_string();
        let http = fake_discord(move |path, _| match path.split('?').next().unwrap() {
            "/channels/1/messages" => (403, r#"{"code":50001,"message":"Missing Access"}"#.into()),
            "/channels/2/messages" => (500, BOOM.into()),
            _ => (200, history.clone()),
        });
        assert_eq!(reread(&http, &db, "discord", w, 1).await.outcome, Outcome::Denied);
        assert_eq!(reread(&http, &db, "discord", w, 2).await.outcome, Outcome::Failed);
        let got = reread(&http, &db, "discord", w, 3).await;
        assert_eq!(got.outcome, Outcome::Read);
        assert_eq!(got.fresh.iter().map(|m| m.id.get()).collect::<Vec<_>>(), [new], "si risponde solo entro le 6 ore");
        assert_eq!(got.old.into_iter().collect::<std::collections::BTreeSet<_>>(), [old, old + 4].into(), "più vecchio: contato, senza turno");
        assert_eq!((got.already, got.bots), (1, 1));
        // rete giù: nessuno ascolta
        let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let http = serenity::http::HttpBuilder::new("t").proxy(format!("http://{dead}")).ratelimiter_disabled(true).build();
        assert_eq!(reread(&http, &db, "discord", w, 3).await.outcome, Outcome::Failed);
    }

    // Il Mac spento più di due giorni: il primo messaggio di un altro canale non deve togliere l'ultimo visto di Discord.
    #[test]
    fn the_last_seen_of_an_account_survives_the_two_day_cleanup() {
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        seen_at(&db, "discord", now - 4 * 86_400_000);
        seen_at(&db, "discord", now - 3 * 86_400_000);
        assert!(crate::store::first_seen(&db, "whatsapp", "w1"));
        assert_eq!(crate::store::last_seen(&db, "discord"), Some(now - 3 * 86_400_000));
        let left: i64 = db.lock().unwrap().query_row("SELECT count(*) FROM seen WHERE channel = 'discord'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 1, "resta solo il più recente");
    }

    // Un messaggio lasciato indietro (server ignoto) si riprova davvero al recupero seguente anche dopo altro traffico: dalle
    // stesse funzioni che usa `recover` (finestra, visti, annotazione, build_inbound). Prima la finestra ripartiva dall'ultimo
    // messaggio visto (un'altra risposta, anche la nostra) e quello lasciato indietro non si rileggeva più.
    #[cfg(feature = "discord")]
    #[test]
    fn a_skipped_message_is_retried_by_the_next_recovery_even_after_other_traffic() {
        use super::live::build_inbound;
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        // il messaggio A è stato scritto un'ora fa
        let a_ms = now - 3_600_000;
        let a_id = (((a_ms - 1_420_070_400_000) as u64) << 22).to_string();
        let a = rest_message_id(&a_id, "123", None);
        let key = "discord";
        let build = |ch: Option<serenity::all::Channel>| build_inbound("default", "me", &a, ch, Origin::RestServer, &[], Some(&db));

        // A: canale illeggibile, lasciato indietro, e annotato
        assert!(build(None).is_none());
        assert!(crate::store::is_skipped(&db, key, &a_id));
        assert!(recovery_window(&db, key, now, &[]).is_some_and(|w| w.from <= a_ms), "da solo tira indietro la finestra");

        // poi arriva altro (un messaggio vivo, o la nostra risposta): l'ultimo visto è adesso
        assert!(crate::store::first_seen(&db, key, "altro"));
        let last = crate::store::last_seen(&db, key).unwrap();
        assert!(last >= now);
        let w = recovery_window(&db, key, crate::store::now_ms(), &[]).unwrap().from;
        assert!(w < last && w <= a_ms, "la finestra include ancora A, anche dopo altro traffico: {w} vs {a_ms}");
        assert_eq!(crate::store::skipped_chats(&db, key), ["123"], "e si rilegge il suo canale");
        // ripassato e ancora illeggibile: un tentativo in più, sempre annotato una volta sola
        assert!(build(None).is_none());
        assert_eq!(crate::store::oldest_skipped(&db, key), Some(a_ms - 1));

        // preso con il canale letto: la finestra va avanti, fino all'ultimo visto
        assert!(build(Some(thread_of_server_77("123"))).is_some());
        assert!(!crate::store::is_skipped(&db, key, &a_id));
        assert_eq!(recovery_window(&db, key, crate::store::now_ms(), &[]).map(|w| w.from), Some(last));
        assert!(crate::store::skipped_chats(&db, key).is_empty());
    }

    // Lasciato indietro troppe volte, o troppo vecchio perché il recupero lo raggiunga: si rinuncia, e chi chiama lo sa.
    #[test]
    fn a_message_skipped_too_often_or_too_old_is_given_up_with_a_trace() {
        let db = crate::store::open(":memory:").unwrap();
        let now = crate::store::now_ms();
        crate::store::skip(&db, "discord", "c1", "m1", now - 60_000);
        crate::store::skip(&db, "discord", "c2", "vecchio", now - RECOVER_MAX_MS - 1);
        assert_eq!(crate::store::expire_skipped(&db, "discord", now - RECOVER_MAX_MS).iter().map(|s| s.msg_id.as_str()).collect::<Vec<_>>(), ["vecchio"]);
        for _ in 1..crate::store::SKIP_MAX_TRIES {
            assert!(crate::store::expire_skipped(&db, "discord", now - RECOVER_MAX_MS).is_empty(), "ancora nei tentativi");
            crate::store::skip(&db, "discord", "c1", "m1", now - 60_000);
        }
        let gone = crate::store::expire_skipped(&db, "discord", now - RECOVER_MAX_MS);
        assert_eq!((gone.len(), gone[0].tries), (1, crate::store::SKIP_MAX_TRIES));
        assert!(crate::store::oldest_skipped(&db, "discord").is_none());
        // un altro account non si tocca
        crate::store::skip(&db, "discord:visione", "c1", "m1", now);
        assert!(crate::store::is_skipped(&db, "discord:visione", "m1") && !crate::store::is_skipped(&db, "discord", "m1"));
    }

    #[test]
    fn the_snowflake_starts_at_the_right_instant() {
        // an id built from the Discord epoch plus 1792344696330 ms, with an arbitrary worker/sequence tail
        let id: u64 = ((1792344696330u64 - 1_420_070_400_000) << 22) | 7;
        assert!(snowflake(1792344696330) <= id && id < snowflake(1792344696331));
    }

    #[test]
    fn a_created_thread_reaches_the_agent_turn_as_a_system_line() {
        let dir = std::env::temp_dir().join(format!("jc-thread-evt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let line = thread_created_line("Ada (42)", "#marketing", "Idee video", Some("partiamo\ndal reel"));
        note_thread_created(&db, "discord:visione", "100", "200", &line);
        let t = crate::engine::Turn { id: 1, key: "k", channel: "discord:visione", chat: "100", thread: None, chat_type: "group", text: "ciao", meta: &Default::default() };
        let block = crate::engine::chat_recent(&dir, &t, true).unwrap();
        assert!(block.contains("Ada (42)") && block.contains("#marketing") && block.contains("Idee video") && block.contains("partiamo dal reel"), "{block}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn splits_long_texts_without_losing_anything() {
        let text = (0..300).map(|i| format!("riga {i} del resoconto è qui")).collect::<Vec<_>>().join("\n");
        let parts = chunks(&text, MAX);
        assert!(parts.len() > 1 && parts.iter().all(|p| p.chars().count() <= MAX));
        assert_eq!(parts.join("\n"), text);
    }
}
