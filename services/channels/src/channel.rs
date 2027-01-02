use async_trait::async_trait;
use tokio::sync::mpsc::UnboundedSender;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Inbound {
    pub channel: String,
    // quale account ha ricevuto: "default", o "visione" per il secondo bot Discord
    pub account: String,
    // il server Discord, se c'è
    pub space: Option<String>,
    pub chat: String,
    // la categoria Discord del canale: una regola sulla categoria vale per i canali che nascono dopo (i #nome-con-jarvis)
    pub category: Option<String>,
    pub thread: Option<String>,
    pub user: String,
    // il nome con cui si presenta (pushName di WhatsApp, nome su Discord e Telegram): lo dice chi scrive, non prova chi è
    pub user_name: Option<String>,
    /// il titolo del gruppo o del canale (#nome su Discord), per dare alla chat in Topics un nome che si riconosce
    pub chat_title: Option<String>,
    pub chat_type: &'static str,
    pub text: String,
    pub mentioned: bool,
    // menziona qualcuno che non siamo noi
    pub mentions_others: bool,
    pub from_bot: bool,
    // chi menziona (id del canale) e l'autore del messaggio a cui risponde: servono a `route` per sapere quale dei
    // nostri bot è chiamato in causa
    pub mention_ids: Vec<String>,
    pub reply_to: Option<String>,
    // il testo del messaggio citato: senza, una risposta a «questa» non diceva a quale (09/11, mail di Dario letta come Ronnie)
    pub quoted_text: Option<String>,
    /// Words of others this message carries: a forwarded message, the card of a bot or a webhook. Never part of `text`,
    /// where a «stop» or a «sì» is an order of the person who writes
    pub cited_text: Option<String>,
    // un nostro messaggio: arriva solo per essere contato in ombra, i turni lo scartano per primo
    pub own: bool,
    // allegati già salvati in locale (media::save): immagini, vocali, documenti
    pub media: Vec<String>,
    // id del messaggio sul canale, per reazioni e spunte di lettura
    pub msg_id: Option<String>,
    // una reazione (emoji) al messaggio `msg_id`: non ha testo e non diventa mai un turno, si registra e basta
    pub reaction: Option<String>,
    // numero d'ordine dato da `pass`: 0 per chi non aspetta il salvataggio
    pub seq: u64,
}

// Un canale che conferma al server di aver ricevuto (Telegram: l'offset del giro dopo) deve farlo solo quando il
// messaggio è su disco, altrimenti una caduta in quell'istante lo perde. `pass` numera gli arrivi in ordine,
// il ciclo dei turni segna con `stored` l'ultimo salvato, `wait_stored` aspetta il proprio.
static PASSED: std::sync::Mutex<u64> = std::sync::Mutex::new(0);
static STORED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn pass(inbox: &UnboundedSender<Inbound>, mut i: Inbound) -> u64 {
    let mut n = PASSED.lock().unwrap();
    *n += 1;
    i.seq = *n;
    // il lucchetto resta preso durante l'invio: i numeri arrivano al ciclo nello stesso ordine
    let _ = inbox.send(i);
    *n
}

