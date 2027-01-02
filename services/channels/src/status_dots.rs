//! Rinomine decorative, fuori dal percorso di consegna. Il desiderato e il budget sopravvivono al riavvio.
use crate::launch::Probe;
use crate::store::{self, Db};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

/// The one Discord server whose threads get status dots: set once at startup from `Config::guild_id`.
/// Empty means "no server configured": nothing matches, so no thread is renamed.
static GUILD_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
pub fn set_guild(id: &str) {
    let _ = GUILD_ID.set(id.to_string());
}
#[cfg(not(test))]
pub fn guild() -> &'static str {
    GUILD_ID.get().map(String::as_str).unwrap_or("")
}
#[cfg(test)]
pub fn guild() -> &'static str {
    "100000000000000001"
}
const WINDOW: i64 = 600_000;
#[derive(Clone, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub enabled: bool,
    pub exclude_channels: Vec<String>,
    /// Discord server (guild) id the dots apply to.
    pub guild_id: String,
    #[serde(skip)]
    pub owner_ids: Vec<String>,
    #[serde(skip)]
    pub bot_id: Option<String>,
    /// Quanti account Discord ha il servizio: il giro parte quando tutti i loro bot sono collegati (`route::OURS`),
    /// sennò i thread di Visione al primo giro dopo un riavvio si leggono senza il suo ultimo messaggio.
    #[serde(skip)]
    pub accounts: usize,
    /// Hours of silence after which a thread of ours that asks nothing and promises nothing is closed; 0 = never.
    pub close_idle_hours: u32,
    /// Same for a thread that waits on someone or holds an open promise; 0 = never.
    pub close_waiting_hours: u32,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            exclude_channels: Vec::new(),
            guild_id: String::new(),
            owner_ids: Vec::new(),
            bot_id: None,
            accounts: 0,
            close_idle_hours: 24,
            close_waiting_hours: 168,
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Idle,
    Waiting,
    Working,
    Scheduled,
    /// Chiuso da noi: resta visibile se il thread viene ripescato.
    Closed,
    /// In pausa per scelta di Jarvis (aspetta altro lavoro, non il proprietario): `jc thread pausa`.
    Paused,
}
impl State {
    fn prefix(self) -> &'static str {
        match self {
            Self::Idle => "",
            Self::Waiting => "🟢 ",
            Self::Working => "⏳ ",
            Self::Scheduled => "🕒 ",
            Self::Closed => "✅ ",
            Self::Paused => "⏸️ ",
        }
    }
}
/// Toglie dalla testa un nostro pallino seguito da `sep` (spazio per i thread, trattino per i canali). Il ⏸ può
/// arrivare con o senza variation selector U+FE0F (Discord e le tastiere lo normalizzano a modo loro).
fn strip_dot<'a>(base: &'a str, sep: &str) -> Option<&'a str> {
    let dots: &[&str] = if sep == " " {
        &["⏳", "🟢", "🕒", "✅", "⏸\u{FE0F}", "⏸"]
    } else {
        &["⏳", "🟢", "🕒", "⏸\u{FE0F}", "⏸"]
    };
    dots.iter()
        .find_map(|d| base.strip_prefix(d).and_then(|r| r.strip_prefix(sep)))
}
pub fn thread_state(working: bool, scheduled: bool, archived: bool) -> State {
    if archived {
        State::Closed
    } else if working {
        State::Working
    } else if scheduled {
        State::Scheduled
    } else {
        State::Waiting
    }
}
pub fn summary(states: impl IntoIterator<Item = State>) -> State {
    states
        .into_iter()
        .max_by_key(|s| match s {
            State::Idle | State::Closed => 0,
            // La pausa pesa meno di Waiting: un canale con un thread 🟢 e uno ⏸️ mostra 🟢.
            State::Paused => 1,
            State::Waiting => 2,
            State::Scheduled => 3,
            State::Working => 4,
        })
        .unwrap_or(State::Idle)
}
pub fn prefixed(name: &str, state: State) -> String {
    thread_prefixed(name, state, &[], &[])
}
/// Toglie i nostri pallini e le quadre «[Nome, Nome] » dalla testa del nome. Le quadre valide sono nomi senza spazi
/// separati da virgola: «[nota manuale]» resta parte del titolo.
fn split_tags(name: &str) -> (Vec<String>, &str) {
    let mut base = name;
    let mut tags: Vec<String> = Vec::new();
    // Solo i prefissi esatti nostri: un'emoji dentro il titolo resta al suo posto.
    loop {
        let mut progressed = false;
        if let Some(rest) = strip_dot(base, " ") {
            base = rest;
            progressed = true;
        }
        if let Some((label, title)) = base.strip_prefix('[').and_then(|r| r.split_once("] ")) {
            if !label.is_empty()
                && label.split(", ").all(|n| {
                    !n.is_empty()
                        && n.chars()
                            .all(|c| !c.is_whitespace() && !matches!(c, '[' | ']' | ','))
                })
            {
                for n in label.split(", ") {
                    if !tags.iter().any(|t| t == n) {
                        tags.push(n.to_owned());
                    }
                }
                base = title;
                progressed = true;
            }
        }
        if !progressed {
            return (tags, base);
        }
    }
}
/// Le quadre di proprietà: quelle messe da una persona o da Visione, cioè tutte tranne le etichette «chi deve
/// rispondere» che abbiamo aggiunto noi (`added`, ricordate per thread).
fn owner_tags(name: &str, added: &[String]) -> Vec<String> {
    split_tags(name).0.into_iter().filter(|t| !added.contains(t)).collect()
}
/// Le etichette che questo stato aggiunge ai nomi di proprietà: solo in attesa, senza ripetere chi c'è già.
fn computed_labels(name: &str, state: State, names: &[String], added: &[String]) -> Vec<String> {
    if state != State::Waiting {
        return Vec::new();
    }
    let owner = owner_tags(name, added);
    let mut labels: Vec<String> = Vec::new();
    for n in names {
        if !owner.contains(n) && !labels.contains(n) {
            labels.push(n.clone());
        }
    }
    labels
}
fn thread_prefixed(name: &str, state: State, names: &[String], added: &[String]) -> String {
    let base = split_tags(name).1;
    let owner = owner_tags(name, added);
    let labels = computed_labels(name, state, names, added);
    let all: Vec<String> = owner.iter().chain(&labels).cloned().collect();
    let tags = |t: &[String]| {
        if t.is_empty() {
            String::new()
        } else {
            format!("[{}] ", t.join(", "))
        }
    };
    // Se non ci sta tutto si lasciano prima le etichette calcolate, poi anche i nomi di proprietà.
    let prefix = [&all, &owner, &Vec::new()]
        .into_iter()
        .map(|t| format!("{}{}", state.prefix(), tags(t)))
        .find(|p| p.chars().count() < 100)
        .unwrap_or_else(|| state.prefix().to_owned());
    let room = 100usize.saturating_sub(prefix.chars().count());
    if labels.is_empty() && base.chars().count() + prefix.chars().count() > 100 {
        return name.to_owned();
    }
    format!("{prefix}{}", base.chars().take(room).collect::<String>())
}

