//! Le promesse di Jarvis ai clienti nei gruppi («ti scrivo appena…») e al proprietario («te lo scrivo qui») hanno un registro: il 03/11 una promessa in
//! #quadra-development è rimasta senza seguito per due giorni e nessuno se n'è accorto, perché l'outbox cancella
//! il testo inviato. Una promessa si apre quando il messaggio parte davvero e si chiude con un invio successivo
//! nella stessa chat che dice «fatto», «online», «uscito», «ecco».
//!
//! Registro: tabella `promises` di `channels.sqlite` (colonne: id, channel, chat, thread, text, created,
//! closed, closed_text, owner, nudges; tempi in ms). Aperte = `closed IS NULL`. Nel `log` restano le righe «promessa» e
//! «promessa_chiusa» con chat e testo.
//!
//! Le promesse verso il proprietario (`owner = 1`: l'ultimo turno di quella chat/thread è suo) si aprono anche nei
//! privati e nei thread dove scrive lui, e si chiudono anche con un testo lungo di Jarvis (un esito vero, `RESULT_CHARS`).
//! Le guarda `chat_beat.rs`, tutte, anche quelle alle persone dei gruppi (`owner = 0`): il 12-19/11 107 messaggi «?» /
//! «come va?» del proprietario per impegni presi a parole senza nessun avviso, e al 22/11 31 promesse a clienti e colleghi
//! aperte da giorni (la più vecchia del 09/11) che nessuno leggeva: il battito guardava solo `owner = 1`.
use crate::store::{Db, note};
use regex::Regex;
use std::sync::OnceLock;

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pat).unwrap())
}

/// Frasi fisse, anche al plurale e al futuro: un elenco chiuso, non un indovino.
/// «ti faccio sapere che…» è un avviso, non una promessa. Verso il proprietario contano anche «te lo scrivo qui»,
/// «l'esito lo porto qui», «ti aggiorno qui/a …» e «lancio … ti dico»: l'impegno a riferire, detto senza «appena».
pub fn is_promise(text: &str) -> bool {
    static A: OnceLock<Regex> = OnceLock::new();
    static B: OnceLock<Regex> = OnceLock::new();
    static C: OnceLock<Regex> = OnceLock::new();
    static D: OnceLock<Regex> = OnceLock::new();
    static E: OnceLock<Regex> = OnceLock::new();
    static F: OnceLock<Regex> = OnceLock::new();
    re(&A, r"(?i)\b(ti|vi|le)\s+(scrivo|scriverò|avviso|avviserò|aggiorno|aggiornerò)\s+(non\s+)?appena\b").is_match(text)
        || re(&B, r"(?i)\b(ti|vi|le)\s+(faccio|farò|facciamo|faremo)\s+sapere\b(\s+che\b)?").captures_iter(text).any(|c| c.get(3).is_none())
        || re(&C, r"(?i)\b(te\s+lo|ti|vi)\s+(scrivo|scriverò)\s+qui\b").is_match(text)
        || re(&D, r"(?i)\bl'esito\s+(te\s+lo|lo)\s+(scrivo|scriverò|porto|porterò)\s+qui\b").is_match(text)
        || re(&E, r"(?i)\bti\s+(aggiorno|aggiornerò)\s+(qui|a)\b").is_match(text)
        || re(&F, r"(?i)\b(lancio|lancerò|ho\s+lanciato|ho\s+lanciata|ho\s+lanciati|ho\s+lanciate)\b[^.!?\n]{0,120}\bti\s+(dico|scrivo)\b").is_match(text)
        || is_open_with_eta(text)
        || is_promise_at_time(text)
}

/// L'impegno a orario: «ti porto il confronto qui verso le 23:25», «entro le 18 te lo mando». Il 01/12 alle 22:58 questa
/// frase non è entrata nel registro, il lavoro dietro si era perso e nessuno l'ha sollecitata per 20 ore. Stretta: un verbo
/// di consegna rivolto a qualcuno e un orario («verso/entro le HH», «per le HH:MM»), nella stessa frase.
fn is_promise_at_time(text: &str) -> bool {
    promised_clock_times(text).next().is_some()
}

