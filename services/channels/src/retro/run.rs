//! One retrospective, step by step, each step on disk before the next: fork the chat (or, for guests, open an empty one), register the copy as quiet, ask,
//! archive. A restart goes on from the step written, so nothing starts twice.
use super::due::Due;
use super::{Retro, blocking, day_start, unreachable};
use crate::fuso::Zone;
use crate::store::{note, note_max};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::path::Path;

/// A copy that cannot be made now (no chat in Topics, a runtime without copies) is looked at again after this.
const HOLD_MS: i64 = 24 * 3_600_000;
/// Pause after a turn that failed, and how many failures end the retrospective.
const RETRY_MS: i64 = 60 * 60_000;
const MAX_FAILURES: i64 = 3;
/// A copy that Topics does not answer for is waited this long before its failures count.
const AWAY_MS: i64 = 6 * 3_600_000;
const OUTCOME_CHARS: usize = 6000;
/// The copy carries the period of its jobs and a little around it: what was agreed just before the first request, and the
/// answer that Topics closed after its delivery.
const BEFORE_MS: i64 = 6 * 3_600_000;
const AFTER_MS: i64 = 3_600_000;
/// The lines of one job written outside the chat that was copied.
const OPENING_CHARS: usize = 6000;

#[derive(Debug, Clone)]
struct Run {
    id: i64,
    conv: String,
    /// About guests: `parent` is empty and the chat is not a copy.
    walled: bool,
    parent: String,
    name: String,
    jobs: Vec<(i64, i64)>,
    /// forking → asking → archiving → done | failed
    state: String,
    copy: Option<(String, String)>,
    tries: i64,
    failures: i64,
    next_at: i64,
    created: i64,
}

enum Forked {
    /// The copy is registered, the question can go.
    Ready,
    /// The chat is working: nothing was made, the next round tries again.
    Busy,
    /// It will not work by insisting.
    Refused(String),
    /// The copy came without its limit: put away, and the run is over.
    Failed,
}

fn topic_call(home: &Path, method: &str, path: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
    crate::engine::call(&crate::engine::http(30), method, &format!("{}/api/topics{path}", crate::engine::topics_base_checked(home)?), body)
}

/// Only the native engine gives the shell of the agent `TOPICS_SESSION_KEY`, and the stop of `quiet.rs` stands on it: a
/// copy on another runtime would write to the channel like the original.
fn stoppable(topic: &Value) -> bool {
    topic["provider"].as_str().is_some_and(|p| p == "topics" || p.starts_with("topics:"))
}

/// Does the answer end by asking a person for a decision?
pub fn asks_decision(answer: &str, marker: &str) -> bool {
    // list signs, bold and quotes in front of the line are not part of it
    let plain = |s: &str| s.trim_start_matches(|c: char| !c.is_alphanumeric()).replace('*', "").to_lowercase();
    let marker = plain(marker.trim());
    !marker.is_empty() && answer.lines().any(|l| plain(l).starts_with(&marker))
}

impl Retro {
    /// One round. One retrospective at a time in the whole service: a round that finds another at work does nothing.
    pub async fn tick(&self, now: i64) {
        if !self.cfg.enabled {
            return;
        }
        let Ok(_alone) = self.busy.try_lock() else { return };
        match self.open_run() {
            Ok(Some(run)) if run.next_at > now => return,
            Ok(Some(run)) => return self.advance(run, now).await,
            Ok(None) => {}
            Err(e) => return note(&self.db, "retro_errore", &e.to_string()),
        }
        self.split_days(now).await;
        for due in self.due(now) {
            if self.started_today(now) >= i64::from(self.cfg.max_per_day) {
                return;
            }
            match self.start(&due, now).await {
                Ok(Some(run)) => return self.advance(run, now).await,
                Ok(None) => {}
                Err(e) => return note(&self.db, "retro_errore", &e),
            }
        }
    }