pub fn stored(m: &Inbound) {
    if m.seq > 0 {
        STORED.fetch_max(m.seq, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Aspetta che l'arrivo `seq` sia salvato; false se `keep` diventa falso prima (il canale si ferma).
pub fn wait_stored(seq: u64, keep: impl Fn() -> bool) -> bool {
    while STORED.load(std::sync::atomic::Ordering::SeqCst) < seq {
        if !keep() {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    true
}

/// Cosa vede chi ha scritto mentre si lavora: come in OpenClaw, «sta scrivendo…» subito e una reazione sul messaggio.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Activity {
    Received,
    Typing,
    /// Un lavoro in background è in corso: sul messaggio d'origine, dove il canale reagisce (`Capabilities::reacts`).
    Working,
    Done,
    Failed,
}

/// Il nome con cui l'account è registrato nella coda: chi riceve è chi risponde.
pub fn send_key(channel: &str, account: &str) -> String {
    if account.is_empty() || account == "default" { channel.into() } else { format!("{channel}:{account}") }
}

/// Discord message creation time in Unix milliseconds, encoded in its snowflake.
pub fn discord_snowflake_ms(id: u64) -> i64 {
    (id >> 22) as i64 + 1_420_070_400_000
}

#[derive(Debug, Default)]
pub struct SendResult {
    pub ok: bool,
    // un rifiuto definitivo (chat inesistente, bot bloccato) non si ritenta
    pub permanent: bool,
    pub error: String,
    // l'id che il canale ha dato al messaggio partito: serve a ritrovarlo e ad abbinargli le ricevute
    pub remote_id: Option<String>,
}

impl SendResult {
    pub fn ok() -> Self {
        Self { ok: true, ..Default::default() }
    }
    pub fn ok_id(id: impl ToString) -> Self {
        Self { ok: true, remote_id: Some(id.to_string()), ..Default::default() }
    }
    pub fn err(e: impl ToString) -> Self {
        Self { error: e.to_string(), ..Default::default() }
    }
    pub fn permanent(e: impl ToString) -> Self {
        Self { permanent: true, error: e.to_string(), ..Default::default() }
    }
}

/// Cosa sa fare la piattaforma per far vedere che si lavora. Chi decide (turni, lavori in background) guarda questo, mai il
/// nome del canale: un canale nuovo ha tutto in automatico appena dichiara la capacità e implementa il metodo che le
/// corrisponde. Il default è «niente»: i segnali di lavoro non sono messaggi, e chi non li sa fare resta in silenzio.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Capabilities {
    /// Modifica un messaggio già mandato e lo toglie: `progress` e `progress_end` funzionano. Il turno del proprietario
    /// mostra allora i passi in corso in un solo messaggio che si aggiorna e sparisce a fine turno.
    pub edits: bool,
    /// Reagisce a un messaggio: `show_activity` mette il segno di «lavoro in corso» (`Activity::Working`) sul messaggio
    /// d'origine di un lavoro in background, poi l'esito. Quale emoji lo sceglie il canale, fra quelle che la piattaforma ammette.
    pub reacts: bool,
}

#[async_trait]
pub trait Channel: Send + Sync {
    fn name(&self) -> &str;
    /// Le capacità della piattaforma (vedi `Capabilities`).
    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }
    /// Parte e manda i messaggi in arrivo su `inbox`; ritorna appena è avviato.
    async fn start(&self, inbox: UnboundedSender<Inbound>) -> Result<(), String>;
    async fn send(&self, chat: &str, text: &str, thread: Option<&str>) -> SendResult;
    /// Come `send`, con l'id di consegna della riga della coda (uguale a ogni tentativo): il canale che sa scartare i
    /// doppioni lo passa al server, così un rinvio dopo un crash a metà invio non arriva due volte. Chi non sa, manda.
    async fn send_once(&self, chat: &str, text: &str, thread: Option<&str>, _delivery: &str) -> SendResult {
        self.send(chat, text, thread).await
    }
    async fn send_file_once(&self, chat: &str, path: &str, caption: &str, thread: Option<&str>, _delivery: &str) -> SendResult {
        self.send_file(chat, path, caption, thread).await
    }
    /// Un file con una didascalia (anche vuota). Chi non lo sa fare lo dice, e il messaggio non si ritenta.
    /// Segnali di lavoro in corso. Chi non li sa fare non fa niente: non sono messaggi, non si ritentano.
    async fn show_activity(&self, _chat: &str, _thread: Option<&str>, _msg_id: Option<&str>, _s: Activity) {}
    /// Il messaggio di avanzamento che si aggiorna (come `streaming.progress` di OpenClaw; `Capabilities::edits`): `handle` è
    /// il messaggio già scritto, None la prima volta. Ritorna il messaggio da aggiornare la volta dopo.
    async fn progress(&self, _chat: &str, _thread: Option<&str>, _handle: Option<&str>, _text: &str) -> Option<String> {
        None
    }
    /// A lavoro finito l'avanzamento sparisce: resta la risposta.
    async fn progress_end(&self, _chat: &str, _thread: Option<&str>, _handle: &str) {}
    async fn send_file(&self, _chat: &str, _path: &str, _caption: &str, _thread: Option<&str>) -> SendResult {
        SendResult::permanent("questo canale non manda allegati")
    }
    /// Apre un thread nella chat, col titolo: torna (id del thread, link). Chi non ha i thread lo dice, e il messaggio
    /// parte nella chat (threads.rs).
    async fn open_thread(&self, _chat: &str, _title: &str) -> Result<(String, String), SendResult> {
        Err(SendResult::permanent(NO_THREADS))
    }
    /// A thread started from a message of the chat, shown right under it. A channel that cannot do it opens a plain one.
    async fn open_thread_on(&self, chat: &str, _message: &str, title: &str) -> Result<(String, String), SendResult> {
        self.open_thread(chat, title).await
    }
    /// Una telefonata (WhatsApp con la voce): l'esito dice se il telefono squilla, non come finisce. Chi non sa
    /// chiamare lo dice, e la richiesta non si ritenta.
    async fn call(&self, _chat: &str, _reason: &str) -> SendResult {
        SendResult::permanent("questo canale non chiama")
    }
    async fn stop(&self);
}

pub const NO_THREADS: &str = "questo canale non ha thread";