/// The clock times promised in `text`, as (hour, minute), in the order they appear. A time counts only next to a verb of
/// delivery addressed to someone (porto, mando, scrivo, riscrivo, do, aggiorno), of handing over (consegno, la consegna), of arrival (arriva, sarà pronto) or of
/// slipping (slitta, sposto, rimando), in the same sentence. On 10/12 «arriva per le 18:00», «slitta alle 18:45» and
/// «ti riscrivo entro le 20:00» were not promises and their times passed in silence.
fn promised_clock_times(text: &str) -> impl Iterator<Item = (u32, u32)> + '_ {
    static VERB_THEN_TIME: OnceLock<Regex> = OnceLock::new();
    static TIME_THEN_VERB: OnceLock<Regex> = OnceLock::new();
    const VERB: &str = r"(?:\b(?:ti|vi|te\s+l[oaie]|ve\s+l[oaie])\s+(?:porto|porterò|mando|manderò|scrivo|scriverò|riscrivo|riscriverò|do|darò|aggiorno|aggiornerò)\b|\bconsegn(?:o|a|erò|iamo|eremo)\b|\b(?:arriva|arrivano|arriverà|arriveranno|slitta|slittano|sposto|rimando)\b|\b(?:è|sarà|sono|saranno)\s+pront[oaie]\b)";
    // `per le` and `alle` need the minutes: «per le 3 cose», «alle 15» alone are too common to be a time
    // after «l'» only one o'clock is a time («l'una», «l'1», «l'01:00»): «entro l'8» is a date
    const TIME: &str = r"\b(?:(?:verso|entro)\s+(?:le\s+(?P<h>\d{1,2})|l['’]\s*(?P<one>0?1|una))(?:[:.](?P<m>\d{2}))?|(?:per\s+(?:le\s+|l['’])|all(?:e\s+|['’]))(?P<h2>\d{1,2})[:.](?P<m2>\d{2}))\b";
    let a = re(&VERB_THEN_TIME, &format!(r"(?i){VERB}[^.!?\n]{{0,100}}?{TIME}"));
    let b = re(&TIME_THEN_VERB, &format!(r"(?i){TIME}[^.!?\n]{{0,40}}{VERB}"));
    let mut found: Vec<(usize, u32, u32)> = a
        .captures_iter(text)
        .chain(b.captures_iter(text))
        .filter_map(|c| {
            let h = c.name("h").or(c.name("h2")).or(c.name("one"))?;
            let m = c.name("m").or(c.name("m2")).map_or(Some(0), |m| m.as_str().parse().ok())?;
            let hour = if h.as_str().eq_ignore_ascii_case("una") { 1 } else { h.as_str().parse().ok()? };
            Some((h.start(), hour, m))
        })
        .filter(|(_, h, m)| *h < 24 && *m < 60)
        .collect();
    found.sort_unstable();
    found.into_iter().map(|(_, h, m)| (h, m))
}

/// The time promised by `text`, in ms, when it names one: a clock time in the owner's zone (the device's, see `fuso.rs`)
/// or «manca/mancano (circa) N min/ore/mezz'ora» counted from `created`. Only a future time within 24 hours; a clock time
/// already past today is tomorrow's only as `delivery_time` says, otherwise it is no time at all.
pub fn promised_at(text: &str, created: i64) -> Option<i64> {
    let within = |t: i64| (t > created && t - created <= 24 * 3_600_000).then_some(t);
    delivery_time(text, created)
        .or_else(|| end_of_all(text).and_then(|(h, m)| clock_time(h, m, created)))
        .or_else(|| eta_minutes(text).and_then(|min| within(created + min * 60_000)))
}

/// The clock time of the line every report ends with: «Fine di tutto: verso le 20:30, restano 2 cose». A line that names
/// another day («verso domani alle 16», «verso il 5/1») gives no time of today.
fn end_of_all(text: &str) -> Option<(u32, u32)> {
    static LINE: OnceLock<Regex> = OnceLock::new();
    static DAY: OnceLock<Regex> = OnceLock::new();
    let c = re(&LINE, r"(?im)\bfine di tutto:\s*((?:[^.\n(]{0,40}?)\b(?:verso|entro)\s+(?:le\s+|l['’])(\d{1,2})(?:[:.](\d{2}))?\b[^,;\n(]{0,20})").captures(text)?;
    if re(&DAY, r"(?i)\b(domani|dopodomani|lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica|gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\b|\d/\d").is_match(&c[1]) {
        return None;
    }
    let (h, m) = (c[2].parse().ok()?, c.get(3).map_or(Some(0), |m| m.as_str().parse().ok())?);
    (h < 24 && m < 60).then_some((h, m))
}