    fn started_today(&self, now: i64) -> i64 {
        self.c().query_row("SELECT COUNT(*) FROM retro_runs WHERE created >= ?1", [day_start(now)], |r| r.get(0)).unwrap_or(i64::MAX)
    }

    fn open_run(&self) -> rusqlite::Result<Option<Run>> {
        self.c()
            .query_row(
                "SELECT id, conv, parent_topic, name, jobs, state, topic, session_key, tries, failures, next_at, created, walled FROM retro_runs WHERE state NOT IN ('done', 'failed') ORDER BY id LIMIT 1",
                [],
                |r| {
                    let topic: Option<String> = r.get(6)?;
                    Ok(Run {
                        id: r.get(0)?,
                        conv: r.get(1)?,
                        parent: r.get(2)?,
                        name: r.get(3)?,
                        jobs: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                        state: r.get(5)?,
                        copy: topic.zip(r.get(7)?),
                        tries: r.get(8)?,
                        failures: r.get(9)?,
                        next_at: r.get(10)?,
                        created: r.get(11)?,
                        walled: r.get(12)?,
                    })
                },
            )
            .optional()
    }

    fn exec(&self, sql: &str, p: impl rusqlite::Params) -> Result<usize, String> {
        self.c().execute(sql, p).map_err(|e| e.to_string())
    }

    fn hold(&self, jobs: &[(i64, i64)], conv: &str, why: &str, now: i64) {
        for (id, _) in jobs {
            let _ = self.exec("UPDATE retro_jobs SET hold_until = ?2 WHERE id = ?1", (id, now + HOLD_MS));
        }
        note_max(&self.db, "retro_rimandata", &format!("{conv}: {why}, si riprova fra un giorno"), 300);
    }

    /// Writes the run down and makes the copy. None: not this one, not now. Err: Topics is not there, stop the round.
    async fn start(&self, d: &Due, now: i64) -> Result<Option<Run>, String> {
        if d.walled {
            // the turns of guests run outside Topics: no chat to look for, none to hold the job back
            let chat_name = self.guest_place(&d.conv).unwrap_or_else(|| d.conv.clone());
            return self.open(d, String::new(), chat_name, now).await;
        }
        // the thread's own chat when it has one; a thread opened by the first answer still lives in the chat of the channel
        let own = d.thread.as_ref().map(|t| format!("{}:{}:{t}", d.channel, d.chat));
        let found = own.and_then(|k| crate::engine::conversation(&self.home, &k)).or_else(|| crate::engine::conversation(&self.home, &d.conv));
        let Some((parent, chat_name)) = found else {
            self.hold(&d.jobs, &d.conv, "nessuna chat in Topics", now);
            return Ok(None);
        };
        let (home, p) = (self.home.clone(), parent.clone());
        let (code, v) = blocking(move || topic_call(&home, "GET", &format!("/{p}"), None)).await?;
        let topic = if v["topic"].is_object() { &v["topic"] } else { &v };
        if code != 200 || !stoppable(topic) {
            let why = if code == 200 { "la chat gira su un motore dove gli invii della copia non si possono bloccare".into() } else { format!("Topics risponde HTTP {code} sulla chat") };
            self.hold(&d.jobs, &d.conv, &why, now);
            return Ok(None);
        }
        self.open(d, parent, chat_name, now).await
    }