fn channel_prefixed(name: &str, state: State) -> String {
    let mut base = name;
    while let Some(rest) = strip_dot(base, "-").or_else(|| strip_dot(base, " ")) {
        base = rest;
    }
    let prefix = match state {
        State::Idle | State::Closed => "",
        State::Waiting => "🟢-",
        State::Working => "⏳-",
        State::Scheduled => "🕒-",
        State::Paused => "⏸️-",
    };
    if prefix.chars().count() + base.chars().count() > 100 {
        return name.to_owned();
    }
    format!("{prefix}{base}")
}
fn desired_name(
    name: &str,
    state: State,
    parent: Option<&str>,
    names: &[String],
    added: &[String],
) -> String {
    if parent.is_some() {
        thread_prefixed(name, state, names, added)
    } else {
        channel_prefixed(name, state)
    }
}
pub fn budget_ready(history: &[i64], retry: i64, now: i64) -> bool {
    retry <= now && history.iter().filter(|t| **t > now - WINDOW).count() < 2
}
fn reserve_rename(db: &Db, id: &str, desired: &str) -> Result<bool, String> {
    let mut c = db.lock().unwrap();
    let tx = c
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let now = store::now_ms();
    let (history, retry): (String, i64) = tx
        .query_row(
            "SELECT history,retry FROM discord_dots WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or(("[]".into(), 0));
    let mut history: Vec<i64> = serde_json::from_str(&history).unwrap_or_default();
    let deferred: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM discord_dots WHERE retry>?1)",
            [now],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if deferred || !budget_ready(&history, retry, now) {
        return Ok(false);
    }
    history.retain(|t| *t > now - WINDOW);
    history.push(now);
    tx.execute("INSERT INTO discord_dots(id,desired,history) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET desired=excluded.desired,history=excluded.history",(id,desired,serde_json::to_string(&history).unwrap())).map_err(|e|e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}
pub fn init(db: &Db) {
    let _ = db.lock().unwrap().execute_batch("CREATE TABLE IF NOT EXISTS discord_dot_closed (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS discord_dot_idle (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS discord_dot_closing (id TEXT PRIMARY KEY, at INTEGER NOT NULL, next INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS discord_dot_paused (id TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS discord_dot_assignment (thread TEXT PRIMARY KEY, msg_id TEXT NOT NULL, names TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS discord_dot_label (thread TEXT PRIMARY KEY, names TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS discord_dot_cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS discord_dot_owner (thread TEXT PRIMARY KEY, msg_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS discord_dot_sent (thread TEXT PRIMARY KEY, msg_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS discord_dots (id TEXT PRIMARY KEY, parent TEXT, desired TEXT NOT NULL, history TEXT NOT NULL DEFAULT '[]', retry INTEGER NOT NULL DEFAULT 0, metadata TEXT, fetched INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS discord_dots_retry ON discord_dots(retry);");
}
/// Le etichette «chi deve rispondere» che abbiamo scritto noi nel nome: servono a non scambiarle per il tag di proprietà.
fn added_labels(db: &Db, id: &str) -> Vec<String> {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT names FROM discord_dot_label WHERE thread=?1",
            [id],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}
fn remember_added(db: &Db, id: &str, labels: &[String]) {
    let _ = db.lock().unwrap().execute(
        "INSERT INTO discord_dot_label(thread,names) VALUES(?1,?2) ON CONFLICT(thread) DO UPDATE SET names=excluded.names",
        (id, serde_json::to_string(labels).unwrap_or_else(|_| "[]".into())),
    );
}
/// A thread closed for silence is not remembered here: the next message of its work goes back into it, while a thread
/// closed on request is never written in again. Once reopened, the note about the silence is dropped.
fn remember_closed(db: &Db, id: &str, meta: &Value) {
    if is_archived(meta) && meta["name"].as_str().is_some_and(|n| n.starts_with("✅ ")) {
        let _ = db.lock().unwrap().execute(
            "INSERT OR IGNORE INTO discord_dot_closed(id) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM discord_dot_idle WHERE id=?1)",
            [id],
        );
    } else if !is_archived(meta) && !is_closing(db, id) {
        forget_idle(db, id);
    }
}
fn forget_idle(db: &Db, id: &str) {
    let _ = db.lock().unwrap().execute("DELETE FROM discord_dot_idle WHERE id=?1", [id]);
}
/// The close was asked by the silence and someone wrote, or reopened the thread, after it was queued.
fn idle_close_outdated(db: &Db, id: &str, meta: &Value) -> bool {
    let queued: Option<i64> = db
        .lock()
        .unwrap()
        .query_row("SELECT c.at FROM discord_dot_closing c JOIN discord_dot_idle i ON i.id=c.id WHERE c.id=?1", [id], |r| r.get(0))
        .ok();
    let now = store::now_ms();
    queued.is_some_and(|at| silent_ms(meta, id, now).is_some_and(|silent| now - silent > at))
}
pub(crate) fn was_closed(db: &Db, id: &str) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM discord_dot_closed WHERE id=?1)",
            [id],
            |r| r.get(0),
        )
        .unwrap_or(false)
}
fn is_paused(db: &Db, id: &str) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM discord_dot_paused WHERE id=?1)",
            [id],
            |r| r.get(0),
        )
        .unwrap_or(false)
}
fn set_paused(db: &Db, id: &str, paused: bool, reason: &str) {
    let c = db.lock().unwrap();
    let _ = if paused {
        c.execute(
            "INSERT INTO discord_dot_paused(id,reason,at) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET reason=excluded.reason,at=excluded.at",
            (id, reason, store::now_ms()),
        )
    } else {
        c.execute("DELETE FROM discord_dot_paused WHERE id=?1", [id])
    };
}
/// `jc thread pausa|riprendi`: registra la scelta e lascia la rinomina al giro del servizio, che vede tutti i bot
/// e sa se il thread sta lavorando (⏳) o ha un job futuro (🕒, che vince sulla pausa).
pub fn pause(
    db: &Db,
    token: &str,
    id: &str,
    paused: bool,
    reason: &str,
) -> Result<(), String> {
    if id.parse::<u64>().is_err() {
        return Err("id thread non valido".into());
    }
    init(db);
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let (status, meta) = api(&agent, token, id, None)?;
    if status != 200 {
        return Err(format!("lettura thread: HTTP {status}"));
    }
    if meta["guild_id"].as_str() != Some(guild()) || !matches!(meta["type"].as_u64(), Some(10 | 11 | 12)) {
        return Err("pausa consentita solo ai thread del server configurato".into());
    }
    if paused && is_archived(&meta) {
        return Err("thread archiviato: non si mette in pausa".into());
    }
    set_paused(db, id, paused, reason);
    // pausing or resuming also takes back a close still waiting for its answer
    cancel_close(db, id);
    Ok(())
}
fn working_in_thread(db: &Db, channel: &str, id: &str) -> Result<bool, String> {
    // Lo stesso registro del tick: includere il risveglio e la registrazione dopo NO_REPLY.
    db.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE (channel=?1 OR channel LIKE ?1||':%') AND coalesce(thread,chat)=?2 AND status='pending')
         OR EXISTS(SELECT 1 FROM bg_jobs WHERE (channel=?1 OR channel LIKE ?1||':%') AND coalesce(thread,chat)=?2 AND
           (state='running' OR (state IN ('ended','failed') AND wakes=1 AND kind IN ('command','agent')) OR (state='ended' AND kind='pid')))
         OR EXISTS(SELECT 1 FROM turn_after a JOIN turns t ON t.id=a.turn_id WHERE (t.channel=?1 OR t.channel LIKE ?1||':%') AND coalesce(t.thread,t.chat)=?2)
         OR EXISTS(SELECT 1 FROM bg_rounds r JOIN bg_jobs j ON j.id=r.job_id WHERE (j.channel=?1 OR j.channel LIKE ?1||':%') AND coalesce(j.thread,j.chat)=?2)",
        (channel,id), |r| r.get(0)).map_err(|e|e.to_string())
}
fn topics_working(db: &Db, probe: &dyn Probe, channel: &str, id: &str) -> Result<bool, String> {
    let topics: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT DISTINCT topic_id FROM bg_jobs WHERE (channel=?1 OR channel LIKE ?1||':%') AND coalesce(thread,chat)=?2 AND topic_id<>''").map_err(|e|e.to_string())?;
        q.query_map((channel, id), |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?
    };
    if topics.is_empty() {
        return Ok(false);
    }
    let scripts = probe.scripts()?;
    for topic in topics {
        let live = probe.live_work(&topic)?;
        if crate::launch::launches_from(&scripts, &live, &topic, 0, None)
            .iter()
            .any(|j| j.end.is_none())
        {
            return Ok(true);
        }
    }
    Ok(false)
}
/// Di chi è la prossima mossa secondo l'ultimo messaggio del thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reply {
    /// L'ultimo messaggio nostro chiede qualcosa a una persona (domanda, scelta, «aspetto il tuo ok», persona taggata).
    Asks,
    /// L'ultimo messaggio nostro non chiede niente: esito, annuncio («faccio io, ti scrivo l'esito»), attesa di altri, guasto.
    Silent,
    /// Una persona ha scritto dopo il nostro ultimo messaggio e nessun turno la sta servendo: tocca a noi.
    HumanLast,
}
/// 🟢 vuol dire «tocca a te» e nient'altro (20/11, seconda volta: «lo metti bloccato… e non in attesa mia»). Prima era
/// il ripiego di tutto ciò che non girava: annunci col tag del proprietario, thread in cui lui aveva scritto per ultimo,
/// lavori fermi su altri. Ora un thread aperto che non chiede niente a nessuno è ⏸️ «non tocca a te».
/// Una richiesta aperta vince su ⏳ e 🕒 (23/11): un lavoro che gira o un job futuro la nascondevano. Solo la pausa voluta
/// su un thread aperto resta sopra.
fn reopened_state(working: bool, scheduled: bool, closed: bool, reply: Reply, paused: bool) -> State {
    if reply == Reply::Asks && (closed || !paused) {
        State::Waiting
    } else if working {
        State::Working
    } else if closed {
        match reply {
            Reply::Silent => State::Closed,
            Reply::Asks => State::Waiting,
            Reply::HumanLast => State::Paused,
        }
    } else if scheduled {
        State::Scheduled
    } else if paused || reply != Reply::Asks {
        State::Paused
    } else {
        State::Waiting
    }
}
static REQUEST: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(&format!(
        r"(?i)da decidere|\bok / ok ma\b|\bdimmi\b|\bdimmelo\b|\bfammi sapere\b|\brispondi\b|\bconfermi\b|\bapprovi\b|\bscegli\b|\bse ti va bene\b|\btocca a te\b|\bserv[eo] (?:il tuo|la tua|da te)\b|\baspett\w*\s+(?:da\s+)?(?:te|tu)\b|\baspett\w*\s+(?:il tuo|la tua|i tuoi|le tue)\b|\baspett\w*\s+che\s+tu\b|\baspett\w*\s+(?:da\s+|che\s+)<@!?{owner_id}>|\baspett\w*\s+(?:da\s+|che\s+){owner_word}\b|\bse vuoi\b",
        owner_id = crate::engine::owner_discord(),
        owner_word = regex::escape(&crate::texts::owner_name().unwrap_or("il proprietario").to_lowercase()),
    ))
    .unwrap()
});
static NOISE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    // URL, codice e citazioni: un «?» lì dentro non è una domanda a chi legge.
    regex::Regex::new(r"(?s)<?https?://\S+|```.*?```|`[^`]*`|«[^»]*»|“[^”]*”|<#\d+>").unwrap()
});
/// L'ultimo messaggio chiede qualcosa a una persona? Una domanda, una formula di richiesta, o un'altra persona taggata
/// (che finisce nell'etichetta «[Nome]»). Il tag del proprietario da solo NON è una richiesta: `outbox` lo mette sugli esiti
/// e sugli annunci perché suonino, e leggerlo come «aspetta te» teneva 🟢 thread fermi su altri o finiti.
fn needs_reply(content: &str) -> bool {
    asks_explicitly(content) || tags_someone(content)
}
/// Una domanda o una formula di richiesta («aspetto il tuo ok», «confermi», «Da decidere»).
fn asks_explicitly(content: &str) -> bool {
    let plain = NOISE.replace_all(content, " ");
    // «Per me è chiuso: se ti va bene, chiudo il thread.» è la chiusura imposta dal motore, non una domanda: il lavoro è
    // finito e il pallino se ne va (15/11 «se ne deve andare quando un'attività è finita»).
    let plain = DONE_CLAUSE.replace_all(&plain, " ");
    plain.contains('?') || plain.contains('？') || REQUEST.is_match(&plain)
}
/// Un'altra persona taggata dove il tag la chiama in causa (`addressed`).
fn tags_someone(content: &str) -> bool {
    regex::Regex::new(r"<@!?(\d+)>")
        .unwrap()
        .captures_iter(&addressed(content))
        .any(|c| &c[1] != crate::engine::owner_discord() && &c[1] != JARVIS)
}
static LEADING_TAGS: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"^[^\w<]{0,8}(?:<@!?\d+>[\s,:]*)+").unwrap());
static OUTCOME: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)^\s*(?:✅\s*)?(?:fatto|ho fatto|ho finito|finito)\b").unwrap());
static DONE_CLAUSE: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\bper me è chiuso\b[^\n]*").unwrap());
static STILL_OPEN: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"(?is)\bresta aperto\b.*").unwrap());
/// Il tratto del messaggio in cui un tag chiede davvero qualcosa alla persona taggata: i tag in testa (il messaggio è
/// rivolto a lei), salvo che aprano un esito («<@…> Fatto: …»), e la mezza frase «Resta aperto: aspetto … da <@nome>» che il
/// motore impone in chiusura (`engine.rs`). Un tag a metà di un esito è il soggetto, non il destinatario: 22/11
/// «Fatto: sono partiti i 4 inviti dal profilo di <@…>» teneva 🟢 [Nome] quattro thread finiti.
fn addressed(content: &str) -> String {
    let plain = NOISE.replace_all(content, " ");
    let mut out = String::new();
    if let Some(lead) = LEADING_TAGS.find(&plain) {
        if !OUTCOME.is_match(&plain[lead.end()..]) {
            out.push_str(lead.as_str());
        }
    }
    if let Some(open) = STILL_OPEN.find(&plain) {
        out.push(' ');
        out.push_str(open.as_str());
    }
    out
}
/// Il messaggio dichiara di chi è la mossa: chiede qualcosa, o porta la mezza frase di chiusura («Resta aperto: …»,
/// «Per me è chiuso…») o un esito («Fatto: …»). Una nota di avanzamento o un «Prima e dopo» non dichiara niente.
fn declares(content: &str) -> bool {
    needs_reply(content) || closes(content) || NOISE.replace_all(content, " ").to_lowercase().contains("resta aperto")
}
/// Esito o chiusura: «Fatto: …», «è online», «Per me è chiuso…», senza un «Resta aperto» che tenga aperto qualcosa.
fn closes(content: &str) -> bool {
    let plain = NOISE.replace_all(content, " ").to_lowercase();
    let plain = LEADING_TAGS.replace(&plain, "");
    !plain.contains("resta aperto") && (plain.contains("per me è chiuso") || crate::promises::is_closure(&plain))
}
/// Le righe che scrive il servizio, non l'agente che parla con la persona: avanzamento ed esito dei lavori in background
/// (`bg:`), riprese dopo un guasto, avvisi di quota e di stop. Si riconoscono dall'origine registrata nella coda d'uscita.
fn is_service_line(db: &Db, msg_id: &str) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE remote_id=?1 AND (origin LIKE 'bg:%' OR origin LIKE 'ripresa:%' OR origin LIKE 'quota%' OR origin LIKE 'stop%'))",
            [msg_id],
            |r| r.get(0),
        )
        .unwrap_or(false)
}
pub fn observe_owner(db: &Db, thread: &str, msg_id: &str) {
    if thread.parse::<u64>().is_err() || msg_id.parse::<u64>().is_err() {
        return;
    }
    let _ = db.lock().unwrap().execute("INSERT INTO discord_dot_owner(thread,msg_id) VALUES (?1,?2) ON CONFLICT(thread) DO UPDATE SET msg_id=excluded.msg_id WHERE length(excluded.msg_id)>length(msg_id) OR (length(excluded.msg_id)=length(msg_id) AND excluded.msg_id>msg_id)", (thread,msg_id));
}
#[cfg(test)]
fn observe_sent(db: &Db, thread: &str, msg_id: &str) {
    let _=db.lock().unwrap().execute("INSERT INTO discord_dot_sent(thread,msg_id) VALUES(?1,?2) ON CONFLICT(thread) DO UPDATE SET msg_id=excluded.msg_id WHERE length(excluded.msg_id)>length(msg_id) OR (length(excluded.msg_id)=length(msg_id) AND excluded.msg_id>msg_id)",(thread,msg_id));
}
pub fn spawn(
    db: Db,
    config: Config,
    token: String,
    account: String,
    home: std::path::PathBuf,
) -> tokio::task::JoinHandle<()> {
    init(&db);
    set_guild(&config.guild_id);
    tokio::spawn(async move {
        if !config.enabled {
            return;
        }
        // Un worker bloccante dedicato: mai rete sotto il mutex della coda o sul runtime dei turni.
        loop {
            let (d, c, t, a, h) = (
                db.clone(),
                config.clone(),
                token.clone(),
                account.clone(),
                home.clone(),
            );
            let turn = move || {
                run_pending_closes(&d, &c, &t, &a, &h);
                cycle(&d, &c, &t, &a, &h)
            };
            match tokio::task::spawn_blocking(turn).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => store::note(&db, "discord-status-dots", &e),
                Err(e) => store::note(&db, "discord-status-dots", &e.to_string()),
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    })
}
#[cfg(not(test))]
fn api_base() -> String {
    "https://discord.com/api/v10".into()
}
#[cfg(test)]
thread_local!(pub(crate) static TEST_API: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) });
/// In tests only a fake server: empty (nothing set on this thread) fails instead of reaching the real Discord.
#[cfg(test)]
fn api_base() -> String {
    TEST_API.with(|b| b.borrow().clone())
}
fn api(
    agent: &ureq::Agent,
    token: &str,
    id: &str,
    patch: Option<Value>,
) -> Result<(u16, Value), String> {
    let url = format!("{}/channels/{id}", api_base());
    let auth = format!("Bot {token}");
    let mut response = if let Some(payload) = patch {
        agent
            .patch(&url)
            .header("Authorization", &auth)
            .header(
                "User-Agent",
                "DiscordBot (https://github.com/example/channels, 1.0)",
            )
            .send_json(payload)
    } else {
        agent
            .get(&url)
            .header("Authorization", &auth)
            .header(
                "User-Agent",
                "DiscordBot (https://github.com/example/channels, 1.0)",
            )
            .call()
    }
    .map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let body = response
        .body_mut()
        .read_json::<Value>()
        .map_err(|e| e.to_string())?;
    Ok((status, body))
}
const JARVIS: &str = "1000000000000000000";
fn cached_read(
    db: &Db,
    agent: &ureq::Agent,
    token: &str,
    path: &str,
    ttl: i64,
) -> Result<Value, String> {
    let cached: Option<(String, i64)> = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT body,fetched FROM discord_dot_cache WHERE key=?1",
            [path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    if let Some((body, fetched)) = cached {
        if store::now_ms() - fetched < ttl {
            return serde_json::from_str(&body).map_err(|e| e.to_string());
        }
    }
    if is_deferred(db) {
        return Err("letture pallini sospese dopo 429".into());
    }
    let mut response = agent
        .get(format!("{}/{path}", api_base()))
        .header("Authorization", &format!("Bot {token}"))
        .call()
        .map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let body: Value = response.body_mut().read_json().map_err(|e| e.to_string())?;
    if status == 429 {
        defer_all(db, &body);
    }
    if status != 200 {
        return Err(format!("lettura pallini: HTTP {status}"));
    }
    db.lock().unwrap().execute("INSERT INTO discord_dot_cache(key,body,fetched) VALUES(?1,?2,?3) ON CONFLICT(key) DO UPDATE SET body=excluded.body,fetched=excluded.fetched", (path,body.to_string(),store::now_ms())).map_err(|e|e.to_string())?;
    Ok(body)
}
fn mentioned_people(content: &str) -> Vec<String> {
    let re = regex::Regex::new(r"<@!?(\d+)>").unwrap();
    let mut ids = Vec::new();
    for capture in re.captures_iter(content) {
        let id = capture[1].to_owned();
        if id == crate::engine::owner_discord() {
            return Vec::new();
        }
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}
fn first_name(member: &Value) -> Option<String> {
    [
        member["nick"].as_str(),
        member["user"]["global_name"].as_str(),
        member["user"]["username"].as_str(),
    ]
    .into_iter()
    .flatten()
    .find_map(|s| s.split_whitespace().next().map(str::to_owned))
}
fn assigned_names(db: &Db, thread: &str, message: &str) -> Result<Option<Vec<String>>, String> {
    let saved: Option<String> = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT names FROM discord_dot_assignment WHERE thread=?1 AND msg_id=?2",
            (thread, message),
            |r| r.get(0),
        )
        .ok();
    saved
        .map(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
        .transpose()
}
/// L'ultimo messaggio vero di uno dei nostri bot (Jarvis, Visione…): i thread di Visione erano senza pallino perché il
/// giro leggeva solo Jarvis e solo l'account con i pallini accesi (16/11).
fn last_bot_message(messages: &[Value]) -> Option<&Value> {
    let ours: Vec<String> = crate::route::OURS.of("discord").into_iter().map(|i| i.id).chain([JARVIS.to_string()]).collect();
    messages.iter().find(|m| {
        m["author"]["id"].as_str().is_some_and(|a| ours.iter().any(|o| o == a))
            && matches!(m["type"].as_u64(), Some(0 | 19))
            && !is_progress(m["content"].as_str().unwrap_or(""))
    })
}
/// The automatic «⏳ Al lavoro…» line (`turn::progress_text`) tells the turn's steps: it is nobody's move. When it still
/// showed the raw command, its «echo exit=$?» read as a question and lit 🟢 again on a closed thread (23/11).
fn is_progress(content: &str) -> bool {
    content.trim_start().starts_with("⏳ Al lavoro")
}
/// Il messaggio nostro che decide di chi è la mossa, fra i nostri messaggi di fila dopo l'ultima persona. Dal più recente:
/// una richiesta esplicita decide e resta aperta finché la persona non risponde, anche se dopo arrivano note di
/// avanzamento, un «Resta aperto: aspetto altri» o la riga d'esito di un lavoro (`is_service_line`); un esito scritto
/// nella conversazione la chiude. Un tag senza richiesta («<@…> Ricevuto, ti scrivo l'esito») lo chiude anche l'esito del
/// lavoro. Senza richieste vale la dichiarazione più recente, poi l'ultimo messaggio.
/// Causa comune di tre giri di pallini sbagliati (16/11, 20/11, 22/11): si leggeva l'ultimo messaggio, chiunque l'avesse
/// scritto. 22/11 (Starlines): «Resta aperto: aspetto il tuo ok» seguito dalla riga d'esito del lavoro «✅ … online»
/// metteva il thread in ⏸️ mentre aspettava il feedback.
fn deciding_bot_message<'a>(messages: &'a [Value], is_service: &dyn Fn(&str) -> bool) -> Option<&'a Value> {
    let last = last_bot_message(messages)?;
    let ours: Vec<String> = crate::route::OURS.of("discord").into_iter().map(|i| i.id).chain([JARVIS.to_string()]).collect();
    let is_ours = |m: &Value| m["author"]["id"].as_str().is_some_and(|a| ours.iter().any(|o| o == a));
    let mut declared = None;
    let mut closed_by_job = None;
    for m in messages
        .iter()
        .take_while(|m| is_ours(m) || m["author"]["bot"] == true)
        .filter(|m| {
            is_ours(m) && matches!(m["type"].as_u64(), Some(0 | 19)) && !is_progress(m["content"].as_str().unwrap_or(""))
        })
    {
        let content = m["content"].as_str().unwrap_or("");
        let service = is_service(m["id"].as_str().unwrap_or(""));
        if asks_explicitly(content) {
            return Some(m);
        }
        if closes(content) {
            if !service {
                return Some(m);
            }
            closed_by_job.get_or_insert(m);
            declared.get_or_insert(m);
            continue;
        }
        if tags_someone(content) {
            return Some(closed_by_job.unwrap_or(m));
        }
        if declares(content) {
            declared.get_or_insert(m);
        }
    }
    declared.or(Some(last))
}
fn waiting_names(
    db: &Db,
    agent: &ureq::Agent,
    token: &str,
    id: &str,
    meta: &Value,
) -> Result<(Vec<String>, Reply), String> {
    waiting_names_with(db, id, meta, |path, ttl| {
        cached_read(db, agent, token, path, ttl)
    })
}
fn waiting_names_with(
    db: &Db,
    id: &str,
    meta: &Value,
    mut read: impl FnMut(&str, i64) -> Result<Value, String>,
) -> Result<(Vec<String>, Reply), String> {
    let mut path = format!("channels/{id}/messages?limit=100");
    // Il TTL non prova che la pagina contenga l'ultimo messaggio visto nei metadati.
    if let Some(last) = meta["last_message_id"].as_str() {
        let cached: Option<String> = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT body FROM discord_dot_cache WHERE key=?1",
                [&path],
                |r| r.get(0),
            )
            .ok();
        let cached: Option<Value> = cached.and_then(|body| serde_json::from_str(&body).ok());
        if cached
            .as_ref()
            .and_then(|v| v.as_array())
            .and_then(|v| v.first())
            .and_then(|v| v["id"].as_str())
            != Some(last)
        {
            db.lock()
                .unwrap()
                .execute("DELETE FROM discord_dot_cache WHERE key=?1", [&path])
                .map_err(|e| e.to_string())?;
        }
    }
    let mut human_after = false;
    loop {
        let messages = read(&path, if was_closed(db, id) { 0 } else { 60_000 })?;
        let messages = messages.as_array().ok_or("elenco messaggi assente")?;
        if let Some(message) = deciding_bot_message(messages, &|m| is_service_line(db, m)) {
            let human_last = human_after
                || messages.iter().any(|m| {
                    m["author"]["bot"] != true
                        && m["id"].as_str().and_then(|id| id.parse::<u64>().ok())
                            > message["id"].as_str().and_then(|id| id.parse::<u64>().ok())
                });
            let asks = needs_reply(message["content"].as_str().unwrap_or(""));
            let mut names = mentioned_people(&addressed(message["content"].as_str().unwrap_or("")))
                .iter()
                .map(|person| {
                    let member = read(&format!("guilds/{}/members/{person}", guild()), 1_800_000)?;
                    first_name(&member).ok_or_else(|| "nome membro assente".into())
                })
                .collect::<Result<Vec<_>, String>>()?;
            // Assegnazione della passata manuale: vale solo per quel messaggio, mai per le risposte successive.
            if !needs_reply(message["content"].as_str().unwrap_or("")) {
                if let Some(assigned) =
                    assigned_names(db, id, message["id"].as_str().unwrap_or(""))?
                {
                    names = assigned;
                }
            }
            let reply = if human_last {
                Reply::HumanLast
            } else if asks || !names.is_empty() {
                Reply::Asks
            } else {
                Reply::Silent
            };
            return Ok((names, reply));
        }
        if messages.len() < 100 {
            return Ok((Vec::new(), Reply::HumanLast));
        }
        human_after |= messages.iter().any(|m| m["author"]["bot"] != true);
        let before = messages
            .last()
            .and_then(|m| m["id"].as_str())
            .ok_or("id messaggio assente")?;
        path = format!("channels/{id}/messages?limit=100&before={before}");
    }
}
fn thread_lock(home: &std::path::Path, id: &str) -> Result<Option<std::fs::File>, String> {
    let dir = home.join("status-dots-locks");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(id))
        .map_err(|e| e.to_string())?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
