//! Discord threads of the channels service. A reply to a message written in the main channel stays in the channel;
//! a thread opens only for long work, a turn that started a background job (the owner, 22/12). The service's own
//! initiative (sends from outside a turn, cron rounds, notices, a turn writing to another chat) still opens a thread of
//! its own (the owner, 09/11).
//!
//! Whoever opens a discourse does not know the thread yet: it writes in the `thread` field a placeholder (`marker`)
//! with the title. The queue, on the first send, opens the real thread, records it here (channel, thread, link, card,
//! topic) and puts the real id in place of the placeholder in every waiting row and in the turn: the messages after it
//! go to the same thread.
use crate::store::{Db, now_ms};

const PREFIX: &str = "nuovo:";
/// Discord accetta nomi di thread fino a 100 caratteri.
const MAX_TITLE: usize = 100;

pub fn init(c: &rusqlite::Connection) {
    let _ = c.execute_batch(
        "CREATE TABLE IF NOT EXISTS threads (
           marker TEXT PRIMARY KEY, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, title TEXT NOT NULL,
           link TEXT NOT NULL, card TEXT, topic TEXT, origin TEXT NOT NULL, created INTEGER NOT NULL, card_noted INTEGER);
         CREATE INDEX IF NOT EXISTS threads_thread ON threads(channel, thread);
         CREATE TABLE IF NOT EXISTS card_parents (card TEXT PRIMARY KEY, parent TEXT NOT NULL);",
    );
}

/// Il segnaposto di un thread da aprire: unico per discorso, col titolo dentro (e la card, se c'è).
pub fn marker(title: &str, card: Option<&str>) -> String {
    let t: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_TITLE).collect();
    let t = if t.is_empty() { "Nuovo discorso".to_string() } else { t };
    format!("{PREFIX}{}:{}|{t}", crate::compat::uuid(), card.unwrap_or(""))
}

/// The placeholder of a thread to open ON a message: the long work asked in the main channel hangs under the message
/// that asked for it. A standalone thread, reused for two hours, left nothing under the next questions: on 05/12 the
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
        // the lines of one background job (`bg:<job>:<mark>`) are one piece of work
        "bg" => rest.split(':').next().filter(|id| id.parse::<i64>().is_ok()).map(|id| format!("bg:{id}")),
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

/// The background work a turn started in a chat: `None` when it started none, else the thread that work already has
/// (the progress lines of a job open it), if any. One turn, one thread, however many jobs it launched.
pub fn of_turn(db: &Db, turn: i64, chat: &str) -> Option<Option<String>> {
    if turn <= 0 {
        return None;
    }
    let threads: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT coalesce(thread, '') FROM bg_jobs WHERE turn_id = ?1 AND chat = ?2 ORDER BY id").ok()?;
        q.query_map((turn, chat), |r| r.get(0)).ok()?.filter_map(Result::ok).collect()
    };
    if threads.is_empty() {
        return None;
    }
    Some(threads.into_iter().find(|t| !t.is_empty() && !closed(db, t)))
}

