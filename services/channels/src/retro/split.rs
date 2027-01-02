//! The lines written outside a thread, in a channel that has threads too, mix several jobs: once a day a model reads the day before and says which message belongs to
//! which job. Its answer is checked before anything is written: every message placed, no invented id.
use super::{Retro, blocking, day_start, unreachable};
use crate::store::{Db, note, note_max};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::Ordering;

/// How long a finished job is still offered to the model, so that a late correction goes back to it.
const RECENT_MS: i64 = 7 * 86_400_000;
/// Pause after a failure of the model (quota, provider), and how many before the day is given up.
const FAILED_WAIT_MS: i64 = 30 * 60_000;
const MAX_FAILURES: i64 = 12;

#[derive(Debug, Clone, PartialEq)]
pub struct Known {
    pub id: i64,
    pub key: String,
    pub title: String,
    pub point: String,
    pub open: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Correction {
    pub id: i64,
    #[serde(rename = "cosa")]
    pub what: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Work {
    #[serde(rename = "chiave")]
    pub key: String,
    #[serde(rename = "titolo", default)]
    pub title: String,
    #[serde(rename = "messaggi", default)]
    pub messages: Vec<i64>,
    #[serde(rename = "stato")]
    pub state: String,
    #[serde(rename = "punto", default)]
    pub point: String,
    #[serde(rename = "correzioni", default)]
    pub corrections: Vec<Correction>,
}

#[derive(Deserialize)]
struct Answer {
    #[serde(rename = "lavori")]
    works: Vec<Work>,
    #[serde(rename = "senza_lavoro", default)]
    none: Vec<i64>,
}

/// The state of a job as the tables call it.
fn state_of(word: &str) -> Option<&'static str> {
    match word.trim() {
        "aperto" => Some("open"),
        "finito" => Some("finished"),
        "abbandonato" => Some("abandoned"),
        _ => None,
    }
}

/// The jobs of an answer, or why it cannot be trusted. `ids`: the messages of the day; `known`: the jobs it was given.
pub fn check(answer: &str, ids: &BTreeSet<i64>, known: &[Known]) -> Result<Vec<Work>, String> {
    // the model may wrap the JSON in a code fence or put a word in front
    let json = answer.find('{').zip(answer.rfind('}')).filter(|(a, b)| a < b).map(|(a, b)| &answer[a..=b]).ok_or("nessun JSON")?;
    let a: Answer = serde_json::from_str(json).map_err(|e| format!("JSON non valido: {e}"))?;
    let mut keys = HashSet::new();
    let mut placed: BTreeSet<i64> = a.none.iter().copied().collect();
    for w in &a.works {
        if w.key.trim().is_empty() || !keys.insert(w.key.as_str()) {
            return Err(format!("chiave vuota o ripetuta: «{}»", w.key));
        }
        if state_of(&w.state).is_none() {
            return Err(format!("stato sconosciuto: «{}»", w.state));
        }
        let old = known.iter().any(|k| k.key == w.key);
        if !old && (w.messages.is_empty() || w.title.trim().is_empty()) {
            return Err(format!("lavoro nuovo «{}» senza messaggi o senza titolo", w.key));
        }
        placed.extend(&w.messages);
        if let Some(c) = w.corrections.iter().find(|c| !ids.contains(&c.id)) {
            return Err(format!("correzione su un id inesistente: {}", c.id));
        }
    }
    if let Some(id) = placed.difference(ids).next() {
        return Err(format!("id inesistente: {id}"));
    }
    if let Some(id) = ids.difference(&placed).next() {
        return Err(format!("messaggio non assegnato: {id}"));
    }
    Ok(a.works)
}

/// An answer given to the model that divides a day: enough to tell which job it belongs to (the prompt names this number).
const ANSWER_CHARS: usize = 500;

/// One day of one conversation, of its guests or of everybody else, on its way to the model. On disk, so that a restart asks the same question again.
struct Day {
    id: i64,
    conv: String,
    walled: bool,
    from: i64,
    until: i64,
    topic: Option<(String, String)>,
    retried: bool,
    tries: i64,
    why: Option<String>,
}

struct Material {
    ids: BTreeSet<i64>,
    known: Vec<Known>,
    message: String,
    last_t: i64,
}

fn open_day(c: &Connection, conv: &str, walled: bool) -> rusqlite::Result<Option<Day>> {
    c.query_row("SELECT id, conv, from_t, until_t, topic, session_key, retried, tries, why FROM retro_splits WHERE conv = ?1 AND walled = ?2 AND state = 'open'", (conv, walled), |r| {
        let topic: Option<String> = r.get(4)?;
        Ok(Day { id: r.get(0)?, conv: r.get(1)?, walled, from: r.get(2)?, until: r.get(3)?, topic: topic.zip(r.get(5)?), retried: r.get(6)?, tries: r.get(7)?, why: r.get(8)? })
    })
    .optional()
}

fn material(c: &Connection, d: &Day, now: i64) -> rusqlite::Result<Material> {
    let mut q = c.prepare(
        "SELECT id, title, point, state FROM retro_jobs WHERE conv = ?1 AND walled = ?3 AND thread IS NULL AND (state = 'open' OR last_t >= ?2) ORDER BY id",
    )?;
    let known: Vec<Known> = q
        .query_map((&d.conv, now - RECENT_MS, d.walled), |r| {
            let (id, state): (i64, String) = (r.get(0)?, r.get(3)?);
            Ok(Known { id, key: format!("lavoro-{id}"), title: r.get(1)?, point: r.get(2)?, open: state == "open" })
        })?
        .collect::<Result<_, _>>()?;
    let mut q = c.prepare(
        "SELECT turn_id, direction, author, text, quote, t FROM job_diary WHERE conv = ?1 AND walled = ?4 AND thread IS NULL AND split = 0 AND notice = 0 AND t >= ?2 AND t < ?3 ORDER BY t, id",
    )?;
    let (mut ids, mut last_t, mut day) = (BTreeSet::new(), d.from, vec![]);
    let mut rows = q.query((&d.conv, d.from, d.until, d.walled))?;
    while let Some(r) = rows.next()? {
        let (turn, direction, author, text, quote, t): (Option<i64>, String, String, String, Option<String>, i64) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?);
        last_t = last_t.max(t);
        let time = crate::fuso::Zone::Device.format_ms(t, "%H:%M");
        match turn.filter(|_| direction == "in") {
            Some(id) => {
                ids.insert(id);
                let mut line = json!({"id": id, "ora": time, "da": author, "testo": text});
                if let Some(q) = quote {
                    line["cita"] = json!(q);
                }
                day.push(line);
            }
            None => day.push(json!({"ora": time, "assistente": super::diary::cut_declared(&text, ANSWER_CHARS)})),
        }
    }
    let list = |open: bool| -> Vec<Value> { known.iter().filter(|k| k.open == open).map(|k| json!({"chiave": k.key, "titolo": k.title, "punto": k.point})).collect() };
    let message = json!({"aperti": list(true), "finiti_da_poco": list(false), "giornata": day}).to_string();
    Ok(Material { ids, known, message, last_t })
}