fn is_archived(meta: &Value) -> bool {
    meta["thread_metadata"]["archived"].as_bool() == Some(true)
}
fn refresh_interval(meta: &Value, now: i64) -> i64 {
    if meta["type"]
        .as_u64()
        .is_some_and(|kind| !matches!(kind, 10 | 11 | 12))
    {
        return 60_000;
    }
    let last = meta["last_message_id"]
        .as_str()
        .and_then(|v| v.parse::<u64>().ok())
        .or_else(|| meta["id"].as_str().and_then(|v| v.parse::<u64>().ok()))
        .map(|v| ((v >> 22) as i64) + 1_420_070_400_000);
    if is_archived(meta) || last.is_some_and(|t| now - t > 7 * 86_400_000) {
        30 * 60_000
    } else {
        60_000
    }
}
fn metadata_interval(db: &Db, meta: &Value, id: &str) -> i64 {
    if is_archived(meta) {
        let active: bool = db.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE coalesce(thread,chat)=?1 AND status='pending') OR EXISTS(SELECT 1 FROM bg_jobs WHERE coalesce(thread,chat)=?1 AND state='running')",
            [id], |r| r.get(0)).unwrap_or(false);
        return if active { 5_000 } else { 1_800_000 };
    }
    if refresh_interval(meta, store::now_ms()) == 60_000 {
        return 60_000;
    }
    let recent: bool = db.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE coalesce(thread,chat)=?1 AND (created>?2 OR status='pending')) OR EXISTS(SELECT 1 FROM bg_jobs WHERE coalesce(thread,chat)=?1 AND (started>?2 OR state='running')) OR EXISTS(SELECT 1 FROM outbox WHERE coalesce(thread,chat)=?1 AND created>?2)",
        (id,store::now_ms()-7*86_400_000), |r|r.get(0)).unwrap_or(false);
    if recent {
        60_000
    } else {
        refresh_interval(meta, store::now_ms())
    }
}
fn cache_metadata(db: &Db, id: &str, meta: &Value) {
    remember_closed(db, id, meta);
    let _ = db.lock().unwrap().execute("INSERT INTO discord_dots(id,parent,desired,metadata,fetched) VALUES(?1,?2,'',?3,?4) ON CONFLICT(id) DO UPDATE SET parent=excluded.parent,metadata=excluded.metadata,fetched=excluded.fetched", (id, meta["parent_id"].as_str(), meta.to_string(), store::now_ms()));
}
fn scheduled_threads(
    _db: &Db,
    home: &std::path::Path,
    channel: &str,
) -> Result<BTreeSet<String>, String> {
    // Stesso formato e stessa ultima copia buona dello scheduler, riletti senza riavviare.
    let jobs = ["jobs.json", "jobs.last-good.json"]
        .into_iter()
        .find_map(|file| {
            std::fs::read_to_string(home.join(file))
                .ok()
                .and_then(|s| serde_json::from_str::<Vec<crate::cron::Job>>(&s).ok())
        })
        .ok_or("job non leggibili: conservo i pallini finché torna un elenco valido")?;
    let now = chrono::Utc::now();
    Ok(jobs
        .iter()
        .filter(|job| {
            !job.paused
                && crate::cron::next_wait(&job.schedule, now)
                    .ok()
                    .flatten()
                    .is_some()
        })
        .filter_map(|job| job.deliver.as_ref())
        .filter(|d| d.channel == channel || d.channel.strip_prefix(channel).is_some_and(|rest| rest.starts_with(':')))
        .map(|d| d.thread.as_deref().unwrap_or(&d.chat).to_owned())
        .collect())
}
/// Discord reopens an archived thread as soon as a message lands in it, so a thread with an answer still on its way is
/// not closed yet: true when the close was only noted down, for `run_pending_closes` to do after the delivery.
pub fn defer_close(db: &Db, id: &str) -> bool {
    init(db);
    // asked by someone: from here on it counts as closed on request, whatever the silence had decided
    forget_idle(db, id);
    let busy = still_answering(db, id);
    if busy {
        request_close(db, id);
    }
    busy
}
pub(crate) fn request_close(db: &Db, id: &str) {
    let _ = db.lock().unwrap().execute(
        "INSERT OR REPLACE INTO discord_dot_closing(id,at,next) VALUES(?1,?2,0)",
        (id, store::now_ms()),
    );
}
fn cancel_close(db: &Db, id: &str) {
    let _ = db.lock().unwrap().execute("DELETE FROM discord_dot_closing WHERE id=?1", [id]);
}
fn is_closing(db: &Db, id: &str) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT EXISTS(SELECT 1 FROM discord_dot_closing WHERE id=?1)", [id], |r| r.get(0))
        .unwrap_or(false)
}
/// A turn at work in the thread, the steps left after it, or a message of ours not delivered yet.
/// A message joined to another turn stays `unito` for good: it counts only while handed to a turn that has not
/// taken it (`steer:N`, before `:preso` or `:fermato`). Counted always, its thread was never closed, and three closes
/// asked for on such threads filled the queue and stopped every other one.
fn still_answering(db: &Db, id: &str) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE channel LIKE 'discord%' AND coalesce(thread,chat)=?1
               AND (status='pending' OR (status='unito' AND error LIKE 'steer:%' AND error NOT LIKE 'steer:%:%')))
             OR EXISTS(SELECT 1 FROM turn_after a JOIN turns t ON t.id=a.turn_id WHERE t.channel LIKE 'discord%' AND coalesce(t.thread,t.chat)=?1)
             OR EXISTS(SELECT 1 FROM outbox WHERE channel LIKE 'discord%' AND coalesce(thread,chat)=?1 AND status IN ('pending','sending','held'))",
            [id],
            |r| r.get(0),
        )
        .unwrap_or(false)
}
/// Most threads waiting to be closed at once: a backlog drains a few at a time, inside the rename limits.
const CLOSE_QUEUE_MAX: i64 = 3;
fn close_queue_full(db: &Db) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT count(*) >= ?1 FROM discord_dot_closing", [CLOSE_QUEUE_MAX], |r| r.get(0))
        .unwrap_or(true)
}
fn is_ours(user: &str) -> bool {
    user == JARVIS || crate::route::OURS.of("discord").iter().any(|i| i.id == user)
}
/// Since the last message, or since the last (un)archive: a thread a person reopened without writing is not silent yet.
fn silent_ms(meta: &Value, id: &str, now: i64) -> Option<i64> {
    let said = meta["last_message_id"].as_str().unwrap_or(id).parse::<u64>().ok()?;
    let said = ((said >> 22) as i64) + 1_420_070_400_000;
    let reopened = meta["thread_metadata"]["archive_timestamp"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map_or(said, |t| t.timestamp_millis());
    Some(now - said.max(reopened))
}
/// Hours of silence of a thread of ours that is past its limit, on this copy of its metadata.
fn hours_past_limit(meta: &Value, id: &str, limit: u32) -> Option<i64> {
    if limit == 0 || is_archived(meta) || !meta["owner_id"].as_str().is_some_and(is_ours) {
        return None;
    }
    let silent = silent_ms(meta, id, store::now_ms())?;
    (silent > i64::from(limit) * 3_600_000).then_some(silent / 3_600_000)
}
/// Queues the close of a finished thread. The caller has already ruled out work, a future job and a wanted pause.
fn close_if_finished(
    db: &Db,
    config: &Config,
    agent: &ureq::Agent,
    token: &str,
    id: &str,
    (meta, refreshed): (&Value, bool),
    reply: Reply,
) -> Result<bool, String> {
    if close_queue_full(db) || is_closing(db, id) || still_answering(db, id) {
        return Ok(false);
    }
    let waits = reply != Reply::Silent || crate::promises::open_in_thread(db, id)?;
    let limit = if waits { config.close_waiting_hours } else { config.close_idle_hours };
    let Some(mut hours) = hours_past_limit(meta, id, limit) else { return Ok(false) };
    // The cached copy can be half an hour old and someone may have just written: decide on a fresh one.
    if !refreshed {
        if is_deferred(db) {
            return Ok(false);
        }
        let (status, fresh) = api(agent, token, id, None)?;
        if status == 429 {
            defer_all(db, &fresh);
        }
        if status != 200 {
            return Ok(false);
        }
        cache_metadata(db, id, &fresh);
        let Some(still) = hours_past_limit(&fresh, id, limit) else { return Ok(false) };
        hours = still;
    }
    request_close(db, id);
    db.lock().unwrap().execute("INSERT OR IGNORE INTO discord_dot_idle(id) VALUES(?1)", [id]).map_err(|e| e.to_string())?;
    store::note(db, "discord-status-dots", &format!("{id}: chiusura automatica dopo {hours} ore di silenzio"));
    Ok(true)
}
/// Past this a close that keeps failing is given up, with a note.
const CLOSE_GIVE_UP_MS: i64 = 60 * 60_000;
pub(crate) fn run_pending_closes(db: &Db, config: &Config, token: &str, account: &str, home: &std::path::Path) {
    let now = store::now_ms();
    let due: Vec<(String, i64)> = {
        let c = db.lock().unwrap();
        let Ok(mut q) = c.prepare("SELECT id,at FROM discord_dot_closing WHERE next<=?1") else { return };
        q.query_map([now], |r| Ok((r.get(0)?, r.get(1)?))).map(|rows| rows.flatten().collect()).unwrap_or_default()
    };
    for (id, at) in due {
        if still_answering(db, &id) {
            continue;
        }
        match close(db, config, token, account, home, &id) {
            Ok(()) => cancel_close(db, &id),
            Err(e) => {
                store::note(db, "discord-status-dots", &format!("{id}: chiusura non riuscita: {e}"));
                if now - at > CLOSE_GIVE_UP_MS {
                    cancel_close(db, &id);
                } else {
                    let _ = db.lock().unwrap().execute("UPDATE discord_dot_closing SET next=?2 WHERE id=?1", (&id, now + 60_000));
                }
            }
        }
    }
}
fn close_payload(meta: &Value) -> Result<Value, String> {
    if meta["guild_id"].as_str() != Some(guild())
        || !matches!(meta["type"].as_u64(), Some(10 | 11 | 12))
    {
        return Err("chiusura consentita solo ai thread del server configurato".into());
    }
    Ok(
        json!({"name": prefixed(meta["name"].as_str().ok_or("nome assente")?, State::Closed), "archived": true}),
    )
}
fn close_with(
    meta: &Value,
    mut patch: impl FnMut(Value) -> Result<(u16, Value), String>,
) -> Result<Value, String> {
    let payload = close_payload(meta)?;
    if is_archived(meta) {
        if meta["name"] == payload["name"] {
            return Ok(meta.clone());
        }
        // Discord rinomina un archiviato solo riaprendolo: prima archived:false col nome, poi di nuovo archived:true.
        // Prima lo si lasciava com'era e `jc thread chiudi` diceva «chiuso» senza aver cambiato niente (23/11).
        let (status, body) = patch(json!({"name": payload["name"], "archived": false}))?;
        if !(200..300).contains(&status) {
            return Err(format!("riapertura per rinominare: HTTP {status}: {body}"));
        }
        let (status, body) = patch(json!({"archived": true}))?;
        if !(200..300).contains(&status) {
            return Err(format!("rinominato ma rimasto aperto, riarchiviazione: HTTP {status}: {body}"));
        }
        return Ok(body);
    }
    let (status, body) = patch(payload)?;
    if !(200..300).contains(&status) {
        return Err(format!("chiusura: HTTP {status}: {body}"));
    }
    Ok(body)
}
pub fn close(
    db: &Db,
    config: &Config,
    token: &str,
    account: &str,
    home: &std::path::Path,
    id: &str,
) -> Result<(), String> {
    set_guild(&config.guild_id);
    if id.parse::<u64>().is_err() {
        return Err("id thread non valido".into());
    }
    init(db);
    let lock =
        thread_lock(home, id)?.ok_or("thread in aggiornamento: riprovare fra pochi secondi")?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let (status, meta) = api(&agent, token, id, None)?;
    if status != 200 {
        return Err(format!("lettura thread: HTTP {status}"));
    }
    if idle_close_outdated(db, id, &meta) {
        cancel_close(db, id);
        cache_metadata(db, id, &meta);
        return Ok(());
    }
    let closed = close_with(&meta, |payload| {
        if is_deferred(db) {
            return Err("Discord in attesa dopo un 429: riprovare più tardi".into());
        }
        // La sola riarchiviazione dopo una rinomina non è una rinomina: non spende budget.
        if let Some(name) = payload["name"].as_str()
            && !reserve_rename(db, id, name)?
        {
            return Err("budget rinomine esaurito: riprovare dopo dieci minuti".into());
        }
        let result = api(&agent, token, id, Some(payload))?;
        if result.0 == 429 {
            defer_all(db, &result.1);
        }
        Ok(result)
    })?;
    cache_metadata(db, id, &closed);
    cancel_close(db, id);
    // Chiudere vale più della pausa: ✅ la cancella.
    set_paused(db, id, false, "");
    drop(lock);
    // Il ciclo esclude il thread appena chiuso e ricalcola il padre col budget normale.
    if let Err(e) = cycle(db, config, token, account, home) {
        store::note(db, "discord-status-dots", &e);
    }
    Ok(())
}

fn cycle(
    db: &Db,
    config: &Config,
    token: &str,
    account: &str,
    home: &std::path::Path,
) -> Result<(), String> {
    if crate::route::OURS.of("discord").len() < config.accounts {
        return Ok(());
    }
    let channel = crate::channel::send_key("discord", account);
    let scheduled = scheduled_threads(db, home, &channel)?;

    let mut candidates: BTreeSet<String> = {
        let c = db.lock().unwrap();
        let mut q=c.prepare("SELECT coalesce(thread,chat) FROM turns WHERE channel=?1 OR channel LIKE ?1||':%' UNION SELECT coalesce(thread,chat) FROM bg_jobs WHERE channel=?1 OR channel LIKE ?1||':%' UNION SELECT coalesce(thread,chat) FROM outbox WHERE channel=?1 OR channel LIKE ?1||':%' UNION SELECT id FROM discord_dots WHERE parent IS NOT NULL").map_err(|e|e.to_string())?;
        q.query_map([&channel], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .filter(|s| s.parse::<u64>().is_ok())
            .collect()
    };
    candidates.extend(scheduled.iter().cloned());
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let probe = crate::launch::HttpProbe::new(home.to_path_buf());
    let mut parents: BTreeMap<String, Vec<State>> = BTreeMap::new();
    {
        let c = db.lock().unwrap();
        if let Ok(mut q) =
            c.prepare("SELECT DISTINCT parent FROM discord_dots WHERE parent IS NOT NULL")
        {
            if let Ok(rows) = q.query_map([], |r| r.get::<_, String>(0)) {
                for parent in rows.filter_map(Result::ok) {
                    if !config.exclude_channels.contains(&parent) {
                        parents.entry(parent).or_default();
                    }
                }
            }
        }
    }
    for id in candidates {
        if config.exclude_channels.contains(&id) {
            continue;
        }
        // Il lock precede il GET: nessuna rinomina può scavalcare la chiusura della CLI.
        // a thread about to be closed keeps its name: a rename now would spend the budget the close needs
        if is_closing(db, &id) {
            continue;
        }
        let Some(_lock) = thread_lock(home, &id)? else {
            continue;
        };
        let Some((meta, refreshed)) = metadata(db, &agent, token, &id)? else {
            continue;
        };
        if meta["guild_id"].as_str() != Some(guild())
            || !matches!(meta["type"].as_u64(), Some(10 | 11 | 12))
        {
            continue;
        }
        // Rinominare un thread archiviato lo riaprirebbe (e Discord risponde 400): si salta.
        if meta["thread_metadata"]["archived"].as_bool() == Some(true) {
            continue;
        }
        let Some(parent) = meta["parent_id"].as_str() else {
            continue;
        };
        if config.exclude_channels.iter().any(|x| x == parent) {
            continue;
        }
        let working = match working_in_thread(db, &channel, &id).and_then(|busy| {
            if busy {
                Ok(true)
            } else {
                topics_working(db, &probe, &channel, &id)
            }
        }) {
            Ok(busy) => busy,
            Err(e) => {
                store::note(db, "discord-status-dots", &e);
                continue;
            }
        };
        let paused = is_paused(db, &id);
        let (names, reply) = if !working
            && (!scheduled.contains(&id) || was_closed(db, &id))
            && (!paused || was_closed(db, &id))
        {
            match waiting_names(db, &agent, token, &id, &meta) {
                Ok(details) => details,
                Err(e) => {
                    store::note(db, "discord-status-dots", &e);
                    continue;
                }
            }
        } else {
            (Vec::new(), Reply::Silent)
        };
        let working = working || working_in_thread(db, &channel, &id)?;
        if !working && !paused && !scheduled.contains(&id) {
            match close_if_finished(db, config, &agent, token, &id, (&meta, refreshed), reply) {
                Ok(true) => {
                    // no rename now: it would spend the budget the close needs
                    parents.entry(parent.to_owned()).or_default();
                    continue;
                }
                Ok(false) => {}
                Err(e) => store::note(db, "discord-status-dots", &e),
            }
        }
        let state = reopened_state(
            working,
            scheduled.contains(&id),
            was_closed(db, &id),
            reply,
            paused,
        );
        parents.entry(parent.to_owned()).or_default().push(state);
        if !refreshed && metadata_interval(db, &meta, &id) == 1_800_000 {
            continue;
        }
        if let Some(name) = meta["name"].as_str() {
            if let Err(e) = reconcile_with_meta(
                db,
                &agent,
                token,
                &id,
                Some(parent),
                name,
                state,
                refreshed.then_some(&meta),
                &names,
            ) {
                store::note(db, "discord-status-dots", &e);
            }
        }
    }
    for (id, states) in parents {
        let Some((meta, refreshed)) = metadata(db, &agent, token, &id)? else {
            continue;
        };
        if meta["guild_id"].as_str() == Some(guild()) {
            if let Some(name) = meta["name"].as_str() {
                if let Err(e) = reconcile_with_meta(
                    db,
                    &agent,
                    token,
                    &id,
                    None,
                    name,
                    summary(states),
                    refreshed.then_some(&meta),
                    &[],
                ) {
                    store::note(db, "discord-status-dots", &e);
                }
            }
        }
    }
    Ok(())
}
fn metadata(
    db: &Db,
    agent: &ureq::Agent,
    token: &str,
    id: &str,
) -> Result<Option<(Value, bool)>, String> {
    let cached: Option<(String, i64)> = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT metadata,fetched FROM discord_dots WHERE id=?1 AND metadata IS NOT NULL",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    if let Some((ref body, t)) = cached {
        let meta: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
        remember_closed(db, id, &meta);
        if store::now_ms() - t < metadata_interval(db, &meta, id) || is_deferred(db) {
            return Ok(serde_json::from_str(body).ok().map(|v| (v, false)));
        }
    }
    if is_deferred(db) {
        return Ok(None);
    }
    let (status, meta) = match api(agent, token, id, None) {
        Ok(v) => v,
        Err(e) => {
            store::note(db, "discord-status-dots", &e);
            return Ok(None);
        }
    };
    if status == 429 {
        defer_all(db, &meta);
        return Ok(cached
            .and_then(|(body, _)| serde_json::from_str(&body).ok())
            .map(|v| (v, false)));
    }
    if status != 200 {
        return Ok(None);
    }
    remember_closed(db, id, &meta);
    let _=db.lock().unwrap().execute("INSERT INTO discord_dots(id,desired,metadata,fetched) VALUES(?1,'',?2,?3) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,fetched=excluded.fetched",(id,meta.to_string(),store::now_ms()));
    Ok(Some((meta, true)))
}
fn is_deferred(db: &Db) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM discord_dots WHERE retry > ?1)",
            [store::now_ms()],
            |r| r.get(0),
        )
        .unwrap_or(false)
}
fn defer_all(db: &Db, body: &Value) {
    let retry =
        store::now_ms() + (body["retry_after"].as_f64().unwrap_or(60.0) * 1000.0).ceil() as i64;
    let c = db.lock().unwrap();
    let _=c.execute("INSERT INTO discord_dots(id,desired,retry) VALUES('global','',?1) ON CONFLICT(id) DO UPDATE SET retry=max(retry,excluded.retry)",[retry]);
    let _ = c.execute("UPDATE discord_dots SET retry=max(retry,?1)", [retry]);
}
#[cfg(test)]
fn reconcile(
    db: &Db,
    agent: &ureq::Agent,
    token: &str,
    id: &str,
    parent: Option<&str>,
    current: &str,
    state: State,
) -> Result<(), String> {
    reconcile_with_meta(db, agent, token, id, parent, current, state, None, &[])
}
fn reconcile_with_meta(
    db: &Db,
    agent: &ureq::Agent,
    token: &str,
    id: &str,
    parent: Option<&str>,
    current: &str,
    state: State,
    fresh: Option<&Value>,
    names: &[String],
) -> Result<(), String> {
    let added = added_labels(db, id);
    let desired = desired_name(current, state, parent, names, &added);
    let now = store::now_ms();
    let (history, retry): (Vec<i64>, i64) = {
        let c = db.lock().unwrap();
        c.execute("INSERT INTO discord_dots(id,parent,desired) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET desired=excluded.desired,parent=excluded.parent",(id,parent,&desired)).map_err(|e|e.to_string())?;
        c.query_row(
            "SELECT history,retry FROM discord_dots WHERE id=?1",
            [id],
            |r| {
                Ok((
                    serde_json::from_str(&r.get::<_, String>(0)?).unwrap_or_default(),
                    r.get(1)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?
    };
    if (desired == current && state != State::Closed)
        || !budget_ready(&history, retry, now)
        || is_deferred(db)
    {
        return Ok(());
    }
    // Un nome cambiato da una persona dopo la cache resta la base autorevole.
    let (status, meta) = if let Some(meta) = fresh {
        (200, meta.clone())
    } else {
        api(agent, token, id, None)?
    };
    if status == 429 {
        defer_all(db, &meta);
        return Ok(());
    }
    if status != 200 {
        return Err(format!("lettura prima della rinomina {id}: HTTP {status}"));
    }
    // La cache può precedere un'archiviazione manuale: controllare anche la lettura fresca.
    if is_archived(&meta) {
        cache_metadata(db, id, &meta);
        return Ok(());
    }
    let live = meta["name"].as_str().ok_or("nome Discord assente")?;
    let desired = desired_name(live, state, parent, names, &added);
    let labels_now = computed_labels(live, state, names, &added);
    if desired == live && state != State::Closed {
        cache_metadata(db, id, &meta);
        return Ok(());
    }
    db.lock()
        .unwrap()
        .execute(
            "UPDATE discord_dots SET desired=?2 WHERE id=?1",
            (id, &desired),
        )
        .map_err(|e| e.to_string())?;
    // Prenotazione atomica anche rispetto a `jc thread chiudi`, in un altro processo.
    if !reserve_rename(db, id, &desired)? {
        return Ok(());
    }
    let now = store::now_ms();
    let payload = if state == State::Closed {
        close_payload(&meta)?
    } else {
        json!({"name":desired})
    };
    let (status, body) = api(agent, token, id, Some(payload))?;
    if status == 429 {
        defer_all(db, &body);
    } else if !(200..300).contains(&status) {
        return Err(format!("rinomina {id}: HTTP {status}"));
    } else {
        let mut meta = meta;
        if state == State::Closed {
            meta["thread_metadata"]["archived"] = json!(true);
        }
        meta["name"] = body.get("name").cloned().unwrap_or_else(|| json!(desired));
        remember_closed(db, id, &meta);
        if parent.is_some() {
            remember_added(db, id, &labels_now);
        }
        let _ = db.lock().unwrap().execute(
            "UPDATE discord_dots SET metadata=?2,fetched=?3 WHERE id=?1",
            (id, meta.to_string(), now),
        );
        store::note(
            db,
            "discord-status-dots",
            &format!("{id}: {current} → {desired}"),
        );
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    const OWNER_ID: &str = "100000000000000005";
    #[test]
    fn reopened_closed_thread_closes_only_without_a_request() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        let meta = json!({"guild_id":guild(),"type":11,"name":"✅ Titolo","thread_metadata":{"archived":true}});
        cache_metadata(&db, "123", &meta);
        cache_metadata(
            &db,
            "123",
            &json!({"name":"⏳ Titolo","thread_metadata":{"archived":false}}),
        );
        assert!(was_closed(&db, "123"));
        for (text, expected, names) in [
            ("Cron completato, exit 0.", State::Closed, vec![]),
            ("il proprietario, confermi?", State::Waiting, vec![]),
            (
                "<@123456> verifica conclusa",
                State::Waiting,
                vec!["Marta".into()],
            ),
        ] {
            let reply = if needs_reply(text) { Reply::Asks } else { Reply::Silent };
            let state = reopened_state(false, false, was_closed(&db, "123"), reply, false);
            assert_eq!(state, expected);
            if state == State::Closed {
                let mut open = meta.clone();
                open["name"] = json!("⏳ Titolo");
                open["thread_metadata"]["archived"] = json!(false);
                let mut patches = Vec::new();
                close_with(&open, |p| {
                    patches.push(p.clone());
                    Ok((200, p))
                })
                .unwrap();
                assert_eq!(patches, vec![json!({"name":"✅ Titolo","archived":true})]);
            } else if !names.is_empty() {
                assert_eq!(
                    thread_prefixed("Titolo", state, &names, &[]),
                    "🟢 [Marta] Titolo"
                );
            }
        }
        assert_eq!(reopened_state(true, false, true, Reply::Silent, false), State::Working);
        assert_eq!(reopened_state(false, true, true, Reply::Silent, false), State::Closed);
        // aperto e senza richiesta: non è più 🟢 (20/11)
        assert_eq!(reopened_state(false, false, false, Reply::Silent, false), State::Paused);
        assert_eq!(reopened_state(false, false, false, Reply::Asks, false), State::Waiting);
        // il tag del proprietario su un esito non è una richiesta
        assert!(!needs_reply(&format!("<@{OWNER_ID}> esito")));
        // 22/11 Starlines, sequenza vera: la richiesta d'ok resta la mossa anche dopo la riga d'esito del lavoro (servizio)
        // e una nota di avanzamento che non dichiara niente; si chiude solo quando la persona risponde.
        let run = serde_json::json!([
            {"id":"40","type":0,"author":{"id":JARVIS,"bot":true},"content":format!("<@{OWNER_ID}> ⏳ Pallini: installazione schedulata per stanotte alle 2. Resta aperto: aspetto la prova.")},
            {"id":"35","type":4,"author":{"id":JARVIS,"bot":true},"content":"⏸️ Starlines"},
            {"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":format!("<@{OWNER_ID}> ✅ 26: voci di prezzo: la 66/26 è online")},
            {"id":"20","type":0,"author":{"id":JARVIS,"bot":true},"content":"Offerta 66/26 aggiornata. Resta aperto: aspetto il tuo ok."},
            {"id":"15","type":0,"author":{"id":JARVIS,"bot":true},"content":format!("<@{OWNER_ID}> Prima e dopo")},
            {"id":"10","type":0,"author":{"id":OWNER_ID,"bot":false},"content":"dividi in voci di prezzo"}
        ]);
        let service = |id: &str| id == "30";
        let run = run.as_array().unwrap();
        assert_eq!(deciding_bot_message(run, &service).unwrap()["id"], "20");
        // senza richieste vale la dichiarazione più recente; senza dichiarazioni l'ultimo, anche se è del servizio
        assert_eq!(deciding_bot_message(&run[..3], &service).unwrap()["id"], "40");
        assert_eq!(deciding_bot_message(&run[2..3], &service).unwrap()["id"], "30");
        let old = serde_json::json!([
            {"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":"✅ fatto"},
            {"id":"20","type":0,"author":{"id":OWNER_ID,"bot":false},"content":"ok"},
            {"id":"10","type":0,"author":{"id":JARVIS,"bot":true},"content":"aspetto il tuo ok"}
        ]);
        let none = |_: &str| false;
        assert!(!needs_reply(deciding_bot_message(old.as_array().unwrap(), &none).unwrap()["content"].as_str().unwrap()));
        // 20/11: l'esito del lavoro (riga del servizio) chiude il «<@…> Ricevuto, ti scrivo l'esito» di prima
        let m = "<@1000000000000000001>";
        let job = serde_json::json!([
            {"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":format!("Fatto quello che hai approvato, dal profilo di {m}.\n\nPer me è chiuso: se ti va bene, chiudo il thread.")},
            {"id":"20","type":0,"author":{"id":JARVIS,"bot":true},"content":format!("{m} Ricevuto, procedo. Ti scrivo qui l'esito.")}
        ]);
        let thirty = |id: &str| id == "30";
        assert_eq!(deciding_bot_message(job.as_array().unwrap(), &thirty).unwrap()["id"], "30");
        // un esito più recente chiude la richiesta di prima
        let done = serde_json::json!([
            {"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":"Fatto: l'ho sistemato da solo, è online."},
            {"id":"20","type":0,"author":{"id":JARVIS,"bot":true},"content":"Confermi che lo pubblico?"}
        ]);
        assert_eq!(deciding_bot_message(done.as_array().unwrap(), &none).unwrap()["id"], "30");
        // 22/11: un tag a metà di un esito è il soggetto, non chi deve rispondere; in testa o in «Resta aperto» sì
        assert!(!needs_reply(&format!("Fatto: sono partiti i 4 inviti dal profilo di {m} e i 2 commenti.")));
        assert!(mentioned_people(&addressed(&format!("Fatto: sono partiti gli inviti dal profilo di {m}."))).is_empty());
        assert!(needs_reply(&format!("{m} ecco la bozza del piano editoriale di dicembre.")));
        assert!(needs_reply(&format!("Fatto il primo pezzo. Resta aperto: aspetto da {m} i 5 nominativi.")));
        assert!(!needs_reply(&format!("{m} Fatto: ho pubblicato i due commenti.")));
        // il promemoria «⏰ <@…> oggi tocca alle bozze» è rivolto a lei anche con l'icona davanti
        assert!(needs_reply(&format!("⏰ {m} oggi tocca alle bozze di contenuto. Mettile qui quando sono pronte.")));
    }
    /// Misura, non contratto: `JC_DOTS_SNAPSHOT=<file> cargo test --lib live_snapshot -- --ignored --nocapture` rilegge
    /// thread veri (messaggi dall'API e id delle righe di servizio dalla coda d'uscita) e stampa 🟢/⏸️ secondo la regola di
    /// oggi accanto al nome vivo. Serve a contare i pallini sbagliati prima e dopo una modifica.
    #[test]
    #[ignore]
    fn live_snapshot() {
        let Ok(path) = std::env::var("JC_DOTS_SNAPSHOT") else { return };
        let threads: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        for t in &threads {
            let service: Vec<&str> = t["service"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
            let messages = t["messages"].as_array().unwrap();
            let reply = match deciding_bot_message(messages, &|id| service.contains(&id)) {
                None => Reply::HumanLast,
                Some(m) => {
                    let id = m["id"].as_str().and_then(|i| i.parse::<u64>().ok());
                    let content = m["content"].as_str().unwrap_or("");
                    if messages.iter().any(|x| x["author"]["bot"] != true && x["id"].as_str().and_then(|i| i.parse::<u64>().ok()) > id) {
                        Reply::HumanLast
                    } else if needs_reply(content) || !mentioned_people(&addressed(content)).is_empty() {
                        Reply::Asks
                    } else {
                        Reply::Silent
                    }
                }
            };
            let dot = if reply == Reply::Asks { "🟢" } else { "⏸️" };
            println!("{}\t{}\t{}", t["id"].as_str().unwrap(), dot, t["name"].as_str().unwrap());
        }
    }
    #[test]
    fn background_job_holds_working_through_no_reply_and_wake() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        db.lock().unwrap().execute("INSERT INTO bg_jobs(turn_id,key,channel,chat,thread,chat_type,kind,ref,label,meta,started) VALUES(1,'k','discord:default','456','123','group','command','proc','test','{}',0)", []).unwrap();
        assert!(working_in_thread(&db, "discord:default", "123").unwrap());
        assert!(!working_in_thread(&db, "discord:other", "123").unwrap());
        assert!(!working_in_thread(&db, "discord:default", "456").unwrap());
        // il giro dell'account principale («discord») vede anche il lavoro degli altri nostri bot nello stesso server
        db.lock().unwrap().execute("INSERT INTO turns(key,channel,chat,thread,chat_type,text,status,created) VALUES('k','discord:visione','456','789','group','x','pending',0)", []).unwrap();
        assert!(working_in_thread(&db, "discord", "789").unwrap());
        assert!(!working_in_thread(&db, "discord:visione", "123").unwrap());
        db.lock()
            .unwrap()
            .execute("UPDATE bg_jobs SET state='ended'", [])
            .unwrap();
        assert!(working_in_thread(&db, "discord:default", "123").unwrap());
        db.lock()
            .unwrap()
            .execute("UPDATE bg_jobs SET state='closed'", [])
            .unwrap();
        assert!(!working_in_thread(&db, "discord:default", "123").unwrap());
        db.lock()
            .unwrap()
            .execute("UPDATE bg_jobs SET kind='agent',state='running'", [])
            .unwrap();
        assert!(working_in_thread(&db, "discord:default", "123").unwrap());
        db.lock()
            .unwrap()
            .execute("UPDATE bg_jobs SET state='closed'", [])
            .unwrap();
        assert!(!working_in_thread(&db, "discord:default", "123").unwrap());
    }
    #[test]
    fn topics_live_agent_overrides_a_settled_job() {
        struct LiveProbe;
        impl Probe for LiveProbe {
            fn topic_for(&self, _: &str) -> Option<String> {
                None
            }
            fn scripts(&self) -> Result<Value, String> {
                Ok(json!({"scripts":[]}))
            }
            fn live_work(&self, _: &str) -> Result<Value, String> {
                Ok(json!({"rows":[{"kind":"agent","id":"agent","state":"working","startedAt":1}]}))
            }
        }
        let db = store::open(":memory:").unwrap();
        init(&db);
        db.lock().unwrap().execute("INSERT INTO bg_jobs(turn_id,key,channel,chat,chat_type,topic_id,kind,ref,label,meta,started,state) VALUES(1,'k','discord:default','123','group','topic','agent','agent','test','{}',0,'closed')", []).unwrap();
        assert!(!working_in_thread(&db, "discord:default", "123").unwrap());
        assert!(topics_working(&db, &LiveProbe, "discord:default", "123").unwrap());
        assert!(!topics_working(&db, &LiveProbe, "discord:default", "456").unwrap());
    }
    #[test]
    fn rename_and_thread_events_do_not_hide_the_last_bot_question() {
        let messages = vec![
            json!({"type":18,"author":{"id":JARVIS},"content":""}),
            json!({"type":4,"author":{"id":JARVIS},"content":"titolo"}),
            json!({"type":0,"author":{"id":JARVIS},"content":"il proprietario, confermi?"}),
        ];
        assert!(needs_reply(
            last_bot_message(&messages).unwrap()["content"]
                .as_str()
                .unwrap()
        ));
        let reply = vec![json!({"type":19,"author":{"id":JARVIS},"content":"<@123456> confermi"})];
        assert!(needs_reply(
            last_bot_message(&reply).unwrap()["content"]
                .as_str()
                .unwrap()
        ));
    }
    #[test]
    fn new_bot_mention_invalidates_message_cache_even_while_still_green() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        let id = "1000000000000000002";
        let path = format!("channels/{id}/messages?limit=100");
        let old = json!([{"id":"1571680000000000000","type":0,"author":{"id":JARVIS},"content":"il proprietario, confermi?"}]);
        let new = json!([{"id":"1000000000000000003","type":0,"author":{"id":JARVIS},"content":"<@100000000000000004> confermi?"}]);
        let meta = json!({"name":"🟢 Disdetta consulente del lavoro","last_message_id":"1000000000000000003"});
        let seed = |body: &Value| {
            db.lock()
                .unwrap()
                .execute(
                    "INSERT OR REPLACE INTO discord_dot_cache VALUES(?1,?2,?3)",
                    (&path, body.to_string(), store::now_ms()),
                )
                .unwrap();
        };
        seed(&old);
        let mut reads = Vec::new();
        let (names, _) = waiting_names_with(&db, id, &meta, |requested, _| {
            reads.push(requested.to_owned());
            if requested == path {
                let count: i64 = db
                    .lock()
                    .unwrap()
                    .query_row(
                        "SELECT count(*) FROM discord_dot_cache WHERE key=?1",
                        [&path],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    count, 0,
                    "la pagina vecchia deve essere invalidata prima della lettura"
                );
                seed(&new);
                Ok(new.clone())
            } else {
                assert_eq!(
                    requested,
                    format!("guilds/{}/members/100000000000000004", guild())
                );
                Ok(json!({"nick":"Alessandro"}))
            }
        })
        .unwrap();
        assert_eq!(reads.len(), 2);
        assert_eq!(
            thread_prefixed(meta["name"].as_str().unwrap(), State::Waiting, &names, &[]),
            "🟢 [Alessandro] Disdetta consulente del lavoro"
        );
        waiting_names_with(&db, id, &meta, |requested, _| {
            if requested == path {
                let body: String = db
                    .lock()
                    .unwrap()
                    .query_row(
                        "SELECT body FROM discord_dot_cache WHERE key=?1",
                        [&path],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), new);
                Ok(new.clone())
            } else {
                Ok(json!({"nick":"Alessandro"}))
            }
        })
        .unwrap();
    }
    #[test]
    fn audited_recipient_only_applies_to_the_audited_message() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        db.lock()
            .unwrap()
            .execute(
                "INSERT INTO discord_dot_assignment VALUES('123','10','[\"Marta\"]')",
                [],
            )
            .unwrap();
        assert_eq!(
            assigned_names(&db, "123", "10").unwrap(),
            Some(vec!["Marta".into()])
        );
        assert_eq!(assigned_names(&db, "123", "11").unwrap(), None);
        assert_eq!(assigned_names(&db, "456", "10").unwrap(), None);
    }
    #[test]
    fn owner_tag_survives_every_state_without_duplicates() {
        let marta = vec!["Marta".to_string()];
        // ⏳ → 🟢 → ⏳ → ✅ con la quadra messa dalla persona o da Visione.
        let mut name = "⏳ [Marta] Attività quotidiana LinkedIn".to_string();
        for (state, expected) in [
            (State::Waiting, "🟢 [Marta] Attività quotidiana LinkedIn"),
            (State::Working, "⏳ [Marta] Attività quotidiana LinkedIn"),
            (State::Scheduled, "🕒 [Marta] Attività quotidiana LinkedIn"),
            (State::Closed, "✅ [Marta] Attività quotidiana LinkedIn"),
        ] {
            // In attesa i nomi calcolati coincidono col tag: nessun doppione.
            name = thread_prefixed(&name, state, &marta, &[]);
            assert_eq!(name, expected);
            assert!(!name.contains("[Marta] [Marta]"));
        }
        // Il doppione di una volta si ripulisce.
        assert_eq!(
            thread_prefixed("🟢 [Marta] [Marta] T", State::Waiting, &marta, &[]),
            "🟢 [Marta] T"
        );
        // Nomi diversi: si uniscono senza ripetere; poi, a risposta data, restano solo quelli di proprietà.
        let both = vec!["Marta".to_string(), "Giuseppe".to_string()];
        let waiting = thread_prefixed("⏳ [Marta] T", State::Waiting, &both, &[]);
        assert_eq!(waiting, "🟢 [Marta, Giuseppe] T");
        let added = computed_labels("⏳ [Marta] T", State::Waiting, &both, &[]);
        assert_eq!(added, vec!["Giuseppe".to_string()]);
        assert_eq!(
            thread_prefixed(&waiting, State::Working, &[], &added),
            "⏳ [Marta] T"
        );
        // Etichetta solo calcolata (nessuna quadra prima): sparisce fuori dall'attesa, come prima.
        let waiting = thread_prefixed("T", State::Waiting, &marta, &[]);
        assert_eq!(waiting, "🟢 [Marta] T");
        assert_eq!(
            thread_prefixed(&waiting, State::Working, &[], &marta),
            "⏳ T"
        );
        // Il limite dei 100 caratteri vale anche con il tag di proprietà.
        assert_eq!(
            thread_prefixed(&format!("[Marta] {}", "x".repeat(120)), State::Waiting, &both, &[])
                .chars()
                .count(),
            100
        );
    }
    #[test]
    fn remembered_labels_are_stored_per_thread() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        assert!(added_labels(&db, "1").is_empty());
        remember_added(&db, "1", &["Giuseppe".to_string()]);
        remember_added(&db, "2", &[]);
        assert_eq!(added_labels(&db, "1"), vec!["Giuseppe".to_string()]);
        remember_added(&db, "1", &[]);
        assert!(added_labels(&db, "1").is_empty());
    }
    #[test]
    fn waiting_labels_follow_mentions_and_state() {
        let names = vec!["Marta".into()];
        assert_eq!(
            thread_prefixed("Titolo", State::Waiting, &names, &[]),
            "🟢 [Marta] Titolo"
        );
        for state in [State::Working, State::Scheduled, State::Closed, State::Idle] {
            assert_eq!(
                thread_prefixed("🟢 [Marta] Titolo", state, &[], &["Marta".into()]),
                format!("{}Titolo", state.prefix())
            );
        }
        assert_eq!(
            thread_prefixed("🟢 [Marta] Titolo", State::Waiting, &["Giuseppe".into()], &["Marta".into()]),
            "🟢 [Giuseppe] Titolo"
        );
        assert_eq!(
            thread_prefixed("🟢 [Marta] Titolo", State::Waiting, &names, &[]),
            "🟢 [Marta] Titolo"
        );
        assert_eq!(
            thread_prefixed("[Manuale] Titolo", State::Working, &[], &[]),
            "⏳ [Manuale] Titolo"
        );
        assert_eq!(
            thread_prefixed("⏳ [Manuale] Titolo", State::Closed, &[], &[]),
            "✅ [Manuale] Titolo"
        );
        assert_eq!(
            thread_prefixed("🟢 [nota manuale] Titolo", State::Working, &[], &[]),
            "⏳ [nota manuale] Titolo"
        );
        assert_eq!(
            thread_prefixed(&"x".repeat(100), State::Waiting, &names, &[])
                .chars()
                .count(),
            100
        );
        assert_eq!(
            thread_prefixed("X", State::Waiting, &["Marta".into(), "Giuseppe".into()], &[]),
            "🟢 [Marta, Giuseppe] X"
        );
        assert!(mentioned_people(&format!("<@123> <@{OWNER_ID}>")).is_empty());
        assert_eq!(
            mentioned_people("<@123> <@!456> <@123>"),
            vec!["123", "456"]
        );
        assert_eq!(
            first_name(&json!({"nick":"Marta Rossi","user":{"global_name":"Altro"}})),
            Some("Marta".into())
        );
        assert_eq!(
            first_name(&json!({"user":{"global_name":"Giuseppe Rossi","username":"altro"}})),
            Some("Giuseppe".into())
        );
    }
    #[test]
    fn scheduled_and_owner_reply_lifecycle() {
        assert_eq!(thread_state(false, true, false), State::Scheduled);
        assert_eq!(thread_state(true, true, false), State::Working);
        let db = store::open(":memory:").unwrap();
        init(&db);
        observe_sent(&db, "123", "10");
        observe_owner(&db, "123", "11");
        assert_eq!(thread_state(false, false, false), State::Waiting);
        assert_eq!(thread_state(false, true, true), State::Closed);
        assert_eq!(
            summary([State::Waiting, State::Scheduled]),
            State::Scheduled
        );
        assert_eq!(summary([State::Working, State::Scheduled]), State::Working);
    }
    #[test]
    fn close_is_one_atomic_patch_and_archived_closed_is_untouched() {
        let meta = json!({"guild_id":guild(),"type":11,"name":"🕒 ⏳ 🟢 Titolo","thread_metadata":{"archived":false}});
        let mut calls = Vec::new();
        let result = close_with(&meta, |payload| {
            calls.push(payload.clone());
            Ok((
                200,
                json!({"thread_metadata":{"archived":true},"name":payload["name"]}),
            ))
        })
        .unwrap();
        assert_eq!(calls, vec![json!({"name":"✅ Titolo","archived":true})]);
        assert_eq!(prefixed("✅ Titolo", State::Working), "⏳ Titolo");
        assert!(is_archived(&result));
        let mut archived = meta.clone();
        archived["thread_metadata"]["archived"] = json!(true);
        archived["name"] = json!("✅ Titolo");
        close_with(&archived, |_| panic!("già chiuso: niente da rinominare")).unwrap();
        let mut other = meta.clone();
        other["guild_id"] = json!("other");
        assert!(close_with(&other, |_| panic!("altro server")).is_err());
    }
    #[test]
    fn reconciliation_never_patches_a_freshly_archived_thread() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        let meta = json!({"name":"Titolo","parent_id":"456","thread_metadata":{"archived":true}});
        let agent = ureq::Agent::new_with_defaults();
        reconcile_with_meta(
            &db,
            &agent,
            "invalid",
            "123",
            Some("456"),
            "Titolo",
            State::Waiting,
            Some(&meta),
            &[],
        )
        .unwrap();
        let history: String = db
            .lock()
            .unwrap()
            .query_row("SELECT history FROM discord_dots WHERE id='123'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(history, "[]");
    }
    #[test]
    fn old_and_archived_metadata_is_cached_for_thirty_minutes() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        let now = store::now_ms();
        let old = json!({"id":"123","name":"vecchio","last_message_id":"123"});
        let archived = json!({"name":"chiuso","thread_metadata":{"archived":true}});
        assert_eq!(refresh_interval(&old, now), 1_800_000);
        assert_eq!(refresh_interval(&archived, now), 1_800_000);
        assert_eq!(refresh_interval(&json!({}), now), 60_000);
        let agent = ureq::Agent::new_with_defaults();
        for meta in [old, archived] {
            cache_metadata(&db, "123", &meta);
            db.lock()
                .unwrap()
                .execute(
                    "UPDATE discord_dots SET fetched=?1 WHERE id='123'",
                    [now - 1_799_000],
                )
                .unwrap();
            let (value, refreshed) = metadata(&db, &agent, "invalid", "123").unwrap().unwrap();
            assert!(!refreshed);
            assert_eq!(value, meta);
        }
    }
    #[test]
    fn scheduled_jobs_use_native_delivery_and_scheduler_next_run() {
        let db = store::open(":memory:").unwrap();
        let home = std::env::temp_dir().join(format!("jc-dot-jobs-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let job = |id: &str,
                   chat: &str,
                   thread: Option<&str>,
                   paused: bool,
                   schedule: Value,
                   channel: &str| {
            json!({
                "id":id,"name":id,"paused":paused,"schedule":schedule,
                "run":{"kind":"agent","prompt":"test"},"deliver":{"channel":channel,"chat":chat,"thread":thread}
            })
        };
        let every = json!({"kind":"every","minutes":60});
        let jobs = json!([
            job("direct", "111", None, false, every.clone(), "discord"),
            job(
                "origin",
                "parent",
                Some("222"),
                false,
                every.clone(),
                "discord"
            ),
            job("paused", "333", None, true, every.clone(), "discord"),
            job(
                "expired",
                "444",
                None,
                false,
                json!({"kind":"at","at":"2000-01-01T00:00:00Z"}),
                "discord"
            ),
            job("other", "555", None, false, every.clone(), "telegram")
        ]);
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        assert_eq!(
            scheduled_threads(&db, &home, "discord").unwrap(),
            BTreeSet::from(["111".into(), "222".into()])
        );
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn thread_lifecycle() {
        assert_eq!(thread_state(true, false, false), State::Working);
        assert_eq!(thread_state(false, false, false), State::Waiting);
        assert_eq!(thread_state(false, false, false), State::Waiting);
        assert_eq!(thread_state(false, false, true), State::Closed);
    }
    #[test]
    fn channel_priority() {
        assert_eq!(summary([State::Waiting, State::Working]), State::Working);
        assert_eq!(summary([State::Idle, State::Waiting]), State::Waiting);
        assert_eq!(summary([]), State::Idle);
    }
    #[test]
    fn prefix_idempotent() {
        for s in [
            State::Idle,
            State::Waiting,
            State::Scheduled,
            State::Working,
        ] {
            let n = prefixed("⏳ 🟢 Titolo 🟢", s);
            assert_eq!(prefixed(&n, s), n);
        }
        assert_eq!(prefixed("Titolo ⏳", State::Idle), "Titolo ⏳");
        assert_eq!(prefixed(&"x".repeat(100), State::Working), "x".repeat(100));
    }
    #[test]
    fn thread_lock_serializes_close_and_worker_without_blocking() {
        let home = std::env::temp_dir().join(format!("jc-dot-lock-{}", std::process::id()));
        let first = thread_lock(&home, "123").unwrap().unwrap();
        assert!(thread_lock(&home, "123").unwrap().is_none());
        assert!(thread_lock(&home, "456").unwrap().is_some());
        drop(first);
        assert!(thread_lock(&home, "123").unwrap().is_some());
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn cli_and_worker_share_persisted_rename_budget() {
        let home = std::env::temp_dir().join(format!("jc-dot-budget-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        {
            let path = home.join("test.sqlite");
            let worker = store::open(path.to_str().unwrap()).unwrap();
            init(&worker);
            let cli = store::open(path.to_str().unwrap()).unwrap();
            assert!(reserve_rename(&worker, "123", "⏳ Titolo").unwrap());
            assert!(reserve_rename(&cli, "123", "Titolo").unwrap());
            assert!(!reserve_rename(&worker, "123", "🟢 Titolo").unwrap());
        }
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn rolling_two_per_ten_minutes() {
        assert!(budget_ready(&[], 0, 0));
        assert!(budget_ready(&[0], 0, 1));
        assert!(!budget_ready(&[0, 1], 0, 599999));
        assert!(budget_ready(&[0, 1], 0, 600000));
        assert!(!budget_ready(&[], 100, 99));
        assert!(budget_ready(&[], 100, 100));
    }
    #[test]
    fn owner_observation_is_monotonic() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        observe_owner(&db, "123", "999");
        observe_owner(&db, "123", "1000");
        observe_owner(&db, "123", "900");
        let v: String = db
            .lock()
            .unwrap()
            .query_row("SELECT msg_id FROM discord_dot_owner", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, "1000");
    }
    #[test]
    fn discord_channel_slug_is_idempotent() {
        assert_eq!(channel_prefixed("⏳-lavoro", State::Working), "⏳-lavoro");
        assert_eq!(
            channel_prefixed("⏳-🟢-lavoro", State::Waiting),
            "🟢-lavoro"
        );
        assert_eq!(channel_prefixed("🟢-lavoro", State::Idle), "lavoro");
    }
    #[test]
    fn persisted_coalescer_keeps_only_latest_desired_without_http() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        let now = store::now_ms();
        db.lock()
            .unwrap()
            .execute(
                "INSERT INTO discord_dots(id,parent,desired,history) VALUES('123','456','old',?1)",
                [serde_json::to_string(&vec![now - 2, now - 1]).unwrap()],
            )
            .unwrap();
        let agent: ureq::Agent = ureq::Agent::new_with_defaults();
        reconcile(
            &db,
            &agent,
            "invalid",
            "123",
            Some("456"),
            "Titolo",
            State::Working,
        )
        .unwrap();
        reconcile(
            &db,
            &agent,
            "invalid",
            "123",
            Some("456"),
            "Titolo",
            State::Waiting,
        )
        .unwrap();
        let (desired, history): (String, String) = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT desired,history FROM discord_dots WHERE id='123'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(desired, "🟢 Titolo");
        assert_eq!(serde_json::from_str::<Vec<i64>>(&history).unwrap().len(), 2);
    }
    #[test]
    fn unchanged_name_does_not_spend_budget_or_call_http() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        let agent: ureq::Agent = ureq::Agent::new_with_defaults();
        reconcile(
            &db,
            &agent,
            "invalid",
            "123",
            Some("456"),
            "⏳ Titolo",
            State::Working,
        )
        .unwrap();
        let history: String = db
            .lock()
            .unwrap()
            .query_row("SELECT history FROM discord_dots WHERE id='123'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(history, "[]");
    }
    #[test]
    fn rate_limit_persists_and_still_coalesces() {
        let db = store::open(":memory:").unwrap();
        init(&db);
        defer_all(&db, &json!({"retry_after":123.5}));
        let agent: ureq::Agent = ureq::Agent::new_with_defaults();
        reconcile(
            &db,
            &agent,
            "invalid",
            "123",
            Some("456"),
            "Titolo",
            State::Working,
        )
        .unwrap();
        reconcile(
            &db,
            &agent,
            "invalid",
            "123",
            Some("456"),
            "Titolo",
            State::Idle,
        )
        .unwrap();
        assert!(is_deferred(&db));
        let desired: String = db
            .lock()
            .unwrap()
            .query_row("SELECT desired FROM discord_dots WHERE id='123'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(desired, "Titolo");
        init(&db);
        assert!(is_deferred(&db));
    }
    #[test]
    fn paused_state_prefix_strip_and_summary() {
        // prefisso con variation selector, anche per il canale padre
        assert_eq!(prefixed("Titolo", State::Paused), "⏸\u{FE0F} Titolo");
        assert_eq!(channel_prefixed("zeno", State::Paused), "⏸\u{FE0F}-zeno");
        // split_tags toglie ⏸️ e ⏸ (senza FE0F) e passa a qualunque altro stato senza accumulare pallini
        for name in ["⏸\u{FE0F} Titolo", "⏸ Titolo"] {
            assert_eq!(split_tags(name).1, "Titolo");
            assert_eq!(prefixed(name, State::Waiting), "🟢 Titolo");
            assert_eq!(prefixed(name, State::Paused), "⏸\u{FE0F} Titolo");
        }
        for name in ["⏸\u{FE0F}-zeno", "⏸-zeno", "⏸\u{FE0F} zeno"] {
            assert_eq!(channel_prefixed(name, State::Waiting), "🟢-zeno");
        }
        // un ⏸ dentro il titolo resta al suo posto
        assert_eq!(split_tags("Pausa ⏸ caffè").1, "Pausa ⏸ caffè");
        // nessuna etichetta [Nome] in pausa, le quadre manuali restano
        let names = vec!["Marta".to_string()];
        assert_eq!(
            thread_prefixed("🟢 [Marta] Titolo", State::Paused, &names, &["Marta".into()]),
            "⏸\u{FE0F} Titolo"
        );
        assert_eq!(
            thread_prefixed("[Manuale] Titolo", State::Paused, &names, &[]),
            "⏸\u{FE0F} [Manuale] Titolo"
        );
        // pesi del riepilogo: la pausa pesa meno di Waiting, più di niente
        assert_eq!(summary([State::Waiting, State::Paused]), State::Waiting);
        assert_eq!(summary([State::Paused, State::Waiting]), State::Waiting);
        assert_eq!(summary([State::Paused, State::Idle, State::Closed]), State::Paused);
        assert_eq!(summary([State::Paused, State::Scheduled]), State::Scheduled);
        assert_eq!(summary([State::Paused, State::Working]), State::Working);
    }

    #[test]
    fn green_only_when_the_last_message_asks_someone() {
        // casi veri del 20/11: 🟢 solo se tocca a una persona
        let owner = format!("<@{OWNER_ID}>");
        for (text, asks) in [
            (format!("{owner} Qui seguo il pagamento. Faccio tutto io. Ti scrivo qui solo l'esito."), false),
            (format!("{owner} Conio uno stato nuovo, stima 40 min."), false),
            ("❌ Non riesco a rispondere ora: riprova tra qualche minuto.".into(), false),
            ("Resta aperto: aspetto da AWS la nota di credito di ottobre.".into(), false),
            ("Resta aperto: aspetto la risposta del supporto LinkedIn.".into(), false),
            ("Pagina: <https://x.dev/a?b=1> e «chi manda cosa?» in bozza.".into(), false),
            ("Resta aperto: aspetto il tuo ok su questa strada.".into(), true),
            (format!("Resta aperto: aspetto che {owner} entri in Stripe."), true),
            (format!("Resta aperto: aspetto da {owner} il Face ID su Instagram."), true),
            ("Mi confermi il testo, o mi dici cosa cambiare? Poi la mando.".into(), true),
            ("**Da decidere**\n1. A\n2. B\nok / ok ma 2 no".into(), true),
            ("Per me è chiuso: se ti va bene, chiudo il thread.".into(), false),
            ("Resta aperto: aspetto il merge da <@1000000000000000001>.".into(), true),
        ] {
            assert_eq!(needs_reply(&text), asks, "{text}");
        }
        // il proprietario ha scritto per ultimo e nessun turno gira: tocca a noi, non a lui
        assert_eq!(reopened_state(false, false, false, Reply::HumanLast, false), State::Paused);
        assert_eq!(reopened_state(false, false, true, Reply::HumanLast, false), State::Paused);
        assert_eq!(reopened_state(false, false, true, Reply::Asks, false), State::Waiting);
    }
    #[test]
    fn paused_thread_states_and_persistence() {
        // lavoro in corso: ⏳; poi si torna ⏸️, non 🟢; un job futuro vince; chiuso vince
        assert_eq!(reopened_state(true, false, false, Reply::Asks, true), State::Working);
        assert_eq!(reopened_state(false, false, false, Reply::Asks, true), State::Paused);
        assert_eq!(reopened_state(false, true, false, Reply::Asks, true), State::Scheduled);
        assert_eq!(reopened_state(false, false, true, Reply::Silent, true), State::Closed);
        assert_eq!(reopened_state(false, false, false, Reply::Asks, false), State::Waiting);
        // tabella: pausa, riprendi, e chiudere la cancella
        let db = store::open(":memory:").unwrap();
        init(&db);
        assert!(!is_paused(&db, "9"));
        set_paused(&db, "9", true, "aspetta Zeno");
        assert!(is_paused(&db, "9"));
        set_paused(&db, "9", false, "");
        assert!(!is_paused(&db, "9"));
    }
    /// 23/11: una richiesta aperta alla persona vince su lavoro in corso e job futuro; la pausa voluta resta sopra.
    #[test]
    fn open_request_beats_working_and_scheduled() {
        assert_eq!(reopened_state(true, false, false, Reply::Asks, false), State::Waiting);
        assert_eq!(reopened_state(false, true, false, Reply::Asks, false), State::Waiting);
        assert_eq!(reopened_state(true, true, true, Reply::Asks, false), State::Waiting);
        assert_eq!(reopened_state(true, false, false, Reply::Silent, false), State::Working);
        assert_eq!(reopened_state(false, true, false, Reply::Silent, false), State::Scheduled);
        assert_eq!(reopened_state(true, false, false, Reply::HumanLast, false), State::Working);
    }
    /// 23/11: «aspetto dal proprietario» e «se vuoi gli preparo» chiedono a lui la mossa; thread mostrati ⏸️ invece di 🟢.
    #[test]
    fn request_recognizes_waiting_on_owner_and_offers() {
        assert!(needs_reply("Bozza pronta. Resta aperto: aspetto che il proprietario dia il via per l'invio."));
        assert!(needs_reply("Aspetto che il proprietario scelga il formato."));
        assert!(needs_reply("Fatto il primo giro. Se vuoi gli preparo anche la mail di accompagnamento."));
        assert!(!needs_reply("Fatto: ho pubblicato i due commenti."));
        assert!(!needs_reply("Ho scritto al proprietario l'esito, tutto online."));
        assert!(!needs_reply("Aspetto la build della CI, poi pubblico."));
    }
    /// 23/11: la riga automatica «⏳ Al lavoro…» (`turn.rs`) mostra il comando in corso e il suo «$?» non è una domanda:
    /// un thread chiuso ✅ su richiesta tornava 🟢 mezz'ora dopo.
    #[test]
    fn progress_line_is_not_a_move() {
        let none = |_: &str| false;
        let closed = json!([
            {"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":"⏳ Al lavoro…\nbun test; echo exit=$?"},
            {"id":"20","type":0,"author":{"id":JARVIS,"bot":true},"content":"Fatto: è online. Per me è chiuso."}
        ]);
        let m = deciding_bot_message(closed.as_array().unwrap(), &none).unwrap();
        assert_eq!(m["id"], "20");
        assert!(!needs_reply(m["content"].as_str().unwrap()));
        let after_human = json!([
            {"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":"⏳ Al lavoro…\necho exit=$?"},
            {"id":"20","type":0,"author":{"id":OWNER_ID,"bot":false},"content":"vai"},
            {"id":"10","type":0,"author":{"id":JARVIS,"bot":true},"content":"Pubblico?"}
        ]);
        assert_eq!(deciding_bot_message(after_human.as_array().unwrap(), &none).unwrap()["id"], "10");
        let only = json!([{"id":"30","type":0,"author":{"id":JARVIS,"bot":true},"content":"⏳ Al lavoro…\necho exit=$?"}]);
        assert!(deciding_bot_message(only.as_array().unwrap(), &none).is_none());
    }
    /// 23/11: `jc thread chiudi` su un archiviato diceva «chiuso» senza cambiare niente. Discord rinomina un archiviato
    /// solo riaprendolo: PATCH con archived:false e il nome, poi archived:true; un passo che fallisce è un errore.
    #[test]
    fn close_reopens_renames_and_rearchives_archived_thread() {
        let meta = json!({"guild_id":guild(),"type":11,"name":"🟢 Titolo","thread_metadata":{"archived":true}});
        let mut calls = Vec::new();
        let result = close_with(&meta, |payload| {
            calls.push(payload.clone());
            let archived = payload["archived"] == true;
            Ok((200, json!({"name":"✅ Titolo","thread_metadata":{"archived":archived}})))
        })
        .unwrap();
        assert_eq!(calls, vec![json!({"name":"✅ Titolo","archived":false}), json!({"archived":true})]);
        assert!(is_archived(&result));
        // già ✅ e archiviato: niente da fare, niente chiamate
        let done = json!({"guild_id":guild(),"type":11,"name":"✅ Titolo","thread_metadata":{"archived":true}});
        close_with(&done, |_| panic!("già chiuso")).unwrap();
        // riapertura rifiutata
        assert!(close_with(&meta, |_| Ok((403, json!({"message":"Missing Permissions"})))).is_err());
        // rinominato ma non riarchiviato: errore che lo dice
        let mut n = 0;
        let err = close_with(&meta, |_| {
            n += 1;
            Ok(if n == 1 { (200, json!({})) } else { (429, json!({"retry_after":5})) })
        })
        .unwrap_err();
        assert!(err.contains("aperto"), "{err}");
    }

    #[test]
    fn the_guild_comes_from_the_instance_config() {
        let c: Config = serde_json::from_str(r#"{"enabled":true,"excludeChannels":[],"guildId":"100000000000000001"}"#).unwrap();
        assert_eq!(c.guild_id, "100000000000000001");
        assert_eq!(c.guild_id, guild());
        assert_eq!(Config::default().guild_id, "");
    }

    const HOUR: i64 = 3_600_000;

    fn snowflake(ms: i64) -> String {
        (((ms - 1_420_070_400_000) as u64) << 22).to_string()
    }
    /// A fake Discord: each thread has metadata and messages; anything else answers `{}`.
    struct FakeThreads {
        db: Db,
        home: std::path::PathBuf,
        threads: std::sync::Arc<std::sync::Mutex<BTreeMap<String, (Value, Vec<Value>)>>>,
    }
    impl FakeThreads {
        fn new(name: &str) -> Self {
            use std::io::{BufRead, BufReader, Read, Write};
            let db = store::open(":memory:").unwrap();
            init(&db);
            let home = std::env::temp_dir().join(format!("jc-autoclose-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&home).unwrap();
            // an empty job list: without the file the round refuses to run
            std::fs::write(home.join("jobs.json"), "[]").unwrap();
            let threads: std::sync::Arc<std::sync::Mutex<BTreeMap<String, (Value, Vec<Value>)>>> = Default::default();
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            TEST_API.with(|b| *b.borrow_mut() = format!("http://{}", listener.local_addr().unwrap()));
            let served = threads.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let mut reader = BufReader::new(stream.unwrap());
                    let (mut request, mut line, mut length) = (String::new(), String::new(), 0);
                    reader.read_line(&mut request).unwrap();
                    while reader.read_line(&mut line).unwrap() > 2 {
                        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                            length = v.trim().parse().unwrap();
                        }
                        line.clear();
                    }
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    let path = request.split(' ').nth(1).unwrap_or("").split('?').next().unwrap().to_owned();
                    let mut parts = path.trim_start_matches('/').split('/').skip(1);
                    let id = parts.next().unwrap_or("").to_owned();
                    if request.starts_with("PATCH") {
                        let change: Value = serde_json::from_slice(&body).unwrap();
                        let mut all = served.lock().unwrap();
                        let meta = &mut all.get_mut(&id).unwrap().0;
                        if change["name"].is_string() {
                            meta["name"] = change["name"].clone();
                        }
                        if change["archived"].is_boolean() {
                            meta["thread_metadata"]["archived"] = change["archived"].clone();
                        }
                    }
                    let answer = match (served.lock().unwrap().get(&id), parts.next()) {
                        (Some((_, messages)), Some("messages")) => Value::from(messages.clone()),
                        (Some((meta, _)), None) => meta.clone(),
                        _ => json!({}),
                    }
                    .to_string();
                    let _ = write!(reader.into_inner(), "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len());
                }
            });
            Self { db, home, threads }
        }
        /// A thread of ours whose last message, from the bot, is `hours` old. Returns its id.
        fn thread(&self, hours: i64, text: &str) -> String {
            let at = store::now_ms() - hours * HOUR;
            let n = self.threads.lock().unwrap().len() as i64;
            // whole seconds apart, so two threads made in the same instant never share an id
            let (id, message) = (snowflake(at - 60_000 - n * 1_000), snowflake(at));
            let meta = json!({"id": id, "guild_id": guild(), "type": 11, "name": "lavoro", "parent_id": "9", "owner_id": JARVIS,
                "last_message_id": message, "thread_metadata": {"archived": false, "archive_timestamp": "2020-01-01T00:00:00+00:00"}});
            let messages = vec![json!({"id": message, "type": 0, "author": {"id": JARVIS, "bot": true}, "content": text})];
            self.threads.lock().unwrap().insert(id.clone(), (meta, messages));
            self.db.lock().unwrap().execute("INSERT INTO turns(key,channel,chat,thread,chat_type,text,status,created) VALUES(?1,'discord','9',?1,'group','x','done',0)", [&id]).unwrap();
            id
        }
        fn edit(&self, id: &str, change: impl FnOnce(&mut Value)) {
            change(&mut self.threads.lock().unwrap().get_mut(id).unwrap().0);
        }
        /// One round of the dots; returns the threads queued for closing.
        fn round(&self, config: &Config) -> Vec<String> {
            cycle(&self.db, config, "t", "default", &self.home).unwrap();
            let c = self.db.lock().unwrap();
            let mut q = c.prepare("SELECT id FROM discord_dot_closing ORDER BY id").unwrap();
            q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        }
    }
    impl Drop for FakeThreads {
        fn drop(&mut self) {
            TEST_API.with(|b| b.borrow_mut().clear());
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }
    const DONE: &str = "Fatto: è online.";
    const ASKS: &str = "Confermi che lo pubblico?";

    // @covers CHTHREAD-07
    #[test]
    fn a_finished_thread_of_ours_is_closed_after_a_day_of_silence() {
        let fake = FakeThreads::new("day");
        let (old, young) = (fake.thread(25, DONE), fake.thread(23, DONE));
        assert_eq!(fake.round(&Config::default()), [old.clone()]);
        assert!(!fake.round(&Config::default()).contains(&young));
        let note: String = fake.db.lock().unwrap().query_row("SELECT detail FROM log WHERE detail LIKE '%chiusura automatica%'", [], |r| r.get(0)).unwrap();
        assert_eq!(note, format!("{old}: chiusura automatica dopo 25 ore di silenzio"));
    }

    // @covers CHTHREAD-07
    #[test]
    fn an_open_question_or_promise_holds_the_thread_for_a_week() {
        let fake = FakeThreads::new("week");
        let (asked, asked_long_ago) = (fake.thread(25, ASKS), fake.thread(169, ASKS));
        let promised = fake.thread(25, DONE);
        let spoken_to = fake.thread(25, DONE);
        let at = store::now_ms() - 25 * HOUR + 1;
        fake.threads.lock().unwrap().get_mut(&spoken_to).unwrap().1.insert(0, json!({"id": snowflake(at), "type": 0, "author": {"id": "42"}, "content": "e il resto?"}));
        fake.db.lock().unwrap().execute("INSERT INTO promises(channel,chat,thread,text,created) VALUES('discord','9',?1,'ti scrivo domani',0)", [&promised]).unwrap();
        assert_eq!(fake.round(&Config::default()), [asked_long_ago.clone()]);
        let _ = (asked, spoken_to);
    }

    // @covers CHTHREAD-07
    #[test]
    fn a_thread_of_a_person_or_still_in_use_is_never_closed() {
        let fake = FakeThreads::new("held");
        let theirs = fake.thread(500, DONE);
        fake.edit(&theirs, |m| m["owner_id"] = json!("42"));
        let paused = fake.thread(500, DONE);
        set_paused(&fake.db, &paused, true, "");
        let scheduled = fake.thread(500, DONE);
        let jobs = json!([{"id":"j","name":"j","paused":false,"schedule":{"kind":"every","minutes":60},"run":{"kind":"agent","prompt":"p"},"deliver":{"channel":"discord","chat":"9","thread":scheduled}}]);
        std::fs::write(fake.home.join("jobs.json"), jobs.to_string()).unwrap();
        let working = fake.thread(500, DONE);
        fake.db.lock().unwrap().execute("INSERT INTO bg_jobs(turn_id,key,channel,chat,thread,chat_type,kind,ref,label,meta,started) VALUES(1,'k','discord','9',?1,'group','command','proc','test','{}',0)", [&working]).unwrap();
        let answering = fake.thread(500, DONE);
        fake.db.lock().unwrap().execute("INSERT INTO outbox(channel,chat,thread,text,origin,status,created,next_at) VALUES('discord','9',?1,'x','turno:1','pending',0,0)", [&answering]).unwrap();
        assert_eq!(fake.round(&Config::default()), Vec::<String>::new());
    }

    // @covers CHTHREAD-07
    #[test]
    fn a_message_joined_to_another_turn_holds_the_thread_only_until_it_is_taken() {
        let fake = FakeThreads::new("joined");
        let [queued, taken, on_its_way] = ["turno:1", "steer:7:preso", "steer:7"].map(|joined| {
            let id = fake.thread(500, DONE);
            fake.db.lock().unwrap().execute("INSERT INTO turns(key,channel,chat,thread,chat_type,text,status,error,created) VALUES(?1,'discord','9',?1,'group','x','unito',?2,0)", (&id, joined)).unwrap();
            id
        });
        assert_eq!(fake.round(&Config::default()), [taken.clone(), queued]);
        assert!(!defer_close(&fake.db, &taken));
        assert!(defer_close(&fake.db, &on_its_way));
    }

    // @covers CHTHREAD-07
    #[test]
    fn a_thread_reopened_by_hand_is_not_closed_at_once() {
        let fake = FakeThreads::new("reopened");
        let id = fake.thread(500, DONE);
        let an_hour_ago = chrono::DateTime::from_timestamp_millis(store::now_ms() - HOUR).unwrap().to_rfc3339();
        fake.edit(&id, |m| m["thread_metadata"]["archive_timestamp"] = json!(an_hour_ago));
        assert_eq!(fake.round(&Config::default()), Vec::<String>::new());
    }

    // @covers CHTHREAD-07
    #[test]
    fn a_message_newer_than_the_cached_copy_keeps_the_thread_open() {
        let fake = FakeThreads::new("stale");
        let id = fake.thread(500, DONE);
        cache_metadata(&fake.db, &id, &fake.threads.lock().unwrap()[&id].0);
        // cached five minutes ago, inside the half hour an old thread is trusted for
        fake.db.lock().unwrap().execute("UPDATE discord_dots SET fetched=?1", [store::now_ms() - 300_000]).unwrap();
        fake.edit(&id, |m| m["last_message_id"] = json!(snowflake(store::now_ms())));
        assert_eq!(fake.round(&Config::default()), Vec::<String>::new());
    }

    // @covers CHTHREAD-07
    #[test]
    fn each_threshold_is_switched_off_by_zero_on_its_own() {
        let fake = FakeThreads::new("off");
        let (done, asked) = (fake.thread(500, DONE), fake.thread(500, ASKS));
        let off = |idle, waiting| Config { close_idle_hours: idle, close_waiting_hours: waiting, ..Config::default() };
        assert_eq!(fake.round(&off(0, 0)), Vec::<String>::new());
        assert_eq!(fake.round(&off(0, 168)), [asked]);
        fake.db.lock().unwrap().execute("DELETE FROM discord_dot_closing", []).unwrap();
        assert_eq!(fake.round(&off(24, 0)), [done]);
        let named: Config = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert_eq!((named.close_idle_hours, named.close_waiting_hours), (24, 168));
    }

    // @covers CHTHREAD-07
    #[test]
    fn no_more_than_three_threads_wait_to_be_closed() {
        let fake = FakeThreads::new("cap");
        for _ in 0..5 {
            fake.thread(500, DONE);
        }
        assert_eq!(fake.round(&Config::default()).len(), 3);
        assert_eq!(fake.round(&Config::default()).len(), 3);
    }

    /// More accounts than are connected: the closes run alone, without the dots round after them.
    fn serve_closes(fake: &FakeThreads) {
        run_pending_closes(&fake.db, &Config { accounts: usize::MAX, ..Config::default() }, "t", "default", &fake.home);
    }

    // @covers CHTHREAD-07
    #[test]
    fn a_thread_closed_for_silence_is_used_again_by_the_same_work() {
        let fake = FakeThreads::new("again");
        let (id, asked) = (fake.thread(500, DONE), fake.thread(1, DONE));
        fake.db.lock().unwrap().execute("INSERT INTO outbox(channel,chat,thread,text,origin,status,created,next_at) VALUES('discord','9',?1,'x','cron:j','sent',?2,0)", (&id, store::now_ms() - HOUR)).unwrap();
        assert_eq!(fake.round(&Config::default()), [id.clone()]);
        serve_closes(&fake);
        let meta = |id: &str| fake.threads.lock().unwrap()[id].0.clone();
        assert!(is_archived(&meta(&id)) && meta(&id)["name"].as_str().unwrap().starts_with("✅ "));
        assert!(!was_closed(&fake.db, &id));
        assert_eq!(crate::threads::of_work(&fake.db, "discord", "9", "cron:j", store::now_ms()), Some(id.clone()));

        // the next message reopens it: the ✅ goes away and the day starts again
        fake.edit(&id, |m| {
            m["thread_metadata"]["archived"] = json!(false);
            m["last_message_id"] = json!(snowflake(store::now_ms()));
        });
        fake.db.lock().unwrap().execute("UPDATE discord_dots SET fetched=0", []).unwrap();
        assert_eq!(fake.round(&Config::default()), Vec::<String>::new());
        assert!(!meta(&id)["name"].as_str().unwrap().starts_with('✅'), "{}", meta(&id)["name"]);

        // a close asked for stays final, also on a thread the silence had closed before
        // (days later in real life: the two renames per ten minutes are available again)
        fake.db.lock().unwrap().execute("UPDATE discord_dots SET history='[]'", []).unwrap();
        for id in [&id, &asked] {
            assert!(!defer_close(&fake.db, id));
            close(&fake.db, &Config { accounts: usize::MAX, ..Config::default() }, "t", "default", &fake.home, id).unwrap();
            assert!(was_closed(&fake.db, id));
        }
    }

    // @covers CHTHREAD-07
    #[test]
    fn a_message_after_the_close_was_queued_keeps_the_thread_open() {
        let fake = FakeThreads::new("late");
        let id = fake.thread(500, DONE);
        assert_eq!(fake.round(&Config::default()), [id.clone()]);
        fake.edit(&id, |m| m["last_message_id"] = json!(snowflake(store::now_ms() + 1_000)));
        serve_closes(&fake);
        assert!(!is_archived(&fake.threads.lock().unwrap()[&id].0));
        assert!(!is_closing(&fake.db, &id));
    }
}