/// Closing a thread as a duplicate of another (`jc thread chiudi <id> --doppione-di <kept>`): the jobs still bound to the
/// closed thread move to the kept one, so their notices come out there (09/12: a job launched from a duplicate kept
/// writing into it and reopened it). A moved job doing the same thing (same label) as another job of the kept thread is
/// stopped, never run twice. Returns (moved, stopped).
pub fn merge_duplicate(db: &Db, from: &str, kept: &str) -> (usize, usize) {
    if from == kept {
        return (0, 0);
    }
    let c = db.lock().unwrap();
    let running: Vec<(i64, String, Option<i64>)> = {
        let Ok(mut q) = c.prepare("SELECT id, label, pid FROM bg_jobs WHERE thread = ?1 AND state = 'running'") else { return (0, 0) };
        q.query_map([from], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map(|rows| rows.flatten().collect()).unwrap_or_default()
    };
    let (mut moved, mut stopped) = (0, 0);
    for (id, label, pid) in running {
        let twin: bool = c
            .query_row("SELECT EXISTS (SELECT 1 FROM bg_jobs WHERE thread = ?1 AND label = ?2 AND id <> ?3 AND state IN ('running', 'done'))", (kept, &label, id), |r| r.get(0))
            .unwrap_or(false);
        if twin {
            let _ = c.execute("UPDATE bg_jobs SET state = 'cancelled', ended = ?2, notified = 1, thread = ?3 WHERE id = ?1", (id, now_ms(), kept));
            if let Some(pid) = pid.filter(|p| *p > 1) {
                let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
            }
            stopped += 1;
        } else {
            let _ = c.execute("UPDATE bg_jobs SET thread = ?2 WHERE id = ?1", (id, kept));
            moved += 1;
        }
    }
    // notices still waiting in the queue follow too
    let _ = c.execute("UPDATE outbox SET thread = ?2 WHERE thread = ?1 AND status = 'pending'", (from, kept));
    (moved, stopped)
}

/// A follow-up written in the main channel within this time of the last answer to the same person, and short, goes on in
/// that answer's thread (09/12: five short messages on one topic opened four threads).
pub const FOLLOW_UP_MS: i64 = 30 * 60_000;
/// Longest message (in words) still read as a follow-up without a shared topic word.
const FOLLOW_UP_WORDS: usize = 8;

pub(crate) fn title_of(db: &Db, thread: &str) -> String {
    if let Some((t, _)) = parse(thread) {
        return t;
    }
    db.lock().unwrap().query_row("SELECT title FROM threads WHERE thread = ?1 LIMIT 1", [thread], |r| r.get(0)).unwrap_or_default()
}

/// The link of an already opened thread, for the one-line pointer left in the main channel.
pub fn link_of(db: &Db, thread: &str) -> Option<String> {
    db.lock().unwrap().query_row("SELECT link FROM threads WHERE thread = ?1 LIMIT 1", [thread], |r| r.get(0)).ok()
}

/// Italian function words long enough to pass the length filter: they say nothing about a topic.
const FILLER: &[&str] = &["della", "delle", "dello", "degli", "nella", "nelle", "nello", "negli", "sulla", "sulle", "sullo", "sugli", "dalla", "dalle", "dallo", "dagli", "alla", "alle"];

fn words(s: &str) -> std::collections::HashSet<String> {
    s.split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() >= 5).map(str::to_lowercase).filter(|w| !FILLER.contains(&w.as_str())).collect()
}

/// The open thread a message written in the main channel continues, with its title. A thread is taken only when the
/// message belongs to it: it shares a topic word with the title, or it is short (a status question has no topic of its
/// own) and written within `FOLLOW_UP_MS` of the last answer there. The thread of a job still running for the same
/// person stays a candidate however old the last answer: a short message continues it, and so does any message while
/// that person carries the conversation from the main channel (the last answer, in that thread within `FOLLOW_UP_MS`,
/// was to a message they wrote in the channel: 09/12). A running job alone is no topic: on 15/12 a guest who had been
/// talking inside the thread of an eleven-hour job asked something new in the channel, and the answer went into that
/// thread. Once the newest answer to the person is in the main channel the discourse has moved there (22/12: a plain
/// answer stays in the channel): neither a short message nor an earlier exchange pulls into a thread any more, only a
/// topic word of its title does. None: nothing to continue.
pub fn continuing(db: &Db, channel: &str, chat: &str, sender: &str, said: &str, now: i64) -> Option<(String, String)> {
    if sender.is_empty() {
        return None;
    }
    let running: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c
            .prepare("SELECT thread FROM bg_jobs WHERE channel = ?1 AND chat = ?2 AND state = 'running' AND thread IS NOT NULL AND thread <> '' AND json_extract(meta, '$.sender_id') = ?3 ORDER BY id DESC")
            .ok()?;
        q.query_map((channel, chat, sender), |r| r.get(0)).ok()?.filter_map(Result::ok).collect()
    };
    // the answers given to this person in this chat; the pointer lines of a thread are not answers
    let answers = format!(
        "FROM outbox o JOIN turns t ON t.id = CAST(substr(o.origin, instr(o.origin, ':') + 1) AS INTEGER)
         WHERE o.channel = ?1 AND o.chat = ?2 AND json_extract(t.meta, '$.sender_id') = ?3 AND o.status NOT IN {DEAD}
         AND (o.origin LIKE 'turno:%' OR o.origin LIKE 'invio:%' OR o.origin LIKE 'manda:%')"
    );
    // the last one in a thread, with the key of the turn it answered: the key ends with the thread their message was
    // written in, empty for the main channel
    let last: Option<(String, i64, String)> = db
        .lock()
        .unwrap()
        .query_row(
            &format!("SELECT o.thread, o.created, t.key {answers} AND o.thread IS NOT NULL AND o.thread <> '' AND o.created >= ?4 ORDER BY o.id DESC LIMIT 1"),
            (channel, chat, sender, now - SENDER_WINDOW_MS),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok();
    let moved_to_channel: bool = db
        .lock()
        .unwrap()
        .query_row(&format!("SELECT coalesce(o.thread, '') = '' {answers} ORDER BY o.id DESC LIMIT 1"), (channel, chat, sender), |r| r.get(0))
        .unwrap_or(false);
    let short = !moved_to_channel && !said.trim().is_empty() && said.split_whitespace().count() <= FOLLOW_UP_WORDS;
    let on_topic = |title: &str| !words(said).is_disjoint(&words(title));
    let carried = |thread: &str| !moved_to_channel && last.as_ref().is_some_and(|(t, at, key)| t == thread && now - at <= FOLLOW_UP_MS && key.ends_with(':'));
    let jobs: Vec<(String, String)> = running
        .into_iter()
        .filter(|t| !closed(db, t))
        .map(|t| {
            let title = title_of(db, &t);
            (t, title)
        })
        .collect();
    if let Some(hit) = jobs.iter().find(|(t, title)| on_topic(title) || carried(t)) {
        return Some(hit.clone());
    }
    if let Some(newest) = jobs.into_iter().next().filter(|_| short) {
        return Some(newest);
    }
    let (thread, at, _) = last?;
    if closed(db, &thread) {
        return None;
    }
    let title = title_of(db, &thread);
    (on_topic(&title) || (short && now - at <= FOLLOW_UP_MS)).then_some((thread, title))
}