/// Marks the lines of a day as read, whatever came out of them, and closes the day.
fn close(c: &Connection, d: &Day, state: &str) -> rusqlite::Result<()> {
    c.execute("UPDATE job_diary SET split = 1 WHERE conv = ?1 AND walled = ?4 AND thread IS NULL AND t >= ?2 AND t < ?3", (&d.conv, d.from, d.until, d.walled))?;
    c.execute("UPDATE retro_splits SET state = ?2 WHERE id = ?1", (d.id, state))?;
    Ok(())
}

/// Writes the jobs of a checked answer, all or nothing.
fn apply(db: &Db, d: &Day, m: &Material, works: &[Work]) -> rusqlite::Result<()> {
    let mut c = db.lock().unwrap();
    let tx = c.transaction()?;
    let (channel, chat): (String, String) =
        tx.query_row("SELECT channel, chat FROM job_diary WHERE conv = ?1 AND walled = ?2 AND thread IS NULL ORDER BY (direction = 'in') DESC, id DESC LIMIT 1", (&d.conv, d.walled), |r| Ok((r.get(0)?, r.get(1)?)))?;
    let known: HashMap<&str, &Known> = m.known.iter().map(|k| (k.key.as_str(), k)).collect();
    for w in works {
        let state = state_of(&w.state).unwrap_or("open");
        let (mut first, mut last) = (i64::MAX, 0);
        for turn in &w.messages {
            // the lines of the assistant that came out of this message count for the end of the job
            let (a, b): (Option<i64>, Option<i64>) =
                tx.query_row("SELECT MIN(t), MAX(t) FROM job_diary WHERE turn_id = ?1 AND conv = ?2 AND thread IS NULL", (turn, &d.conv), |r| Ok((r.get(0)?, r.get(1)?)))?;
            first = first.min(a.unwrap_or(d.from));
            last = last.max(b.unwrap_or(d.from));
        }
        let id = match known.get(w.key.as_str()) {
            Some(k) => {
                // closed by a line of the assistant, with no message of its own today
                if w.messages.is_empty() {
                    if !k.open || state == "open" {
                        continue;
                    }
                    last = m.last_t;
                }
                tx.execute(
                    "UPDATE retro_jobs SET state = ?2, point = CASE WHEN ?3 = '' THEN point ELSE ?3 END, title = CASE WHEN ?4 = '' THEN title ELSE ?4 END,
                       last_t = MAX(last_t, ?5), touched_t = MAX(touched_t, ?5) WHERE id = ?1",
                    (k.id, state, w.point.trim(), w.title.trim(), last),
                )?;
                k.id
            }
            None => {
                tx.execute(
                    "INSERT INTO retro_jobs (conv, channel, chat, title, state, point, first_t, last_t, touched_t, walled) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)",
                    (&d.conv, &channel, &chat, w.title.trim(), state, w.point.trim(), first, last, d.walled),
                )?;
                tx.last_insert_rowid()
            }
        };
        for turn in &w.messages {
            tx.execute("INSERT OR IGNORE INTO retro_job_turns (job, turn_id) VALUES (?1, ?2)", (id, turn))?;
        }
        if !w.corrections.is_empty() {
            let had: String = tx.query_row("SELECT corrections FROM retro_jobs WHERE id = ?1", [id], |r| r.get(0))?;
            let mut all: Vec<Value> = serde_json::from_str(&had).unwrap_or_default();
            all.extend(w.corrections.iter().map(|c| json!({"id": c.id, "what": c.what})));
            tx.execute("UPDATE retro_jobs SET corrections = ?2 WHERE id = ?1", (id, Value::from(all).to_string()))?;
        }
    }
    close(&tx, d, "done")?;
    tx.commit()
}

