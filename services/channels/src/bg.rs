//! Il registro dei lavori in background lanciati da un turno (`bg_jobs`) e il comando `jc bg`.
//! Qui solo ciò che si scrive e si legge: chi li guarda nel tempo (avvisi, esito) è il tick.
use crate::store::{self, Db};
use std::path::Path;

/// Un lavoro da registrare. La destinazione e il Meta arrivano dal turno che lo lancia, copiati qui.
pub struct NewJob<'a> {
    pub turn_id: i64,
    pub key: &'a str,
    pub channel: &'a str,
    pub chat: &'a str,
    pub thread: Option<&'a str>,
    pub chat_type: &'a str,
    /// '' per ciò che Topics non conosce (pid, lavori a mano).
    pub topic_id: &'a str,
    /// «command», «agent», «pid» o «manual» (registrato a mano, lo chiude `jc bg done|fail`).
    pub kind: &'a str,
    pub reference: &'a str,
    pub label: &'a str,
    pub eta_min: Option<i64>,
    /// Il Meta del turno, JSON.
    pub meta: &'a str,
    /// Topics risveglia l'agente alla fine (false: i comandi lanciati con la notifica spenta).
    pub wakes: bool,
    pub started: i64,
}

/// Registra un lavoro. `Some(id)` se è nuovo, `None` se (topic, riferimento) c'era già: un doppio start non fa due righe.
pub fn register(db: &Db, j: &NewJob) -> Option<i64> {
    register_in_chain(db, j, None)
}