/// How far back a thread of a chat still counts as a work a recap can speak of: one night of work and the morning after.
pub const RECAP_WINDOW_MS: i64 = 24 * 3_600_000;

/// The opened threads of this chat, active within `RECAP_WINDOW_MS` and not closed, whose title shares a topic word with
/// the text, with their titles. Two or more: the text sums up several works that each already have their thread.
pub fn spanned(db: &Db, channel: &str, chat: &str, text: &str, now: i64) -> Vec<(String, String)> {
    let mut rows: Vec<(String, String)> = {
        let c = db.lock().unwrap();
        let Ok(mut q) = c.prepare(&format!(
            "SELECT t.thread, t.title FROM threads t WHERE t.channel = ?1 AND t.chat = ?2 AND EXISTS (SELECT 1 FROM outbox o WHERE o.channel = t.channel AND o.chat = t.chat AND o.thread = t.thread AND o.created >= ?3 AND o.status NOT IN {DEAD}) ORDER BY t.created"
        )) else {
            return vec![];
        };
        q.query_map((channel, chat, now - RECAP_WINDOW_MS), |r| Ok((r.get(0)?, r.get(1)?))).map(|rows| rows.flatten().collect()).unwrap_or_default()
    };
    // threads that were written to in the window but have no row of their own (opened by a person, or by an older
    // version): their title is the first line of the first message sent there. The outbox empties the text once a line
    // is sent, so the line comes from `chat_log` (same chat and thread, twin channels included) when the row has none
    // (18/12: the live thread had no row and a blank outbox text)
    let orphans: Vec<(String, String)> = {
        let c = db.lock().unwrap();
        let Ok(mut q) = c.prepare(&format!(
            "SELECT o.thread, COALESCE(NULLIF(o.text, ''), (SELECT l.text FROM chat_log l WHERE (l.channel = o.channel OR l.channel LIKE o.channel || ':%') AND l.chat = o.chat AND l.thread = o.thread ORDER BY l.t LIMIT 1), '') FROM outbox o WHERE o.channel = ?1 AND o.chat = ?2 AND o.thread IS NOT NULL AND o.thread <> '' AND o.thread NOT LIKE '{PREFIX}%' AND o.created >= ?3 AND o.status NOT IN {DEAD}
             AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.channel = o.channel AND t.thread = o.thread) ORDER BY o.id"
        )) else {
            return vec![];
        };
        q.query_map((channel, chat, now - RECAP_WINDOW_MS), |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map(|rows| rows.flatten().collect()).unwrap_or_default()
    };
    let known: std::collections::HashSet<String> = rows.iter().map(|(t, _)| t.clone()).collect();
    let mut first_of: std::collections::HashSet<String> = Default::default();
    for (t, body) in orphans {
        let title = crate::outbox::headline(&body);
        if !known.contains(&t) && !title.is_empty() && first_of.insert(t.clone()) {
            rows.push((t, title));
        }
    }
    let said = words(text);
    let mut seen = std::collections::HashSet::new();
    rows.into_iter().filter(|(t, title)| seen.insert(t.clone()) && !said.is_disjoint(&words(title)) && !closed(db, t)).collect()
}