/// A report that says the work is not over: «non sono ancora online», «mancano le due prove», «parto: …, 15 minuti», «Fine
/// di tutto: verso le 19:10». On 01/01 at 18:53 one of these closed the promise it was late on and left nothing open: no
/// beat would have followed, and at 19:18 the owner asked «??». In three days 11 of 27 promises had been closed this way.
/// One that waits for the owner himself is not ours to chase, and one that opens with «Fatto» tells a result.
fn still_at_work(text: &str) -> bool {
    static OPEN: OnceLock<Regex> = OnceLock::new();
    static HIS: OnceLock<Regex> = OnceLock::new();
    static DONE: OnceLock<Regex> = OnceLock::new();
    const STATE: &str = r"(?:online|pront[oaie]|partit[oaie]|finit[oaie]|unit[oaie]|complet[oaie]|nell['’]|in\s+(?:produzione|servizio))";
    let open = re(
        &OPEN,
        &format!(
            r"(?i)\b(?:non|né)\s+(?:(?:è|sono)\s+)?ancora\s+{STATE}|\bmanca(?:no)?\s+(?:(?:ancora|solo|soltanto)\s+)*(?:(?:il|lo|la|le|gli|i|un|una|due|tre|\d+)\s+|l['’])(?:\w+\s+)?(?:test|prov[ae]|controll[oi]|revision[ei]|foto|build|pubblicazion[ei])\b|\b(?:è|sono)\s+appena\s+(?:ri)?partit[oaie]\b|\b(?:è|sono)\s+partit[oaie]\s+adesso\b|\baspetto\s+che\b|\bparto(?:\s+(?:ora|adesso|subito|con\b[^.\n]{{0,60}}))?\s*[:,]"
        ),
    )
    .is_match(text)
        || end_of_all(text).is_some();
    open && !re(&HIS, r"(?i)\baspetto\s+(?:te\b|(?:il|la|un|una)\s+tu[oa]\b|il\s+sì\b)|\btocca\s+a\s+te\b").is_match(text)
        && !re(&DONE, r"(?i)^\s*(?:(?:<@[!&]?\d+>|@[\w.]+)[\s,]*)*\W*(?:fatto|ecco)\b").is_match(text)
}

/// From this hour on a time of the day can mean the next morning's.
const EVENING_FROM: u32 = 18;
/// How long ago such a time has to be for it to mean tomorrow: less than this is a time just gone.
const LONG_GONE_MS: i64 = 8 * 3_600_000;

/// The clock time of delivery `text` names, said at `created`, in ms: `promised_at` without the durations.
/// A time of today already long gone, said in the evening, is tomorrow's: «entro le 9:00» at 23:49.
pub fn delivery_time(text: &str, created: i64) -> Option<i64> {
    promised_clock_times(text).find_map(|(h, m)| clock_time(h, m, created))
}

/// `h:m` said at `created`, in ms, if it falls in the next 24 hours.
fn clock_time(h: u32, m: u32, created: i64) -> Option<i64> {
    use chrono::Timelike;
    let zone = crate::fuso::Zone::Device;
    let now = zone.wall(chrono::DateTime::from_timestamp_millis(created)?);
    let day = now.date();
    let on = |d: chrono::NaiveDate| zone.from_wall(d.and_hms_opt(h, m, 0)?).map(|t| t.timestamp_millis());
    let due = match on(day) {
        Some(today) if now.hour() >= EVENING_FROM && created - today >= LONG_GONE_MS => day.succ_opt().and_then(on),
        today => today,
    };
    due.filter(|t| *t > created && t - created <= 24 * 3_600_000)
}

/// «Mancano circa 20 minuti», «manca un'ora e mezza», «mancano 3 ore», «manca mezz'ora»: the minutes left.
fn eta_minutes(text: &str) -> Option<i64> {
    static N: OnceLock<Regex> = OnceLock::new();
    static WORD: OnceLock<Regex> = OnceLock::new();
    const LEAD: &str = r"\bmanca(?:no)?\s+(?:ancora\s+)?(?:circa\s+|più\s+o\s+meno\s+|quasi\s+)?";
    if let Some(c) = re(&N, &format!(r"(?i){LEAD}(\d{{1,3}})\s*(min|minut[oi]|or[ae]|h)\b")).captures(text) {
        let n: i64 = c[1].parse().ok()?;
        return Some(if c[2].to_lowercase().starts_with('m') { n } else { n * 60 });
    }
    let c = re(&WORD, &format!(r"(?i){LEAD}(?:(una\s+)?mezz'?ora|un'?\s*ora(\s+e\s+mezz[ao])?)\b")).captures(text)?;
    Some(if c[0].to_lowercase().contains("mezz'ora") || c[0].to_lowercase().contains("mezzora") { 30 } else if c.get(2).is_some() { 90 } else { 60 })
}