    async fn open(&self, d: &Due, parent: String, chat_name: String, now: i64) -> Result<Option<Run>, String> {
        let title = d.jobs.first().map(|j| self.title(j.0)).filter(|t| d.thread.is_some() && !t.is_empty()).unwrap_or(chat_name);
        let name = self.cfg.name.replace("{chat}", &title.chars().take(80).collect::<String>()).replace("{date}", &Zone::Device.format_ms(now, "%d/%m/%Y"));
        let name = if d.walled { self.guest_name(&name) } else { name };
        self.exec(
            "INSERT INTO retro_runs (conv, thread, parent_topic, name, jobs, state, created, walled) VALUES (?1, ?2, ?3, ?4, ?5, 'forking', ?6, ?7)",
            (&d.conv, &d.thread, &parent, &name, serde_json::to_string(&d.jobs).unwrap_or_default(), now, d.walled),
        )?;
        let run = self.open_run().map_err(|e| e.to_string())?.ok_or("run just written not found")?;
        match self.make(&run, now).await? {
            Forked::Ready => self.open_run().map_err(|e| e.to_string()),
            Forked::Failed => Ok(None),
            Forked::Busy => {
                self.exec("DELETE FROM retro_runs WHERE id = ?1", [run.id])?;
                Ok(None)
            }
            Forked::Refused(why) => {
                self.exec("DELETE FROM retro_runs WHERE id = ?1", [run.id])?;
                self.hold(&d.jobs, &d.conv, &why, now);
                Ok(None)
            }
        }
    }

    async fn advance(&self, run: Run, now: i64) {
        if let Err(e) = self.steps(run, now).await {
            // Topics away: the same step again at the next round
            if !unreachable(&e) {
                note_max(&self.db, "retro_errore", &e, 300);
            }
        }
    }

