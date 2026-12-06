//! Un discorso nuovo su Discord apre un thread suo (il proprietario, 09/11: «gestiamo ogni cosa in un thread»). Nei 7 giorni
//! prima, 61 messaggi d'iniziativa (invii da fuori del turno, giri dei cron, avvisi) sono partiti nel canale principale.
//!
//! Chi apre un discorso non conosce ancora il thread: scrive nel campo `thread` un segnaposto (`marker`) col titolo.
//! La coda, al primo invio, apre il thread vero, lo registra qui (canale, thread, link, card, topic) e mette l'id vero
//! al posto del segnaposto in tutte le righe in attesa e nel turno: i messaggi dopo vanno nello stesso thread.
use crate::store::{Db, now_ms};

const PREFIX: &str = "nuovo:";
/// Discord accetta nomi di thread fino a 100 caratteri.
const MAX_TITLE: usize = 100;

pub fn init(c: &rusqlite::Connection) {
    let _ = c.execute_batch(
        "CREATE TABLE IF NOT EXISTS threads (
           marker TEXT PRIMARY KEY, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, title TEXT NOT NULL,
           link TEXT NOT NULL, card TEXT, topic TEXT, origin TEXT NOT NULL, created INTEGER NOT NULL, card_noted INTEGER);
         CREATE INDEX IF NOT EXISTS threads_thread ON threads(channel, thread);",
    );
}

/// Il segnaposto di un thread da aprire: unico per discorso, col titolo dentro (e la card, se c'è).
pub fn marker(title: &str, card: Option<&str>) -> String {
    let t: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_TITLE).collect();
    let t = if t.is_empty() { "Nuovo discorso".to_string() } else { t };
    format!("{PREFIX}{}:{}|{t}", crate::compat::uuid(), card.unwrap_or(""))
}

/// The placeholder of a thread to open ON a message: the reply to someone who wrote in the main channel hangs under
/// their own message. A standalone thread, reused for two hours, left nothing under the next questions: on 05/12 the
/// owner asked the same thing three times in #danceroom-development (card 5e7af567) while all three answers sat in the
/// thread opened for the first one.
pub fn marker_on(title: &str, message: &str) -> String {
    let m = marker(title, None);
    let rest = &m[PREFIX.len()..];
    let (uuid, tail) = rest.split_once(':').unwrap_or((rest, ""));
    format!("{PREFIX}{uuid}@{message}:{tail}")
}

/// The message a placeholder opens its thread on, if any.
pub fn anchor(marker: &str) -> Option<String> {
    let head = marker.strip_prefix(PREFIX)?.split_once('|')?.0;
    let id = head.split_once(':').map_or(head, |(h, _)| h).split_once('@')?.1;
    (!id.is_empty()).then(|| id.to_string())
}

/// (titolo, card) di un segnaposto; None per un thread vero.
pub fn parse(thread: &str) -> Option<(String, Option<String>)> {
    let rest = thread.strip_prefix(PREFIX)?;
    let (head, title) = rest.split_once('|')?;
    let card = head.split_once(':').map(|(_, c)| c).filter(|c| !c.is_empty()).map(str::to_string);
    Some((title.to_string(), card))
}

pub fn is_marker(thread: Option<&str>) -> bool {
    thread.is_some_and(|t| t.starts_with(PREFIX))
}

/// Solo Discord ha i thread; un privato («user:…» o una chat che i turni conoscono come dm) resta senza.
pub fn opens_thread(db: &Db, channel: &str, chat: &str, thread: Option<&str>) -> bool {
    if !channel.starts_with("discord") || thread.is_some() || chat.starts_with("user:") || chat.is_empty() {
        return false;
    }
    let dm: bool = db.lock().unwrap().query_row("SELECT EXISTS (SELECT 1 FROM turns WHERE chat = ?1 AND chat_type = 'dm')", [chat], |r| r.get(0)).unwrap_or(false);
    !dm
}

/// Chi scrive senza un lavoro che duri (un `send-to` da una sessione, il turno di un'altra chat) resta nel suo thread fino
/// a due ore dopo il suo ultimo messaggio lì: poi il messaggio dopo apre un discorso nuovo. Il 03/12 un esito («Fatto:
/// l'iPhone aziendale…») aveva aperto un thread suo 11 minuti dopo il messaggio sullo stesso lavoro.
pub const SENDER_WINDOW_MS: i64 = 2 * 3_600_000;
/// Un job ricorrente o una card tengono il loro thread finché nessuno lo chiude: il limite serve solo a non rileggere
/// tutta la coda (45 giorni coprono anche un giro mensile).
pub const WORK_WINDOW_MS: i64 = 45 * 86_400_000;
/// Un file o un messaggio senza parole segue il messaggio partito in quella chat negli ultimi minuti (01/12: quattro
/// allegati dopo la demo di ORL avevano aperto quattro thread «Nuovo discorso»).
pub const FOLLOW_MS: i64 = 10 * 60_000;

/// Le righe che non sono mai arrivate nella chat non legano un thread a un lavoro.
const DEAD: &str = "('revocato', 'superato', 'failed', 'cancelled')";