impl Retro {
    /// Divides the days not read yet, oldest first. Stops at the first failure: the next round goes on from there.
    pub(super) async fn split_days(&self, now: i64) {
        let hour = crate::fuso::Zone::Device.format_ms(now, "%H").parse::<u32>().unwrap_or(0);
        if hour < self.cfg.split_hour || now < self.split_wait.load(Ordering::SeqCst) {
            return;
        }
        loop {
            let day = match self.next_day(now) {
                Ok(Some(d)) => d,
                Ok(None) => return,
                Err(e) => return note(&self.db, "retro_divisione_errore", &e.to_string()),
            };
            if let Err(why) = self.split_day(day, now).await {
                if !unreachable(&why) {
                    self.split_wait.store(now + FAILED_WAIT_MS, Ordering::SeqCst);
                }
                return note_max(&self.db, "retro_divisione_rimandata", &why, 300);
            }
        }
    }

    /// The oldest day still to divide, of any conversation, written down before anything is asked.
    fn next_day(&self, now: i64) -> rusqlite::Result<Option<Day>> {
        let c = self.c();
        super::diary::follow_threads(&c)?;
        let today = day_start(now);
        let Some((conv, walled, first)) = c
            .query_row(
                "SELECT conv, walled, MIN(t) AS first FROM job_diary WHERE split = 0 AND thread IS NULL AND conv IS NOT NULL AND t < ?1 AND (walled = 0 OR ?2) GROUP BY conv, walled ORDER BY first LIMIT 1",
                (today, self.cfg.guests),
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, i64>(2)?)),
            )
            .optional()?
        else {
            return Ok(None);
        };
        if let Some(d) = open_day(&c, &conv, walled)? {
            return Ok(Some(d));
        }
        let from = day_start(first);
        // 26 hours later is always the next day, 25-hour days included
        let until = day_start(from + 26 * 3_600_000).min(today);
        c.execute("INSERT INTO retro_splits (conv, from_t, until_t, walled) VALUES (?1, ?2, ?3, ?4)", (&conv, from, until, walled))?;
        open_day(&c, &conv, walled)
    }

    async fn split_day(&self, mut d: Day, now: i64) -> Result<(), String> {
        let sql = |e: rusqlite::Error| e.to_string();
        let m = material(&self.c(), &d, now).map_err(sql)?;
        // nobody wrote and nothing is open: there is nothing to ask
        if m.ids.is_empty() && !m.known.iter().any(|k| k.open) {
            return close(&self.c(), &d, "done").map_err(sql);
        }
        let engine = crate::engine::load_cfg(&self.home)?;
        let (topic, session) = match d.topic.clone() {
            Some(t) => t,
            None => {
                let name = crate::engine::conversation(&self.home, &d.conv).map(|c| c.1).or_else(|| self.guest_place(&d.conv)).unwrap_or_else(|| d.conv.clone());
                let name = format!("Divisione in lavori: {name}, {}", crate::fuso::Zone::Device.format_ms(d.from, "%d/%m/%Y"));
                let name = if d.walled { self.guest_name(&name) } else { name };
                let (home, cfg, model, prompt) = (self.home.clone(), engine.clone(), self.cfg.model.clone(), self.cfg.split_prompt.clone());
                let t = blocking(move || crate::engine::side_chat(&home, &cfg, &name, &model, &prompt)).await?;
                // what people wrote goes in there: this chat must not reach a channel either
                let mut c = self.c();
                let tx = c.transaction().map_err(sql)?;
                crate::quiet::add(&tx, &t.1, "division into jobs", now)?;
                tx.execute("UPDATE retro_splits SET topic = ?2, session_key = ?3 WHERE id = ?1", (d.id, &t.0, &t.1)).map_err(sql)?;
                tx.commit().map_err(sql)?;
                t
            }
        };
        loop {
            let text = match &d.why {
                Some(why) if d.retried => format!("La risposta non è valida: {why}. Rispondi di nuovo, solo col JSON completo della giornata."),
                _ => m.message.clone(),
            };
            let seed = format!("{session}:{}:{}", d.retried, d.tries);
            let (cfg, t, s, id) = (engine.clone(), topic.clone(), session.clone(), -d.id);
            let answer = match blocking(move || crate::engine::side_turn(&cfg, &t, &s, &text, id, &seed)).await {
                Ok(a) => a,
                Err(e) if unreachable(&e) => return Err(e),
                // without quota nothing is wrong with the day: it is never given up for that
                Err(e) if d.tries + 1 < MAX_FAILURES || crate::quota::is_quota_error(&e) => {
                    // the failed answer belongs to this key: the next question needs another one
                    self.c().execute("UPDATE retro_splits SET tries = tries + 1 WHERE id = ?1", [d.id]).map_err(sql)?;
                    return Err(e);
                }
                Err(e) => {
                    self.reject(&d, &topic, &e).await?;
                    return Ok(());
                }
            };
            match check(&answer, &m.ids, &m.known) {
                Ok(works) => {
                    apply(&self.db, &d, &m, &works).map_err(sql)?;
                    self.archive(&topic).await;
                    return Ok(());
                }
                Err(why) if !d.retried => {
                    self.c().execute("UPDATE retro_splits SET retried = 1, why = ?2 WHERE id = ?1", (d.id, &why)).map_err(sql)?;
                    (d.retried, d.why) = (true, Some(why));
                }
                Err(why) => return self.reject(&d, &topic, &why).await,
            }
        }
    }

    async fn reject(&self, d: &Day, topic: &str, why: &str) -> Result<(), String> {
        close(&self.c(), d, "rejected").map_err(|e| e.to_string())?;
        note_max(&self.db, "retro_divisione_scartata", &format!("{} del {}: {why}", d.conv, crate::fuso::Zone::Device.format_ms(d.from, "%d/%m/%Y")), 400);
        self.archive(topic).await;
        Ok(())
    }

    /// Best effort: a chat left in the list harms nobody.
    async fn archive(&self, topic: &str) {
        let (home, id) = (self.home.clone(), topic.to_string());
        if let Err(e) = blocking(move || crate::engine::archive_topic(&home, &id)).await {
            note(&self.db, "retro_non_archiviata", &e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(answer: &str) -> Result<Vec<Work>, String> {
        let known = [Known { id: 4, key: "lavoro-4".into(), title: "Sito".into(), point: String::new(), open: true }];
        check(answer, &BTreeSet::from([1, 2]), &known)
    }

    // @covers RETRO-03
    #[test]
    fn a_complete_answer_is_accepted_even_inside_a_fence() {
        let ok = "Ecco:\n```json\n{\"lavori\":[{\"chiave\":\"a\",\"titolo\":\"Preventivo\",\"messaggi\":[1],\"stato\":\"finito\",\"punto\":\"mandato\",\"correzioni\":[{\"id\":1,\"cosa\":\"cifra\"}]},{\"chiave\":\"lavoro-4\",\"titolo\":\"Sito\",\"messaggi\":[],\"stato\":\"finito\"}],\"senza_lavoro\":[2]}\n```";
        assert_eq!(run(ok).unwrap().len(), 2);
    }

    // @covers RETRO-03
    #[test]
    fn invented_ids_missing_messages_and_unknown_words_are_refused() {
        for (answer, why) in [
            ("non lo so", "nessun JSON"),
            ("{\"lavori\": 3}", "JSON non valido"),
            (r#"{"lavori":[{"chiave":"a","titolo":"x","messaggi":[1,9],"stato":"finito"}],"senza_lavoro":[2]}"#, "id inesistente: 9"),
            (r#"{"lavori":[],"senza_lavoro":[1,2,8]}"#, "id inesistente: 8"),
            (r#"{"lavori":[{"chiave":"a","titolo":"x","messaggi":[1],"stato":"finito"}]}"#, "messaggio non assegnato: 2"),
            (r#"{"lavori":[{"chiave":"a","titolo":"x","messaggi":[1,2],"stato":"boh"}]}"#, "stato sconosciuto"),
            (r#"{"lavori":[{"chiave":"a","titolo":"x","messaggi":[1],"stato":"finito"},{"chiave":"a","titolo":"y","messaggi":[2],"stato":"finito"}]}"#, "ripetuta"),
            (r#"{"lavori":[{"chiave":"lavoro-9","titolo":"x","messaggi":[],"stato":"finito"}],"senza_lavoro":[1,2]}"#, "senza messaggi"),
            (r#"{"lavori":[{"chiave":"a","titolo":"x","messaggi":[1,2],"stato":"finito","correzioni":[{"id":7,"cosa":"y"}]}]}"#, "correzione su un id inesistente: 7"),
        ] {
            let e = run(answer).unwrap_err();
            assert!(e.contains(why), "{answer} -> {e}");
        }
    }
}