    async fn steps(&self, mut run: Run, now: i64) -> Result<(), String> {
        if run.state == "forking" {
            // the service stopped, or the answer was lost, while the copy was being made: it may be there
            let there = self.find_copy(&run).await?;
            let forked = match there {
                Some(t) => self.bind(&run, &t, now).await?,
                None => self.make(&run, now).await?,
            };
            if let Forked::Failed = forked {
                return Ok(());
            }
            if let Forked::Busy | Forked::Refused(_) = &forked {
                self.exec("DELETE FROM retro_runs WHERE id = ?1", [run.id])?;
                if let Forked::Refused(why) = &forked {
                    self.hold(&run.jobs, &run.conv, why, now);
                }
                return Ok(());
            }
            run = self.open_run().map_err(|e| e.to_string())?.ok_or("run not found")?;
        }
        if run.state == "asking" && !self.ask(&run, now).await? {
            return Ok(());
        }
        let topic = run.copy.map(|c| c.0).unwrap_or_default();
        let kept: bool = self.c().query_row("SELECT kept_open FROM retro_runs WHERE id = ?1", [run.id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if !kept {
            let (home, id) = (self.home.clone(), topic);
            match blocking(move || crate::engine::archive_topic(&home, &id)).await {
                Err(e) if unreachable(&e) => return Err(e),
                Err(e) => note(&self.db, "retro_non_archiviata", &e),
                Ok(()) => {}
            }
        }
        self.exec("UPDATE retro_runs SET state = 'done' WHERE id = ?1", [run.id])?;
        Ok(())
    }

    async fn make(&self, run: &Run, now: i64) -> Result<Forked, String> {
        if !run.walled {
            return self.fork(run, now).await;
        }
        let (cfg, name) = (crate::engine::load_cfg(&self.home)?, run.name.clone());
        let (code, v) = blocking(move || crate::engine::new_side_chat(&cfg, &name, "", super::guest::SYSTEM)).await?;
        match code {
            200..300 => self.bind(run, &v, now).await,
            _ => Ok(Forked::Refused(format!("Topics non crea la chat: HTTP {code} {}", v["error"].as_str().unwrap_or_default()))),
        }
    }

    /// From the first line of the jobs of the run to their last, with the margins, as Topics wants instants.
    fn period(&self, run: &Run) -> rusqlite::Result<(String, String)> {
        let ids = json!(run.jobs.iter().map(|j| j.0).collect::<Vec<_>>()).to_string();
        let (first, last): (i64, i64) =
            self.c().query_row("SELECT MIN(first_t), MAX(last_t) FROM retro_jobs WHERE id IN (SELECT value FROM json_each(?1))", [ids], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let iso = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        Ok((iso(first - BEFORE_MS), iso(last + AFTER_MS)))
    }

    /// Only what was said, and only in the period of the jobs: a long chat with its tool calls does not fit a model, and
    /// what was cut was the beginning. An older Topics ignores those fields and copies everything, as before.
    async fn fork(&self, run: &Run, now: i64) -> Result<Forked, String> {
        let (from, until) = self.period(run).map_err(|e| e.to_string())?;
        let (home, parent) = (self.home.clone(), run.parent.clone());
        let ask = json!({"name": run.name, "tools": self.cfg.tools, "from": from, "until": until, "textOnly": true, "sentWith": self.cfg.send_commands});
        let (code, v) = blocking(move || topic_call(&home, "POST", &format!("/{parent}/fork"), Some(&ask))).await?;
        match (code, v["code"].as_str()) {
            (200..300, _) => self.bind(run, &v, now).await,
            (409, Some("turn_in_progress")) => Ok(Forked::Busy),
            _ => Ok(Forked::Refused(format!("Topics non copia la chat: HTTP {code} {}", v["error"].as_str().unwrap_or_default()))),
        }
    }

    /// The copy and its stop are written together: a copy that is not registered never gets a message.
    async fn bind(&self, run: &Run, topic: &Value, now: i64) -> Result<Forked, String> {
        let (Some(id), Some(session)) = (topic["id"].as_str(), topic["sessionKey"].as_str()) else { return Err(format!("copia senza id: {topic}")) };
        // an older Topics ignores the list and gives a copy that can do everything, sub-agents and mail included
        let limit = if run.walled { json!([]) } else { json!(self.cfg.tools) };
        if topic["tools"] != limit {
            return self.give_up(run, id, now).await;
        }
        let mut c = self.c();
        let tx = c.transaction().map_err(|e| e.to_string())?;
        crate::quiet::add(&tx, session, "retrospective", now).map_err(|e| format!("copia {id} non registrata, nessun messaggio parte: {e}"))?;
        tx.execute("UPDATE retro_runs SET state = 'asking', topic = ?2, session_key = ?3, history_from = ?4 WHERE id = ?1", (run.id, id, session, topic["forkedFrom"]["historyFrom"].as_str())).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| format!("copia {id} non registrata, nessun messaggio parte: {e}"))?;
        Ok(Forked::Ready)
    }

    /// A copy without its limit is put away and its run ends, one note in all: left `forking`, it would hold every other one.
    async fn give_up(&self, run: &Run, id: &str, now: i64) -> Result<Forked, String> {
        let (home, copy) = (self.home.clone(), id.to_string());
        let left = match blocking(move || crate::engine::archive_topic(&home, &copy)).await {
            // Topics went away: the next round finds the copy again and puts it away then
            Err(e) if unreachable(&e) => return Err(e),
            Err(e) => format!("; non archiviata: {e}"),
            Ok(()) => String::new(),
        };
        self.exec("UPDATE retro_runs SET state = 'failed', topic = ?2, ended = ?3 WHERE id = ?1", (run.id, id, now))?;
        self.cover(run)?;
        note_max(&self.db, "retro_fallita", &format!("{}: copia {id} senza il limite degli strumenti, nessun messaggio parte{left}", run.name), 400);
        Ok(Forked::Failed)
    }

    /// The copy a cut request left behind: same origin, same name, made after the run was written, of no other run.
    async fn find_copy(&self, run: &Run) -> Result<Option<Value>, String> {
        let home = self.home.clone();
        let (code, v) = blocking(move || topic_call(&home, "GET", "", None)).await?;
        if code != 200 {
            return Err(format!("elenco delle chat: HTTP {code}"));
        }
        let all: Vec<Value> = match &v["topics"] {
            Value::Object(m) => m.values().cloned().collect(),
            Value::Array(a) => a.clone(),
            _ => vec![],
        };
        let from = (!run.walled).then_some(run.parent.as_str());
        let c = self.c();
        Ok(all.into_iter().find(|t| {
            let made = t["createdAt"].as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map_or(0, |d| d.timestamp_millis());
            t["forkedFrom"]["topicId"].as_str() == from
                && t["name"].as_str().map(str::trim) == Some(run.name.trim())
                && made >= run.created - 1000
                && !c.query_row("SELECT EXISTS (SELECT 1 FROM retro_runs WHERE topic = ?1)", [t["id"].as_str().unwrap_or_default()], |r| r.get::<_, bool>(0)).unwrap_or(true)
        }))
    }

    /// The question and its answer. True: answered (or given up), the copy can be put away.
    async fn ask(&self, run: &Run, now: i64) -> Result<bool, String> {
        let (topic, session) = run.copy.clone().ok_or("run without a copy")?;
        if !crate::quiet::is_quiet(&self.home, &session)? {
            return Err(format!("copia {topic} non registrata, nessun messaggio parte"));
        }
        let text = if run.walled { self.guest_question(&run.jobs) } else { self.question(run) }.map_err(|e| e.to_string())?;
        let cfg = crate::engine::load_cfg(&self.home)?;
        let (id, seed) = (-run.id, format!("{session}:{}", run.tries));
        let answer = blocking(move || crate::engine::side_turn(&cfg, &topic, &session, &text, id, &seed)).await;
        let ended = crate::store::now_ms();
        let answer = match answer {
            Ok(a) => a,
            // a provider taken away answers like a Topics that is not there: waited for, but not forever, since one at a time
            Err(e) if unreachable(&e) && ended - run.created < AWAY_MS => return Err(e),
            Err(e) => {
                // without quota nothing is wrong with the question: it waits without counting
                let failures = run.failures + i64::from(!crate::quota::is_quota_error(&e));
                note_max(&self.db, "retro_fallita", &format!("{} ({failures}/{MAX_FAILURES}): {e}", run.name), 400);
                if failures < MAX_FAILURES {
                    // the failed answer belongs to this key: the next question needs another one
                    self.exec("UPDATE retro_runs SET tries = tries + 1, failures = ?2, next_at = ?3 WHERE id = ?1", (run.id, failures, now + RETRY_MS))?;
                } else {
                    // the copy stays in the list, so that a person sees where it stopped
                    self.exec("UPDATE retro_runs SET state = 'failed', failures = ?2, ended = ?3 WHERE id = ?1", (run.id, failures, ended))?;
                    self.cover(run)?;
                }
                return Ok(false);
            }
        };
        let kept = asks_decision(&answer, &self.cfg.decision_marker);
        let outcome: String = answer.trim().chars().take(OUTCOME_CHARS).collect();
        self.exec("UPDATE retro_runs SET state = 'archiving', outcome = ?2, kept_open = ?3, ended = ?4 WHERE id = ?1", (run.id, outcome, kept, ended))?;
        self.cover(run)?;
        Ok(true)
    }

    /// The jobs of the run are done up to the last line they had when it started: what came later reopens them.
    fn cover(&self, run: &Run) -> Result<(), String> {
        for (job, last) in &run.jobs {
            self.exec("UPDATE retro_jobs SET covered_t = MAX(covered_t, ?2), last_run = ?3 WHERE id = ?1", (job, last, run.id))?;
        }
        Ok(())
    }

    pub(super) fn title(&self, job: i64) -> String {
        let c = self.c();
        let one = |sql: &str| c.query_row(sql, [job], |r| r.get::<_, String>(0)).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        // the title of the thread can be of the owner: a job of guests is named by the lines of guests only
        one("SELECT title FROM retro_jobs WHERE id = ?1")
            .or_else(|| one("SELECT t.title FROM threads t JOIN retro_jobs j ON j.thread = t.thread AND j.channel = t.channel WHERE j.id = ?1 AND j.walled = 0 LIMIT 1"))
            .or_else(|| one("SELECT d.text FROM job_diary d JOIN retro_jobs j ON j.channel = d.channel AND j.chat = d.chat AND j.thread = d.thread AND d.walled = j.walled WHERE j.id = ?1 AND d.direction = 'in' ORDER BY d.id LIMIT 1").map(|t| crate::outbox::headline(&t)))
            .unwrap_or_default()
    }

    /// The lines of a thread's job that its copy does not hold: a thread with a chat of its own was opened by a question in
    /// the chat of the channel. Dated, with who wrote them; or the plain word that the request is missing.
    fn outside_copy(&self, run: &Run, job: i64, last: i64) -> rusqlite::Result<String> {
        let c = self.c();
        let place: Option<(String, String, Option<String>)> =
            c.query_row("SELECT channel, chat, thread FROM retro_jobs WHERE id = ?1", [job], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
        let Some((channel, chat, Some(thread))) = place else { return Ok(String::new()) };
        let own = format!("{channel}:{chat}:{thread}");
        let copied = if crate::engine::conversation(&self.home, &own).is_some_and(|(id, _)| id == run.parent) { own } else { run.conv.clone() };
        let lines: Vec<(String, String, i64, bool)> = c
            .prepare(
                "SELECT d.author, d.text, d.t, d.conv IS NOT ?3 OR d.conv IS NULL FROM job_diary d JOIN retro_jobs j ON j.channel = d.channel AND j.chat = d.chat AND j.thread = d.thread AND d.walled = j.walled
                 WHERE j.id = ?1 AND d.notice = 0 AND d.t <= ?2 ORDER BY d.t, d.id",
            )?
            .query_map((job, last, &copied), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?;
        let (mut out, mut room, mut left) = (String::new(), OPENING_CHARS, 0);
        for (author, text, t, _) in lines.iter().filter(|l| l.3) {
            let line = format!("   [{}] {author}: {}\n", Zone::Device.format_ms(*t, "%d/%m/%Y %H:%M"), text.replace('\n', "\n     "));
            match room.checked_sub(line.chars().count()) {
                Some(rest) if left == 0 => {
                    room = rest;
                    out.push_str(&line);
                }
                _ => left += 1,
            }
        }
        if left > 0 {
            out.push_str(&format!("   [altre {left} righe tolte per spazio]\n"));
        }
        if !out.is_empty() {
            return Ok(format!("   Scritto fuori da questa chat, prima o accanto al thread (registro del servizio):\n{out}"));
        }
        let answer_first = lines.first().is_some_and(|l| l.0 == "assistant");
        Ok(if answer_first { "   La richiesta che ha aperto il thread non è nel registro: il lavoro comincia qui con una risposta, non dedurre la domanda.\n".into() } else { String::new() })
    }

    /// What the copy receives: the jobs with what is needed to find them in the chat, then the configured instruction.
    fn question(&self, run: &Run) -> rusqlite::Result<String> {
        let mut out = String::from(
            "Questa chat è una copia di lavoro, fatta per una retrospettiva: le persone della chat originale non la vedono e non ricevono niente da qui. I comandi che scrivono sui canali o cambiano lavori, thread e promesse sono rifiutati: non cercare altre strade, non lanciare altri agenti né lavori programmati. L'esito è la tua risposta qui.\n\nLavori da rivedere (l'id del turno è scritto nei messaggi della chat; «[sent with a command]» segna un messaggio mandato alle persone con un comando):\n",
        );
        let at = |ms: i64| Zone::Device.format_ms(ms, "%d/%m/%Y %H:%M");
        for (n, (job, last_line)) in run.jobs.iter().enumerate() {
            let title = self.title(*job);
            let outside = self.outside_copy(run, *job, *last_line)?;
            let c = self.c();
            let row: Option<(String, String, String, i64, i64, Option<i64>)> = c
                .query_row("SELECT state, point, corrections, first_t, last_t, last_run FROM retro_jobs WHERE id = ?1", [job], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
                .optional()?;
            let Some((state, point, corrections, first, last, before)) = row else { continue };
            let turns: Vec<String> = c
                .prepare(
                    "SELECT turn_id FROM retro_job_turns WHERE job = ?1
                     UNION SELECT d.turn_id FROM job_diary d JOIN retro_jobs j ON j.channel = d.channel AND j.chat = d.chat AND j.thread = d.thread AND d.walled = j.walled WHERE j.id = ?1 AND d.direction = 'in' AND d.turn_id IS NOT NULL ORDER BY 1",
                )?
                .query_map([job], |r| r.get::<_, i64>(0).map(|t| t.to_string()))?
                .collect::<Result<_, _>>()?;
            let state = match state.as_str() {
                "abandoned" => "abbandonato",
                "thread" => "thread chiuso o fermo",
                _ => "finito",
            };
            out.push_str(&format!("\n{}. {} ({state})\n   Turni: {}\n   Dal {} al {}\n", n + 1, if title.is_empty() { "Senza titolo" } else { &title }, turns.join(", "), at(first), at(last)));
            if !point.is_empty() {
                out.push_str(&format!("   Punto: {point}\n"));
            }
            out.push_str(&outside);
            let fixes: Vec<Value> = serde_json::from_str(&corrections).unwrap_or_default();
            if state.starts_with("thread") {
                out.push_str("   Correzioni: non segnate, cercale nei messaggi del thread\n");
            } else if fixes.is_empty() {
                out.push_str("   Correzioni: nessuna segnata\n");
            }
            for f in &fixes {
                out.push_str(&format!("   Correzione al turno {}: {}\n", f["id"], f["what"].as_str().unwrap_or_default()));
            }
            let old: Option<String> = before.and_then(|b| c.query_row("SELECT outcome FROM retro_runs WHERE id = ?1", [b], |r| r.get(0)).ok().flatten());
            if let Some(o) = old {
                out.push_str(&format!("   Il lavoro è ripreso dopo una retrospettiva. Il suo esito, da aggiornare:\n<esito-precedente>\n{o}\n</esito-precedente>\n"));
            }
        }
        let from: Option<String> = self.c().query_row("SELECT history_from FROM retro_runs WHERE id = ?1", [run.id], |r| r.get(0))?;
        if let Some(from) = from.and_then(|f| chrono::DateTime::parse_from_rfc3339(&f).ok()) {
            out.push_str(&format!(
                "\nLa chat era troppo lunga per entrare intera: questa copia comincia dal {}, i messaggi precedenti mancano. Se un lavoro è cominciato prima, scrivi che ne hai visto solo una parte e non dedurre il resto.\n",
                at(from.timestamp_millis())
            ));
        }
        out.push('\n');
        out.push_str(&self.cfg.instruction.replace("{marker}", &self.cfg.decision_marker));
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // @covers RETRO-05
    #[test]
    fn a_decision_is_a_line_that_starts_with_the_marker() {
        let m = "DA DECIDERE:";
        assert!(asks_decision("Tutto bene.\n**DA DECIDERE:** teniamo il piano?", m));
        assert!(asks_decision("- da decidere: il prezzo", m));
        assert!(!asks_decision("Non c'è niente DA DECIDERE: ho finito.", m));
        assert!(!asks_decision("DA DECIDERE: x", ""));
    }

    // @covers RETRO-01
    #[test]
    fn only_the_runtime_that_names_the_session_can_be_stopped() {
        assert!(stoppable(&json!({"provider": "topics"})) && stoppable(&json!({"provider": "topics:some-model"})));
        for p in [json!({"provider": "claude-code"}), json!({"provider": "codex"}), json!({"provider": null}), json!({})] {
            assert!(!stoppable(&p), "{p}");
        }
    }
}