/// Il lavoro di cui fa parte un invio, dalla sua origine: il job per un giro programmato (anche quando lo fa un turno),
/// la conversazione del turno che scrive (la sua chiave), «manda:» per chi scrive da fuori dei turni. None: un avviso
/// di un lavoro in background (segue già il suo turno) o un'origine che non è di nessuno.
pub fn work_of(db: &Db, origin: &str) -> Option<String> {
    let (kind, rest) = origin.split_once(':').unwrap_or((origin, ""));
    match kind {
        "cron" | "cron-guasto" if !rest.is_empty() => Some(format!("cron:{rest}")),
        "manda" if rest.is_empty() => Some("manda:".into()),
        "turno" | "invio" | "manda" | "ripresa" => {
            let id: i64 = rest.parse().ok()?;
            let key: Option<String> = db.lock().unwrap().query_row("SELECT key FROM turns WHERE id = ?1", [id], |r| r.get(0)).ok();
            Some(key.unwrap_or_else(|| origin.to_string()))
        }
        _ => None,
    }
}

/// Un thread chiuso apposta (`jc thread chiudi`, o rinominato ✅ e archiviato) non si riprende: il lavoro ne apre uno
/// nuovo. Uno che Discord ha solo archiviato per inattività si riusa: l'invio lo riapre (discord.rs, `ARCHIVED`).
fn closed(db: &Db, thread: &str) -> bool {
    db.lock().unwrap().query_row("SELECT EXISTS (SELECT 1 FROM discord_dot_closed WHERE id = ?1)", [thread], |r| r.get(0)).unwrap_or(false)
}

/// Il thread (vero o ancora segnaposto) in cui lo stesso lavoro ha scritto per ultimo in questa chat. Prima di aprire
/// un discorso si guarda qui (il proprietario, 04/12: «ogni attività nel suo thread», prima di aprirne uno si cerca quello che
/// c'è). Conta solo il più recente: se è stato chiuso, il lavoro ne apre uno nuovo invece di tornare a uno più vecchio.
pub fn of_work(db: &Db, channel: &str, chat: &str, work: &str, now: i64) -> Option<String> {
    let since = now - if work.starts_with("cron:") { WORK_WINDOW_MS } else { SENDER_WINDOW_MS };
    let rows: Vec<(String, String)> = {
        let c = db.lock().unwrap();
        let mut q = c
            .prepare(&format!(
                "SELECT thread, origin FROM outbox WHERE channel = ?1 AND chat = ?2 AND thread IS NOT NULL AND thread <> '' AND created >= ?3 AND status NOT IN {DEAD} ORDER BY id DESC LIMIT 500"
            ))
            .ok()?;
        q.query_map((channel, chat, since), |r| Ok((r.get(0)?, r.get(1)?))).ok()?.filter_map(Result::ok).collect()
    };
    let mut seen: std::collections::HashMap<String, Option<String>> = Default::default();
    let (thread, _) = rows.into_iter().find(|(_, origin)| seen.entry(origin.clone()).or_insert_with(|| work_of(db, origin)).as_deref() == Some(work))?;
    (!closed(db, &thread)).then_some(thread)
}

/// Il thread già aperto (o in coda per aprirsi) per la stessa card in questa chat: due `send-to --card` sulla stessa
/// card sono un discorso solo. L'id della card può arrivare intero o abbreviato.
pub fn of_card(db: &Db, channel: &str, chat: &str, card: &str) -> Option<String> {
    let same = |c: &str| !c.is_empty() && (c.starts_with(card) || card.starts_with(c));
    let pending: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT DISTINCT thread FROM outbox WHERE channel = ?1 AND chat = ?2 AND status = 'pending' AND thread LIKE 'nuovo:%' ORDER BY id DESC").ok()?;
        q.query_map((channel, chat), |r| r.get(0)).ok()?.filter_map(Result::ok).collect()
    };
    if let Some(m) = pending.into_iter().find(|m| parse(m).and_then(|p| p.1).is_some_and(|c| same(&c))) {
        return Some(m);
    }
    let recorded: Vec<(String, String)> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT thread, card FROM threads WHERE channel = ?1 AND chat = ?2 AND card IS NOT NULL ORDER BY created DESC").ok()?;
        q.query_map((channel, chat), |r| Ok((r.get(0)?, r.get(1)?))).ok()?.filter_map(Result::ok).collect()
    };
    let (thread, _) = recorded.into_iter().find(|(_, c)| same(c))?;
    (!closed(db, &thread)).then_some(thread)
}