/// Il lavoro detto aperto con un tempo o con la riga di chiusura del resoconto («Resta aperto: aspetto…», «Non chiuderla:
/// aspetta…», «Manca circa un'ora e mezza», «poi ti mando qui il link»). È la forma che Jarvis usa davvero: dal 20 al 23/11,
/// in 11 dei 22 «?» del proprietario l'ultimo messaggio era così, nessuno era nel registro e il battito non partiva mai
/// (23/11, 13:08 «manca un'ora e mezza», poi 2 ore e 39 di silenzio fino al «?» delle 16:47).
fn is_open_with_eta(text: &str) -> bool {
    static OPEN: OnceLock<Regex> = OnceLock::new();
    static ETA: OnceLock<Regex> = OnceLock::new();
    static THEN: OnceLock<Regex> = OnceLock::new();
    re(&OPEN, r"(?i)\b(resta|restano|rimane|rimangono)\s+apert[oaie]\s*:|\bnon\s+chiuder(la|lo|e)\s*:\s*aspett").is_match(text)
        || re(&ETA, r"(?i)\bmanca(no)?\s+(ancora\s+)?(circa|più\s+o\s+meno|sui|sulle|quasi)\s+[^.!?\n]{0,25}\b(min|minut[oi]|or[ae]|mezz'?ora)\b").is_match(text)
        || re(&THEN, r"(?i)\bpoi\s+ti\s+(mando|manderò|scrivo|scriverò|porto|porterò|dico|dirò)\b").is_match(text)
}

/// Una chiusura è un «fatto» detto come tale: all'inizio di una frase («Fatto!», «Ecco, provate») o come stato
/// («è online», «è uscito»). Domande, negazioni e futuro non chiudono: la promessa rifatta con altre parole
/// («appena è online vi scrivo») conteneva «online» e si chiudeva da sola. Meglio una chiusura mancata (il battito
/// la richiama, e l'agente la chiude con «CHIUSE: #id») che una promessa non mantenuta data per chiusa.
///
/// La menzione in testa (`<@id>` di Discord, `@nome`) non conta: l'invio la mette da sé davanti a ogni messaggio al
/// proprietario (`tests/menzione.rs`), e fino al 02/12 «<@id> Fatto: …» non chiudeva niente su Discord. Nel thread di Zeno
/// il «Fatto:» delle 18:35 ha lasciato aperte nove promesse già mantenute.
pub fn is_closure(text: &str) -> bool {
    static NO: OnceLock<Regex> = OnceLock::new();
    static START: OnceLock<Regex> = OnceLock::new();
    static STATE: OnceLock<Regex> = OnceLock::new();
    static LEAD: OnceLock<Regex> = OnceLock::new();
    let t = text.to_lowercase();
    let t = re(&LEAD, r"^\s*(?:(?:<@[!&]?\d+>|@[\w.]+)[\s,]*)+").replace(&t, "");
    if t.contains('?') || re(&NO, r"\b(non|mica|appena|quando|sarà|saranno|ancora|entro)\b").is_match(&t) {
        return false;
    }
    re(&START, r"(?:^|[.!;:\n]\s*)(fatto|ecco|eccolo|eccola|eccoli|eccoci)\b").is_match(&t)
        || re(&STATE, r"\b(è|e'|sono|siamo|ora|ormai|già|adesso)\s+(online|uscito|uscita|fatto|fatta)\b").is_match(&t)
}

/// Un gruppo: WhatsApp lo dice nell'id; sugli altri canali lo dicono i turni già visti in quella chat.
pub(crate) fn is_group(db: &Db, channel: &str, chat: &str) -> bool {
    chat.ends_with("@g.us")
        || db
            .lock()
            .unwrap()
            .query_row("SELECT 1 FROM turns WHERE channel = ?1 AND chat = ?2 AND chat_type = 'group' LIMIT 1", [channel, chat], |_| Ok(()))
            .is_ok()
}

/// L'ultimo turno di chi scrive in quella chat (thread compreso) è del proprietario? Non contano i turni dei cron (girano
/// col suo Meta ma da soli) né quelli del sistema (`internal`): sono richiami, non una persona che scrive.
fn owner_here(db: &Db, channel: &str, chat: &str, thread: Option<&str>) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT COALESCE(json_extract(meta, '$.owner'), 0) FROM turns WHERE channel = ?1 AND chat = ?2 AND thread IS ?3
             AND chat_type <> 'cron' AND COALESCE(json_extract(meta, '$.internal'), 0) = 0 ORDER BY id DESC LIMIT 1",
            (channel, chat, thread),
            |r| r.get::<_, i64>(0),
        )
        .is_ok_and(|v| v == 1)
}