/// Come `register`; con `retry_of` (l'id di un lavoro già nel registro) il nuovo è il suo rilancio: entra nella stessa catena,
/// con la stessa radice e il tentativo dopo il suo, nello stesso istante in cui entra nel registro. Il legame lo dichiara
/// l'agente (parametro `retry_of` di `run_command`), mai l'orario: un `retry_of` che non è nel registro non lega niente.
pub fn register_in_chain(db: &Db, j: &NewJob, retry_of: Option<i64>) -> Option<i64> {
    let c = db.lock().unwrap();
    // read before the row of a finished task of the same agent is replaced below: that row is the work being continued
    let joined = work_to_join(&c, j, retry_of);
    // un pid si riusa dopo qualche giorno: la riga vecchia e chiusa dello stesso numero non deve fermare il lavoro nuovo.
    // I processId di Topics non tornano mai, lì una riga chiusa che si ripresenta è lo stesso lavoro già gestito.
    // Un agente invece torna con lo stesso id a ogni incarico in più (`send_to_agent`): l'incarico nuovo prende il posto della
    // riga di quello già chiuso (esito consegnato), se parte dopo la sua fine. Una riga ancora aperta o con l'esito da dare
    // resta, e anche lo stesso incarico registrato una seconda volta (un passo dopo il turno ripreso): partirebbe prima
    // della fine di quello chiuso, e il suo esito già consegnato ripartirebbe
    let replaced = match j.kind {
        // `?3` c'è anche qui perché i parametri sono gli stessi: uno in più della query farebbe fallire il DELETE in silenzio
        "pid" | "manual" => Some("state <> 'running' AND ?3 IS NOT NULL"),
        "agent" => Some("state = 'closed' AND ?3 > COALESCE(ended, started)"),
        _ => None,
    };
    if let Some(which) = replaced {
        // le note vanno con la riga: un lavoro rilanciato riparte da zero e non eredita gli avvisi già dati al precedente
        let _ = c.execute(
            &format!("DELETE FROM bg_notes WHERE job_id IN (SELECT id FROM bg_jobs WHERE topic_id = ?1 AND ref = ?2 AND {which})"),
            (j.topic_id, j.reference, j.started),
        );
        let _ = c.execute(&format!("DELETE FROM bg_jobs WHERE topic_id = ?1 AND ref = ?2 AND {which}"), (j.topic_id, j.reference, j.started));
    }
    let n = c
        .execute(
            "INSERT OR IGNORE INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, topic_id, kind, ref, label, eta_min, meta, wakes, started, registered)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            rusqlite::params![j.turn_id, j.key, j.channel, j.chat, j.thread, j.chat_type, j.topic_id, j.kind, j.reference, j.label, j.eta_min, j.meta, j.wakes, j.started, store::now_ms()],
        )
        .unwrap_or(0);
    if n != 1 {
        return None;
    }
    let id = c.last_insert_rowid();
    if let Some(w) = joined {
        let started = w.started.min(j.started);
        // an estimate given at launch (`jc bg start --eta`) counts from this job's start: the work's clock started earlier
        let own_eta = j.eta_min.map(|e| e + (j.started - started).max(0) / 60_000);
        let _ = c.execute(
            "UPDATE bg_jobs SET work_started = ?2, work_label = ?3, eta_min = ?4, eta_inherited = ?5, said_eta = ?6, said_left = ?7, said_at = ?8 WHERE id = ?1",
            rusqlite::params![id, started, w.label, own_eta, w.eta, w.said_eta, w.said_left, w.said_at],
        );
    }
    // ogni lavoro nasce radice della propria catena (tentativo 1); il rilancio dichiarato entra in quella di chi rilancia.
    // Il numero d'ordine è quello dopo l'ultimo della catena, non dopo quello dichiarato: l'agente ripete spesso l'unico id
    // che gli è stato dato (la radice), e il terzo tentativo diventava «il secondo» (08/11, verifica del quinto giro)
    let parent: Option<(i64, i64)> = retry_of.and_then(|r| {
        c.query_row(
            "SELECT p.root, (SELECT MAX(attempt) FROM bg_jobs WHERE COALESCE(root_job_id, id) = p.root AND id <> ?2)
             FROM (SELECT COALESCE(root_job_id, id) AS root FROM bg_jobs WHERE id = ?1) p",
            [r, id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok()
    });
    match parent {
        None => {
            let _ = c.execute("UPDATE bg_jobs SET root_job_id = id, attempt = 1 WHERE id = ?1", [id]);
        }
        Some((root, attempt)) => {
            let _ = c.execute("UPDATE bg_jobs SET root_job_id = ?2, attempt = ?3 WHERE id = ?1", [id, root, attempt + 1]);
        }
    }
    Some(id)
}

/// How close a new job must start to the end of the previous one of the same group chat to be the same work.
pub const WORK_GAP_MS: i64 = 30 * 60_000;

/// The work a new job continues, as the person sees it.
struct Joined {
    started: i64,
    label: String,
    eta: Option<i64>,
    said_eta: Option<i64>,
    said_left: Option<i64>,
    said_at: Option<i64>,
}

/// The work in progress that a new job belongs to, if any. Same work = launched by the same turn, a relaunch (`retry_of`),
/// the same agent given a new task, or, in a group chat (a project channel or thread), any job of that chat still running
/// or ended less than `WORK_GAP_MS` before. 18/12, Consorzio thread: «Revisione offerta» and «Revisore offerta» were new rows
/// each time and every ⏳ line said «15 min, stima non data» after the estimate had been given. A private chat with the
/// owner mixes unrelated requests, so there time alone does not join two jobs.
fn work_to_join(c: &rusqlite::Connection, j: &NewJob, retry_of: Option<i64>) -> Option<Joined> {
    let by_time = j.chat_type == "group";
    let row = c.query_row(
        "SELECT COALESCE(work_started, started), COALESCE(work_label, label), COALESCE(eta_min, eta_inherited), said_eta, said_left, said_at, label
         FROM bg_jobs
         WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
           AND (turn_id = ?4 OR id = ?5
                OR (((topic_id = ?6 AND ref = ?7) OR ?8) AND (state = 'running' OR COALESCE(ended, started) >= ?9 - ?10)))
         ORDER BY (turn_id = ?4 OR id = ?5) DESC, state = 'running' DESC, COALESCE(ended, started) DESC, id
         LIMIT 1",
        rusqlite::params![j.channel, j.chat, j.thread, j.turn_id, retry_of.unwrap_or(-1), j.topic_id, j.reference, by_time, j.started, WORK_GAP_MS],
        |r| {
            let label: String = r.get(1)?;
            // a work registered before its agent had a name keeps the name the agent has now
            let label = if crate::tick::is_weak_label(&label) { r.get(6)? } else { label };
            Ok(Joined { started: r.get(0)?, label, eta: r.get(2)?, said_eta: r.get(3)?, said_left: r.get(4)?, said_at: r.get(5)? })
        },
    );
    row.ok()
}

/// L'id del lavoro già registrato con questo (topic, riferimento).
pub fn find(db: &Db, topic_id: &str, reference: &str) -> Option<i64> {
    db.lock().unwrap().query_row("SELECT id FROM bg_jobs WHERE topic_id = ?1 AND ref = ?2", (topic_id, reference), |r| r.get(0)).ok()
}

/// Un lavoro già finito quando lo si registra (un comando breve, lanciato e concluso dentro il turno): lo stato vero
/// si scrive subito, così il tick non lo prende per uno ancora in corso né lo dà per perso.
pub fn settle(db: &Db, id: i64, state: &str, exit_code: Option<i64>, ended: i64) {
    let _ = db.lock().unwrap().execute(
        "UPDATE bg_jobs SET state = ?2, exit_code = ?3, ended = ?4 WHERE id = ?1 AND state = 'running'",
        rusqlite::params![id, state, exit_code, ended],
    );
}

/// Il processo c'è ancora? `kill -0` non manda nessun segnale: dice solo se il numero esiste (nessuna dipendenza nuova).
pub fn pid_alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[derive(Debug, PartialEq)]
pub enum Finish {
    Closed,
    /// Era già finito (o perso): niente da cambiare.
    Already,
    Unknown,
}

/// Chiude a mano un lavoro ancora in corso: `ok` lo dà per finito bene, altrimenti fallito. `text` è l'esito scritto dall'agente.
pub fn finish(db: &Db, id: i64, ok: bool, text: Option<&str>) -> Finish {
    let c = db.lock().unwrap();
    let state = if ok { "ended" } else { "failed" };
    let n = c
        .execute(
            "UPDATE bg_jobs SET state = ?2, exit_code = ?3, ended = ?4, result = ?5 WHERE id = ?1 AND state = 'running'",
            rusqlite::params![id, state, i64::from(!ok), store::now_ms(), text],
        )
        .unwrap_or(0);
    if n == 1 {
        Finish::Closed
    } else if c.query_row("SELECT 1 FROM bg_jobs WHERE id = ?1", [id], |_| Ok(())).is_ok() {
        Finish::Already
    } else {
        Finish::Unknown
    }
}

#[derive(Debug, PartialEq)]
pub enum StartError {
    NoTurn,
    /// Il turno c'è ma non ha una chat dove avvisare (un cron senza deliver): come per `jc s -t`.
    NoChat,
}

/// `jc bg start`: copia destinazione e Meta dal turno. Torna (id, nuovo?). Un turno che non c'è (o chiuso da oltre 24 ore) è un errore.
pub fn start_for_turn(db: &Db, turn: &str, kind: &str, reference: &str, label: &str, eta_min: Option<i64>) -> Result<(i64, bool), StartError> {
    let turn = &store::taking_turn(db, turn);
    let t = store::turn_row(db, turn, store::TURN_DEST_MAX_AGE_MS).ok_or(StartError::NoTurn)?;
    if t.dest.channel == "-" {
        return Err(StartError::NoChat);
    }
    let job = NewJob {
        turn_id: turn.parse().map_err(|_| StartError::NoTurn)?,
        key: &t.key,
        channel: &t.dest.channel,
        chat: &t.dest.chat,
        thread: t.dest.thread.as_deref(),
        chat_type: &t.chat_type,
        topic_id: "",
        kind,
        reference,
        label,
        eta_min,
        meta: t.meta.as_deref().unwrap_or("{}"),
        wakes: true,
        started: store::now_ms(),
    };
    match register(db, &job) {
        Some(id) => Ok((id, true)),
        None => Ok((find(db, "", reference).unwrap_or(0), false)),
    }
}

const USAGE: &str = "uso: jc bg start -t <turno> --label \"…\" [--eta MIN] [--pid P] [--project P] | jc bg done <id> [testo] | jc bg fail <id> [testo] | jc bg ls";

fn fail(msg: &str) -> i32 {
    eprintln!("bg: {msg}");
    2
}

/// `jc bg …`: l'agente registra a mano un lavoro che Topics non segue (un pid staccato) o ne chiude uno.
pub fn cli(home: &Path, args: &[String]) -> i32 {
    let Ok(db) = store::open(home.join("channels.sqlite").to_str().unwrap_or_default()) else {
        return fail("channels.sqlite non si apre");
    };
    match args.first().map(String::as_str) {
        Some("start") => start_cmd(&db, home, &args[1..]),
        Some(w @ ("done" | "fail")) => finish_cmd(&db, home, w == "done", &args[1..]),
        Some("ls") => {
            ls(&db);
            0
        }
        _ => fail(USAGE),
    }
}

fn start_cmd(db: &Db, home: &Path, args: &[String]) -> i32 {
    let (mut turn, mut label, mut eta, mut pid) = (crate::envvar::var("JARVIS_TURN_ID").unwrap_or_default(), String::new(), None, None);
    let mut project = crate::envvar::var("JARVIS_CARD_PROJECT").unwrap_or_default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut value = || it.next().cloned();
        match a.as_str() {
            "-t" | "--turn" | "--turno" => turn = value().unwrap_or_default(),
            "--label" => label = value().unwrap_or_default(),
            "--project" | "--progetto" => project = value().unwrap_or_default(),
            "--eta" => match value().and_then(|v| v.parse::<i64>().ok()).filter(|v| *v > 0) {
                Some(v) => eta = Some(v),
                None => return fail("--eta vuole i minuti, un numero maggiore di zero"),
            },
            "--pid" => match value().and_then(|v| v.parse::<u32>().ok()).filter(|v| *v > 1) {
                Some(v) => pid = Some(v),
                None => return fail("--pid vuole il numero di processo"),
            },
            _ => return fail(USAGE),
        }
    }
    let label = label.trim();
    if label.is_empty() || turn.is_empty() {
        return fail(USAGE);
    }
    // senza pid nessuno può dire quando finisce: lo chiude l'agente con done/fail. Il riferimento porta turno ed etichetta,
    // così lo stesso start ripetuto resta una riga sola
    let (kind, reference) = match pid {
        Some(p) => ("pid", p.to_string()),
        None => ("manual", format!("manual:{turn}:{label}")),
    };
    match start_for_turn(db, &turn, kind, &reference, label, eta) {
        Ok((id, true)) => {
            println!("registrato ({id})");
            attach_card(db, home, id, label, &project);
            // un numero sbagliato (il `$!` di un altro comando) darebbe un «lavoro finito» subito: meglio dirlo a chi lo registra
            if let Some(p) = pid.filter(|p| !pid_alive(*p)) {
                eprintln!("bg: attenzione, il processo {p} non risulta in esecuzione: al prossimo giro il lavoro sarà dato per finito");
            }
        }
        Ok((id, false)) => {
            println!("già registrato ({id})");
            if let Some((c, _)) = job_card(db, id) {
                println!("card: {}", topics(home, &project).link_of(&c));
            }
        }
        Err(StartError::NoTurn) => return fail(&format!("il turno {turn} non esiste o è chiuso da più di 24 ore")),
        Err(StartError::NoChat) => return fail(&format!("il turno {turn} non ha una chat dove avvisare")),
    }
    0
}

fn finish_cmd(db: &Db, home: &Path, ok: bool, args: &[String]) -> i32 {
    let Some(id) = args.first().and_then(|a| a.parse::<i64>().ok()) else { return fail(USAGE) };
    let text = args[1..].join(" ");
    match finish(db, id, ok, Some(text.trim()).filter(|t| !t.is_empty())) {
        Finish::Closed => {
            println!("chiuso ({id})");
            close_card(db, home, id, ok, text.trim());
        }
        Finish::Already => println!("già chiuso ({id})"),
        Finish::Unknown => return fail(&format!("il lavoro {id} non esiste")),
    }
    0
}

/// I lavori in corso e quelli finiti nell'ultimo giorno, uno per riga: id, stato, tipo, minuti dalla partenza, etichetta.
fn ls(db: &Db) {
    let now = store::now_ms();
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT id, state, kind, started, label FROM bg_jobs WHERE state = 'running' OR ended > ?1 ORDER BY id") else { return };
    let rows = q.query_map([now - 86_400_000], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?)));
    for (id, state, kind, started, label) in rows.into_iter().flatten().flatten() {
        println!("{id}\t{state}\t{kind}\t{} min\t{label}", ((now - started) / 60_000).max(0));
    }
}