/// Dove va un file o un messaggio senza parole proprie: nel thread dell'ultimo messaggio partito in questa chat negli
/// ultimi minuti (prima quello dello stesso mittente), o nella chat. Non apre mai un discorso: non ha un titolo.
pub fn follow_last(db: &Db, channel: &str, chat: &str, origin: &str, now: i64) -> Option<String> {
    db.lock()
        .unwrap()
        .query_row(
            &format!("SELECT thread FROM outbox WHERE channel = ?1 AND chat = ?2 AND created >= ?3 AND status NOT IN {DEAD} ORDER BY (origin = ?4) DESC, id DESC LIMIT 1"),
            (channel, chat, now - FOLLOW_MS, origin),
            |r| r.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
        .filter(|t| !t.is_empty())
}

/// Il thread vero di un segnaposto già aperto.
pub fn resolved(db: &Db, marker: &str) -> Option<String> {
    db.lock().unwrap().query_row("SELECT thread FROM threads WHERE marker = ?1", [marker], |r| r.get(0)).ok()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Opened {
    pub thread: String,
    pub link: String,
}

/// Registra il thread aperto e mette l'id vero al posto del segnaposto: righe in coda e turni (le risposte del turno,
/// i suoi `send-to` e i lavori che lancia ripartono da lì).
pub fn record(db: &Db, channel: &str, chat: &str, marker: &str, origin: &str, o: &Opened) {
    let (title, card) = parse(marker).unwrap_or_default();
    let c = db.lock().unwrap();
    // il topic di Topics è quello del turno che risponderà nel thread: la chiave «canale:<chat>:<thread>» lo dice già,
    // e Topics lo ritrova da lì (agent-channels); qui resta vuoto finché non c'è un turno
    let _ = c.execute(
        "INSERT OR IGNORE INTO threads (marker, channel, chat, thread, title, link, card, origin, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        (marker, channel, chat, &o.thread, &title, &o.link, &card, origin, now_ms()),
    );
    let _ = c.execute("UPDATE outbox SET thread = ?2 WHERE thread = ?1", (marker, &o.thread));
    let _ = c.execute("UPDATE turns SET thread = ?2 WHERE thread = ?1", (marker, &o.thread));
    let _ = c.execute("UPDATE bg_jobs SET thread = ?2 WHERE thread = ?1", (marker, &o.thread));
}

/// Il link del thread va sulla card collegata, come commento quieto (non sveglia l'agente). Una volta sola.
pub fn note_on_card(db: &Db, base: &str, token: &str, marker: &str) -> Result<(), String> {
    let row: Option<(String, String, String)> = db
        .lock()
        .unwrap()
        .query_row("SELECT card, title, link FROM threads WHERE marker = ?1 AND card IS NOT NULL AND card_noted IS NULL", [marker], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .ok();
    let Some((card, title, link)) = row else { return Ok(()) };
    let agent = crate::engine::http(20);
    let bearer = format!("Bearer {token}");
    let mut r = agent.get(&format!("{base}/api/all-boards/tasks")).header("x-agent-token", token).header("authorization", &bearer).call().map_err(|e| format!("Topics non risponde: {e}"))?;
    let v: serde_json::Value = r.body_mut().read_json().map_err(|e| e.to_string())?;
    let task = v["tasks"].as_array().into_iter().flatten().find(|t| t["id"].as_str().is_some_and(|id| id == card || id.starts_with(&card))).ok_or(format!("card {card} non trovata"))?;
    let (pid, tid) = (task["projectId"].as_str().unwrap_or_default(), task["id"].as_str().unwrap_or_default());
    let body = serde_json::json!({ "content": format!("Thread Discord «{title}»: {link}"), "quiet": true });
    let code = agent
        .post(&format!("{base}/api/boards/{pid}/tasks/{tid}/comments"))
        .header("x-agent-token", token)
        .header("authorization", &bearer)
        .send_json(&body)
        .map_err(|e| format!("Topics non risponde: {e}"))?
        .status()
        .as_u16();
    if !(200..300).contains(&code) {
        return Err(format!("Topics: HTTP {code} sul commento"));
    }
    let _ = db.lock().unwrap().execute("UPDATE threads SET card = ?2, card_noted = ?3 WHERE marker = ?1", (marker, tid, now_ms()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_marker_carries_title_and_card() {
        let m = marker("  Migrazione   siti di Giuseppe ", Some("97e3951f"));
        assert!(is_marker(Some(&m)));
        assert_eq!(parse(&m), Some(("Migrazione siti di Giuseppe".into(), Some("97e3951f".into()))));
        assert_eq!(parse(&marker("", None)), Some(("Nuovo discorso".into(), None)));
        assert!(parse("1000000000000000006").is_none());
        assert_eq!(parse(&marker(&"x".repeat(300), None)).unwrap().0.chars().count(), MAX_TITLE);
    }

    #[test]
    fn only_a_discord_server_channel_opens_a_thread() {
        let db = crate::store::open(":memory:").unwrap();
        db.lock().unwrap().execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('k', 'discord', '42', 'dm', 't', 'done', 0)", []).unwrap();
        assert!(opens_thread(&db, "discord", "1000000000000000007", None));
        assert!(opens_thread(&db, "discord:visione", "1000000000000000008", None));
        assert!(!opens_thread(&db, "discord", "1000000000000000007", Some("123")), "una risposta in un thread resta lì");
        assert!(!opens_thread(&db, "discord", "user:100000000000000005", None), "nei privati niente thread");
        assert!(!opens_thread(&db, "discord", "42", None), "una chat nota come privata");
        assert!(!opens_thread(&db, "whatsapp", "39333@s.whatsapp.net", None));
    }
}