/// Un testo di Jarvis nella chat del proprietario più lungo di così è un esito vero, non un «ci sto lavorando»: chiude le
/// promesse aperte lì. Le righe di avanzamento del tick (`bg:`) sono lunghe quanto basta a una riga e non contano.
pub const RESULT_CHARS: usize = 200;

/// Chiamata quando un messaggio è partito davvero (non in ombra, non da ritentare). `created` è l'ora in cui il
/// messaggio è stato messo in coda: i pezzi di un testo lungo la condividono, quindi un pezzo non chiude la
/// promessa fatta dal pezzo prima (si chiude solo ciò che è nato prima del messaggio che chiude).
pub fn record_sent(db: &Db, channel: &str, chat: &str, thread: Option<&str>, text: &str, origin: &str, created: i64, now: i64) {
    // le righe del tick (`bg:`) non promettono: il lavoro ha già il suo registro e i suoi avvisi, e la riga «manca circa
    // 105 min» diventava una promessa che nessun messaggio dopo chiudeva (02/12, Zeno: tre su nove)
    let (promise, said_done) = (is_promise(text) && !origin.starts_with("bg:"), is_closure(text));
    let unfinished = !promise && !said_done && !origin.starts_with("bg:") && still_at_work(text);
    let due = if promise || unfinished { promised_at(text, created) } else { None };
    let long = text.chars().count() > RESULT_CHARS && !promise && !origin.starts_with("bg:");
    if !(promise || said_done || long || unfinished) {
        return;
    }
    let owner = owner_here(db, channel, chat, thread);
    if !(owner || is_group(db, channel, chat)) {
        return;
    }
    // il testo lungo chiude solo ciò che il proprietario aspetta: in un gruppo di clienti ci vuole il «fatto» detto come tale
    // A promise with a time is not closed by length: on 10/12 a long «not finished yet» and a cron message on another subject
    // closed promises for 15:40, 18:00 and 21:30, and those times passed in silence. It needs the «done» or «CHIUSE: #id».
    let closure = said_done || (long && owner);
    let detail = format!("{channel}:{chat} {text}");
    // un thread di Discord è una conversazione a sé: `IS` confronta anche i NULL
    if closure {
        let n = db
            .lock()
            .unwrap()
            .execute(
                "UPDATE promises SET closed = ?1, closed_text = ?2 WHERE channel = ?3 AND chat = ?4 AND thread IS ?5 AND closed IS NULL AND created < ?6 AND (owner = 1 OR ?7) AND (due_at IS NULL OR ?7)",
                (now, text, channel, chat, thread, created, said_done),
            )
            .unwrap();
        if n > 0 {
            note(db, "promessa_chiusa", &detail);
        }
    }
    // «non è ancora online» takes the place of what it just closed, towards the owner only: without it nothing was left to
    // beat. One open promise is enough, unless this one names a new time.
    let unfinished = unfinished && owner && (due.is_some() || !open_here(db, channel, chat, thread));
    if promise || unfinished {
        // lo stesso testo già aperto nella stessa chat (un invio rimandato dopo un crash) non fa un doppione
        let c = db.lock().unwrap();
        let dup = c.query_row("SELECT 1 FROM promises WHERE channel = ?1 AND chat = ?2 AND thread IS ?3 AND text = ?4 AND closed IS NULL", (channel, chat, thread, text), |_| Ok(())).is_ok();
        if dup {
            return;
        }
        // a new time for the same conversation moves the open timed promise instead of adding one («slitta alle 18:45»
        // after «arriva per le 18:00»): one promise, the latest time, its beat not run yet and its cadence restarted
        let moved = due.is_some()
            && c.execute(
                "UPDATE promises SET text = ?1, due_at = ?2, due_beaten = 0, nudges = 0 WHERE id = (SELECT id FROM promises WHERE channel = ?3 AND chat = ?4 AND thread IS ?5 AND closed IS NULL AND due_at IS NOT NULL AND owner = ?6 ORDER BY id DESC LIMIT 1)",
                rusqlite::params![text, due, channel, chat, thread, owner],
            )
            .unwrap_or(0)
                > 0;
        if !moved {
            c.execute("INSERT INTO promises (channel, chat, thread, text, created, owner, due_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)", rusqlite::params![channel, chat, thread, text, created, owner, due]).unwrap();
        }
        drop(c);
        note(db, if moved { "promessa_spostata" } else { "promessa" }, &detail);
    }
}