fn topics(home: &Path, project: &str) -> crate::card::Topics {
    let configured = std::fs::read_to_string(home.join("engine.json")).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()).and_then(|v| v["card_project"].as_str().map(str::to_string));
    let project = if project.trim().is_empty() { configured.unwrap_or_default() } else { project.to_string() };
    crate::card::Topics::new(crate::engine::topics_base(home), crate::launch::topics_token(), &project)
}

/// Safety net: a scratch home (under the temp dir, as every test uses) that does not name its own Topics address would
/// reach the real board at the default address. No card is ever written in that case.
pub fn cards_allowed(home: &Path) -> bool {
    let own = std::fs::read_to_string(home.join("engine.json")).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()).is_some_and(|v| v["topics"].is_string());
    own || !home.starts_with(std::env::temp_dir())
}

/// (card id, project id) of a job, when it has one.
fn job_card(db: &Db, id: i64) -> Option<(String, String)> {
    db.lock().unwrap().query_row("SELECT card, COALESCE(card_project, '') FROM bg_jobs WHERE id = ?1 AND card IS NOT NULL", [id], |r| Ok((r.get(0)?, r.get(1)?))).ok()
}

/// The card of the same thread: another job of it, or the one the thread was opened for. One card per thread.
fn thread_card(db: &Db, id: i64) -> Option<String> {
    let c = db.lock().unwrap();
    let (channel, chat, thread): (String, String, Option<String>) = c.query_row("SELECT channel, chat, thread FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).ok()?;
    let thread = thread?;
    c.query_row("SELECT card FROM bg_jobs WHERE channel = ?1 AND chat = ?2 AND thread = ?3 AND card IS NOT NULL AND id <> ?4 ORDER BY id DESC LIMIT 1", (&channel, &chat, &thread, id), |r| r.get(0))
        .ok()
        .or_else(|| c.query_row("SELECT card FROM threads WHERE channel = ?1 AND thread = ?2 AND card IS NOT NULL", (&channel, &thread), |r| r.get(0)).ok())
}

/// A new job gets its card (the thread's, if it has one) and, in a Discord thread, the link in the thread.
fn attach_card(db: &Db, home: &Path, id: i64, label: &str, project: &str) {
    if !cards_allowed(home) {
        return;
    }
    let t = topics(home, project);
    let found = match thread_card(db, id) {
        Some(existing) => t.find(&existing).and_then(|c| t.start(&c).map(|()| c)),
        None => t.open(label, None),
    };
    let card = match found {
        Ok(c) => c,
        Err(e) => {
            eprintln!("bg: card non creata ({e}), il lavoro parte lo stesso");
            return;
        }
    };
    let _ = db.lock().unwrap().execute("UPDATE bg_jobs SET card = ?2, card_project = ?3 WHERE id = ?1", (id, &card.id, &card.project));
    println!("card: {}", card.link);
    let dest: Option<(String, String, Option<String>)> =
        db.lock().unwrap().query_row("SELECT channel, chat, thread FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).ok();
    if let Some((channel, chat, Some(thread))) = dest.filter(|d| d.0.starts_with("discord")) {
        let origin = format!("card:{}", card.id);
        let text = format!("📋 {label}: {}", card.link);
        crate::outbox::Outbox::writer(db.clone()).enqueue_once(crate::outbox::Message { channel: &channel, chat: &chat, thread: Some(&thread), text: &text, origin: &origin, media: None });
    }
}

/// Done: Review with the outcome, unless another running job still works on the same card. Fail: the reason.
fn close_card(db: &Db, home: &Path, id: i64, ok: bool, text: &str) {
    let Some((card_id, project)) = job_card(db, id) else { return };
    if !cards_allowed(home) {
        return;
    }
    let others: bool = db.lock().unwrap().query_row("SELECT EXISTS (SELECT 1 FROM bg_jobs WHERE card = ?1 AND state = 'running' AND id <> ?2)", (&card_id, id), |r| r.get(0)).unwrap_or(false);
    let t = topics(home, "");
    let card = crate::card::Card { link: String::new(), id: card_id, project };
    let r = if !ok { t.fail(&card, text) } else if others { t.comment(&card, &crate::card::outcome(text)) } else { t.done(&card, text) };
    if let Err(e) = r {
        eprintln!("bg: card non aggiornata ({e})");
    }
}