/// Lines of a text that open a list item (`-`, `*`, a bullet, `1.` or `1)`): a recap of several works is written as a list.
pub fn list_items(text: &str) -> usize {
    text.lines()
        .map(str::trim_start)
        .filter(|l| {
            let rest = l.trim_start_matches(|c: char| c.is_ascii_digit());
            l.starts_with(['-', '*', '•', '–']) || (rest.len() < l.len() && rest.starts_with(['.', ')']))
        })
        .count()
}

/// True when a thread of this chat (a real one, not a placeholder) was written to within `RECAP_WINDOW_MS`: other works
/// are live there, so a list-shaped recap is probably about them even when no title word matches.
pub fn has_live_thread(db: &Db, channel: &str, chat: &str, now: i64) -> bool {
    let c = db.lock().unwrap();
    c.query_row(
        &format!("SELECT EXISTS (SELECT 1 FROM outbox WHERE channel = ?1 AND chat = ?2 AND thread IS NOT NULL AND thread <> '' AND thread NOT LIKE '{PREFIX}%' AND created >= ?3 AND status NOT IN {DEAD})"),
        (channel, chat, now - RECAP_WINDOW_MS),
        |r| r.get::<_, bool>(0),
    )
    .unwrap_or(false)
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

/// The thread of a card, or else the thread of the card it was born from (09/12: a card created from the chat of another
/// card wrote in a thread of its own, merged by hand afterwards). Walks up the chain of mothers, a few steps at most.
pub fn of_card_or_mother(db: &Db, channel: &str, chat: &str, card: &str) -> Option<String> {
    let mut current = card.to_string();
    for _ in 0..4 {
        if let Some(t) = of_card(db, channel, chat, &current) {
            return Some(t);
        }
        let mother: String = db.lock().unwrap().query_row("SELECT parent FROM card_parents WHERE card = ?1 OR card LIKE ?1 || '%' OR ?1 LIKE card || '%'", [&current], |r| r.get(0)).ok()?;
        current = mother;
    }
    None
}

/// The mother of a card: the card owned by the chat that opened it (`openerTopicId`, the field the board API exposes).
pub fn mother_of(tasks: &[serde_json::Value], card: &str) -> Option<(String, String)> {
    let me = tasks.iter().find(|t| t["id"].as_str().is_some_and(|id| id == card || id.starts_with(card)))?;
    let opener = me["openerTopicId"].as_str().filter(|c| !c.is_empty())?;
    let mother = tasks.iter().find(|t| t["assignedTopicId"].as_str() == Some(opener) && t["id"] != me["id"])?;
    Some((me["id"].as_str()?.to_string(), mother["id"].as_str()?.to_string()))
}

/// Records the mother of a card. Best effort, one read of the board.
pub fn note_mother(db: &Db, base: &str, token: &str, card: &str) -> Result<(), String> {
    let agent = crate::engine::http(10);
    let bearer = format!("Bearer {token}");
    let mut r = agent.get(&format!("{base}/api/all-boards/tasks")).header("x-agent-token", token).header("authorization", &bearer).call().map_err(|e| format!("Topics non risponde: {e}"))?;
    let v: serde_json::Value = r.body_mut().read_json().map_err(|e| e.to_string())?;
    let tasks = v["tasks"].as_array().ok_or("elenco card illeggibile")?;
    if tasks.iter().all(|t| t["id"].as_str().is_none_or(|id| id != card && !id.starts_with(card))) {
        return Err(format!("card {card} non trovata"));
    }
    if let Some((id, mother)) = mother_of(tasks, card) {
        let _ = db.lock().unwrap().execute("INSERT OR REPLACE INTO card_parents (card, parent) VALUES (?1, ?2)", (id, mother));
    }
    Ok(())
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