fn open_here(db: &Db, channel: &str, chat: &str, thread: Option<&str>) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT 1 FROM promises WHERE channel = ?1 AND chat = ?2 AND thread IS ?3 AND closed IS NULL LIMIT 1", (channel, chat, thread), |_| Ok(()))
        .is_ok()
}

/// Dopo tanti minuti dalla promessa tocca al battito numero `k` (da 0): 30, 90, 180, poi ogni 240.
pub fn beat_offset_min(k: i64) -> i64 {
    match k {
        0 => 30,
        1 => 90,
        2 => 180,
        _ => 180 + 240 * (k - 2),
    }
}

/// Oltre questo una promessa ancora aperta si chiude come «scaduta»: dopo un giorno di battiti non è più un impegno che
/// qualcuno sta tenendo. La riga «promessa_scaduta» del registro la porta `health` nel diario: qualcuno guarda.
pub const EXPIRE_MS: i64 = 24 * 3_600_000;

/// Quanti battiti sono dovuti a una promessa di questa età (dopo un riavvio o una notte ne scadono più d'uno: se ne dà uno solo).
pub fn beats_due(age_ms: i64) -> i64 {
    let min = age_ms / 60_000;
    (0..).take_while(|k| beat_offset_min(*k) <= min).count() as i64
}

/// Una promessa ancora aperta. `owner`: l'ha ricevuta il proprietario; altrimenti le persone di un gruppo.
#[derive(Debug, Clone)]
pub struct Open {
    pub id: i64,
    pub channel: String,
    pub chat: String,
    pub thread: Option<String>,
    pub text: String,
    pub created: i64,
    pub nudges: i64,
    pub owner: bool,
    /// Shell command that prints the state being waited for (a PR, a CI run, a date). Set: no model turn until it changes.
    pub watch: Option<String>,
    pub watch_state: Option<String>,
    pub watch_checked: i64,
    /// The new state seen by the watcher and not yet handed to the agent.
    pub watch_change: Option<String>,
    /// The time promised, in ms (`promised_at`); None when the promise named no time.
    pub due_at: Option<i64>,
    /// The beat at the promised time already ran.
    pub due_beaten: bool,
}

impl Open {
    /// La conversazione della promessa: chat e thread (un thread di Discord è una conversazione a sé).
    pub fn same_chat(&self, o: &Open) -> bool {
        (self.channel.as_str(), self.chat.as_str(), self.thread.as_deref()) == (o.channel.as_str(), o.chat.as_str(), o.thread.as_deref())
    }
}

/// Le promesse aperte, del proprietario e dei gruppi, dalla più vecchia.
pub fn open(db: &Db) -> Vec<Open> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT id, channel, chat, thread, text, created, nudges, owner, watch_cmd, watch_state, watch_checked, watch_change, due_at, due_beaten FROM promises WHERE closed IS NULL ORDER BY created, id") else { return vec![] };
    q.query_map([], |r| {
        Ok(Open { id: r.get(0)?, channel: r.get(1)?, chat: r.get(2)?, thread: r.get(3)?, text: r.get(4)?, created: r.get(5)?, nudges: r.get(6)?, owner: r.get::<_, i64>(7)? == 1, watch: r.get(8)?, watch_state: r.get(9)?, watch_checked: r.get(10)?, watch_change: r.get(11)?, due_at: r.get(12)?, due_beaten: r.get::<_, i64>(13)? == 1 })
    })
    .map(|m| m.flatten().collect())
    .unwrap_or_default()
}

/// Whether a promise made in this thread is still open. An unreadable table is an error, never «no».
pub fn open_in_thread(db: &Db, thread: &str) -> Result<bool, String> {
    db.lock()
        .unwrap()
        .query_row("SELECT EXISTS (SELECT 1 FROM promises WHERE coalesce(thread, chat) = ?1 AND closed IS NULL)", [thread], |r| r.get(0))
        .map_err(|e| e.to_string())
}

/// Gli id che l'agente dà per chiusi nella risposta del battito, con la riga «CHIUSE: #12 #13»: l'esito era già arrivato con
/// altre parole o l'impegno non vale più. Senza questa strada, nei gruppi un esito già dato fuori da «Fatto» (la chiusura
/// che `is_closure` riconosce) tornava a battere fino alla scadenza, o l'agente lo riscriveva al cliente per chiuderlo.
pub fn closed_in_answer(answer: &str) -> Vec<i64> {
    static LINE: OnceLock<Regex> = OnceLock::new();
    static ID: OnceLock<Regex> = OnceLock::new();
    re(&LINE, r"(?im)^[\s*_>`-]*chiuse[\s*_]*:(.*)$")
        .captures_iter(answer)
        .flat_map(|c| re(&ID, r"#(\d+)").captures_iter(c.get(1).map_or("", |m| m.as_str())).filter_map(|i| i[1].parse().ok()).collect::<Vec<i64>>())
        .collect()
}

/// Chiude le promesse che l'agente ha nominato, solo fra quelle aperte nella conversazione del battito: un id sbagliato non
/// chiude la promessa di un'altra chat. Quante ne ha chiuse.
/// A promise with a time still ahead is not closed here: a round answering another promise listed it as closed while
/// reporting "not finished yet" (11/12, promise due 10:30 closed at 09:10), and its own deadline round never came.
/// At the deadline its own round asks again, so a result already given costs one extra round, not a silence.
pub fn close_named(db: &Db, chat: &Open, ids: &[i64], answer: &str, now: i64) -> usize {
    let why = format!("chiusa dal battito: {}", answer.trim().chars().take(300).collect::<String>());
    let mut n = 0;
    for id in ids {
        let done = db
            .lock()
            .unwrap()
            .execute(
                "UPDATE promises SET closed = ?1, closed_text = ?2 WHERE id = ?3 AND channel = ?4 AND chat = ?5 AND thread IS ?6 AND closed IS NULL \
                 AND (due_at IS NULL OR due_at <= ?1)",
                rusqlite::params![now, why, id, chat.channel, chat.chat, chat.thread],
            )
            .unwrap_or(0);
        if done > 0 {
            n += 1;
            note(db, "promessa_chiusa", &format!("{}:{} promessa:{id} {why}", chat.channel, chat.chat));
        }
    }
    n
}

/// Il battito è partito: da qui il prossimo si conta con `nudges` in più.
pub fn mark_nudged(db: &Db, ids: &[i64], nudges: i64) {
    let c = db.lock().unwrap();
    for id in ids {
        let _ = c.execute("UPDATE promises SET nudges = ?2 WHERE id = ?1", (id, nudges));
    }
}

/// The beat at the promised time ran (or, when it failed for the quota, did not): set before it starts, like `mark_nudged`.
pub fn mark_due_beaten(db: &Db, id: i64, beaten: bool) {
    let _ = db.lock().unwrap().execute("UPDATE promises SET due_beaten = ?2 WHERE id = ?1", (id, beaten as i64));
}

/// Chiusa perché passato il tempo, non perché è stata mantenuta: il motivo resta nella riga e nel registro.
pub fn expire(db: &Db, p: &Open, now: i64) {
    let _ = db.lock().unwrap().execute("UPDATE promises SET closed = ?2, closed_text = 'scaduta' WHERE id = ?1 AND closed IS NULL", (p.id, now));
    note(db, "promessa_scaduta", &format!("{}:{} {}", p.channel, p.chat, p.text));
}

/// Hands a wait to the model-free watcher: from now on the beat runs `cmd` and wakes the agent only when its output changes.
/// False when the promise does not exist or is closed.
pub fn set_watch(db: &Db, id: i64, cmd: &str) -> bool {
    let n = db
        .lock()
        .unwrap()
        .execute("UPDATE promises SET watch_cmd = ?2, watch_state = NULL, watch_change = NULL, watch_checked = 0 WHERE id = ?1 AND closed IS NULL", (id, cmd))
        .unwrap_or(0);
    n > 0
}

/// One watcher reading. `state` is the command's output; the first reading is the baseline, a different one is a change.
pub fn record_watch(db: &Db, id: i64, state: &str) {
    let c = db.lock().unwrap();
    let _ = c.execute(
        "UPDATE promises SET watch_change = CASE WHEN watch_state IS NOT NULL AND watch_state <> ?2 THEN ?2 ELSE watch_change END, watch_state = ?2 WHERE id = ?1",
        (id, state),
    );
}

pub fn mark_watch_checked(db: &Db, id: i64, now: i64) {
    let _ = db.lock().unwrap().execute("UPDATE promises SET watch_checked = ?2 WHERE id = ?1", (id, now));
}

/// Sets the change aside once the agent got it (or puts it back when the round did not run).
pub fn set_watch_change(db: &Db, id: i64, change: Option<&str>) {
    let _ = db.lock().unwrap().execute("UPDATE promises SET watch_change = ?2 WHERE id = ?1", (id, change));
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};

    const MIN: i64 = 60_000;

    /// 10/12 at 15:00 in Rome (14:00 UTC), with the device zone pinned there.
    fn three_pm() -> i64 {
        crate::fuso::pin(chrono_tz::Europe::Rome); // tz-fixed: test, the times of 10/12 are Rome's
        Utc.with_ymd_and_hms(2026, 12, 10, 14, 0, 0).unwrap().timestamp_millis()
    }

    // the sentences of 10/12 whose times passed in silence
    #[test]
    fn the_promised_time_is_read_from_the_sentences_of_10_12() {
        let t = three_pm();
        for (text, minutes) in [
            ("Te la porto qui entro le 15:40.", 40),
            ("Il 3D arriva per le 18:00, intanto guardo le texture.", 180),
            ("Il 3D slitta alle 18:45: il render è più lento del previsto.", 225),
            ("Ok, ti riscrivo entro le 20:00", 300),
            ("Ti porto la nuova versione entro le 21:30", 390),
            ("Te lo consegno qui come r48 entro le 19:00", 240),
            ("Consegno entro le 19:00", 240),
            ("Entro le 18.30 te lo mando qui", 210),
            ("Entro le 18 te lo mando", 180),
            ("Mancano circa 20 minuti", 20),
            ("Manca circa un'ora e mezza. Resta aperto: aspetto che finisca.", 90),
            ("Manca circa mezz'ora", 30),
            ("Mancano ancora circa 3 ore", 180),
        ] {
            assert_eq!(promised_at(text, t), Some(t + minutes * MIN), "{text}");
            assert!(is_promise(text), "{text}");
        }
    }

    #[test]
    fn a_time_without_a_delivery_or_already_past_is_no_promised_time() {
        let t = three_pm();
        for text in [
            "alle 15:40 ho visto il log del server",
            "Te la porto qui entro le 14:30",
            "Il 3D arriva per le 09:00",
            "ti do ragione per le 3 cose che dici",
            "La riunione è per le 15.",
            "Ti porto il file. La call è verso le 18",
            "Te lo scrivo qui",
        ] {
            assert_eq!(promised_at(text, t), None, "{text}");
        }
        assert!(!is_promise("alle 15:40 ho visto il log del server"));
    }

    // shaped on real reports of 30/12-01/01 to the owner
    #[test]
    fn a_report_that_says_not_yet_is_still_at_work() {
        for text in [
            "<@42> Le correzioni alla pagina non sono ancora online: mancano le due prove sulle schermate.",
            "<@42> Registrazione dell'account non ancora partita: il Mac è troppo carico.",
            "Causa trovata e correzione scritta. Mancano i test e le foto prima e dopo: stimo altri 20 minuti circa.",
            "Il controllo delle altre 20 richieste è appena partito su un nodo.",
            "Fine di tutto: ferma, aspetto che si liberi una macchina; da lì circa 15 minuti.",
            "<@42> Parto: nuova UI in produzione adesso, circa 15 minuti.",
            "Parto con questa direzione. Fine di tutto: verso le 19:10, restano disegno, revisione e tavole.",
        ] {
            assert!(still_at_work(text), "{text}");
        }
        for text in [
            "Fine di tutto: ferma, aspetto te sull'intro; da lì circa 6 ore, come prima.",
            "La risposta è sempre «Non consegniamo ancora in questa zona».",
            "Il corriere non ha ancora dati e il negozio lo dà per smarrito.",
            "Fatto: il sito ora è sul nuovo hosting, il video non è ancora online.",
            "La versione nuova è online, con le tre pagine.",
        ] {
            assert!(!still_at_work(text), "{text}");
        }
    }

    #[test]
    fn the_end_of_all_line_gives_the_time_of_today_only() {
        let t = three_pm();
        assert_eq!(promised_at("Parto con questa. Fine di tutto: verso le 19:10, restano le tavole.", t), Some(t + 250 * MIN));
        assert_eq!(promised_at("Fine di tutto: le due registrazioni verso le 20:05, al più tardi entro le 21:35.", t), Some(t + 305 * MIN));
        for text in ["Fine di tutto: verso domani 2 gennaio alle 16.", "Fine di tutto: verso le 10:15 del 5 gennaio, resta 1 cosa.", "Fine di tutto: verso l'8/1, restano 36 cose."] {
            assert_eq!(promised_at(text, t), None, "{text}");
        }
    }
}
