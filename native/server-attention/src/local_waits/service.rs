//! `server/local-waits/service.ts`. The state lives in `local_waits`: a restart
//! loses nothing, and the wake is keyed by the wait id so a repeat is harmless.
//! A wake is not awaited by the round: it lasts as long as the turn it opens.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms, number};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Row};
use topics_server_core::{Db, DbError};

use super::probe::{baseline_of, look, LocalKind, LocalProbes, LocalSubject};
use crate::inbox::js::date_parse;
use crate::ports::BoxFuture;
use crate::post::waits::batch::wake_stored;
use crate::post::waits::wake::{ChatWakeTarget, Wake};

const BEAT: Duration = Duration::from_secs(2);
const MAX_WAIT_MS: f64 = 30.0 * 24.0 * 3_600_000.0;
const MAX_TEXT: usize = 500;

/// The rest of the server, as the waits need it.
pub trait LocalWaitPorts: Send + Sync {
    /// May the chat still take a turn? One that cannot be read counts as open.
    fn chat_open(&self, session_key: &str) -> bool;
    fn wake_chat(&self, target: ChatWakeTarget) -> BoxFuture<'_, Wake>;
    /// A wait was made, ended, withdrawn or delivered.
    fn changed(&self, wait_id: &str);
    fn now_ms(&self) -> i64 {
        now_ms()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalWait {
    pub id: String,
    pub session_key: String,
    pub subject: LocalSubject,
    pub expires_at: String,
    pub created_at: String,
    /// `open`, `matched`, `expired` or `cancelled`.
    pub state: String,
    pub wake_text: Option<String>,
    /// `none`, `pending`, `delivered` or `dropped`.
    pub wake_state: String,
    pub last_seen: Option<String>,
}

impl LocalWait {
    /// What the screens and the client's list read of a wait.
    pub fn view(&self) -> Value {
        json!({
            "id": self.id, "sessionKey": self.session_key, "kind": self.subject.kind.as_str(), "target": self.subject.target,
            "contains": self.subject.contains, "onChange": self.subject.on_change, "since": self.created_at,
            "expiresAt": self.expires_at, "lastSeen": self.last_seen,
        })
    }
}

fn to_wait(row: &Row) -> rusqlite::Result<LocalWait> {
    let kind: String = row.get("kind")?;
    Ok(LocalWait {
        id: row.get("id")?,
        session_key: row.get("session_key")?,
        subject: LocalSubject {
            // The table's CHECK allows no other word.
            kind: LocalKind::parse(&kind).unwrap_or(LocalKind::File),
            target: row.get("target")?,
            contains: row.get("contains_text")?,
            on_change: row.get::<_, i64>("on_change")? == 1,
            baseline: row.get("baseline")?,
        },
        expires_at: row.get("expires_at")?,
        created_at: row.get("created_at")?,
        state: row.get("state")?,
        wake_text: row.get("wake_text")?,
        wake_state: row.get("wake_state")?,
        last_seen: row.get("last_seen")?,
    })
}

#[derive(Clone, Debug, Default)]
pub struct NewLocalWait {
    pub session_key: String,
    pub path: Option<String>,
    pub pid: Option<f64>,
    pub launchd_label: Option<String>,
    pub contains: Option<String>,
    pub changed: bool,
    pub expires_at: Option<String>,
    /// The deadline as minutes from now, when `expires_at` is not given.
    pub expires_in_minutes: Option<f64>,
}

#[derive(Debug)]
pub enum LocalWaitError {
    /// The request is wrong: the words go back to who asked.
    Refused(String),
    Db(DbError),
}

impl std::fmt::Display for LocalWaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(why) => f.write_str(why),
            Self::Db(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for LocalWaitError {}

impl From<DbError> for LocalWaitError {
    fn from(error: DbError) -> Self {
        Self::Db(error)
    }
}

/// The wait in words, for the wake.
pub fn subject_text(s: &LocalSubject) -> String {
    match (s.kind, &s.contains) {
        (LocalKind::Pid, _) => format!("process {} to finish", s.target),
        (LocalKind::Launchd, _) => format!("launchd job {} to finish", s.target),
        (LocalKind::File, Some(text)) => format!("file {} to contain «{text}»", s.target),
        (LocalKind::File, None) => format!("file {} to {}", s.target, if s.on_change { "change" } else { "exist" }),
    }
}

/// What a chat's waits of `table` (`local_waits` or `pr_waits`) still owe it, for
/// the goal loop: `running`, `wake-queued` or `none`.
pub fn wait_state(db: &Connection, table: &str, session_key: &str, now: i64) -> rusqlite::Result<&'static str> {
    let open = format!("SELECT 1 FROM {table} WHERE session_key = ? AND state = 'open' AND expires_at > ?");
    if db.query_row(&open, [session_key, &iso_time(now)], |_| Ok(())).optional()?.is_some() {
        return Ok("running");
    }
    // A wake whose message is already in the chat was delivered: only its mark is missing.
    let mut owed = db.prepare(&format!("SELECT id FROM {table} WHERE session_key = ? AND wake_state = 'pending'"))?;
    for id in owed.query_map([session_key], |r| r.get::<_, String>(0))? {
        if !wake_stored(db, session_key, &id?)? {
            return Ok("wake-queued");
        }
    }
    Ok("none")
}

fn is_label(text: &str) -> bool {
    (1..=200).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._@-".contains(&b))
}

fn is_absolute(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with('/') || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/'))
}

fn subject_of(input: &NewLocalWait) -> Result<LocalSubject, String> {
    let given = [input.path.is_some(), input.pid.is_some(), input.launchd_label.is_some()];
    if given.iter().filter(|g| **g).count() != 1 {
        return Err("give exactly one of 'path', 'pid' or 'launchd_label'".into());
    }
    let (contains, on_change) = (input.contains.clone(), input.changed);
    if input.path.is_none() && (contains.is_some() || on_change) {
        return Err("'contains' and 'changed' go with 'path'".into());
    }
    if contains.is_some() && on_change {
        return Err("give 'contains' or 'changed', not both".into());
    }
    if contains.as_ref().is_some_and(|text| !(1..=MAX_TEXT).contains(&text.encode_utf16().count())) {
        return Err(format!("'contains' is 1 to {MAX_TEXT} characters"));
    }
    let subject = |kind, target| LocalSubject { kind, target, contains, on_change, baseline: None };
    if let Some(path) = &input.path {
        if !is_absolute(path) {
            return Err("'path' must be absolute".into());
        }
        if path.contains('\0') {
            return Err("'path' is not a valid path".into());
        }
        return Ok(subject(LocalKind::File, path.clone()));
    }
    if let Some(pid) = input.pid {
        if pid.fract() != 0.0 || pid <= 1.0 {
            return Err("'pid' must be a process id".into());
        }
        return Ok(subject(LocalKind::Pid, number(pid)));
    }
    let label = input.launchd_label.clone().unwrap_or_default();
    if !is_label(&label) {
        return Err("'launchd_label' is not a launchd label".into());
    }
    Ok(subject(LocalKind::Launchd, label))
}

pub struct LocalWaits {
    db: Db,
    ports: Arc<dyn LocalWaitPorts>,
    probes: Arc<dyn LocalProbes>,
    /// The wakes under way, by wait id.
    delivering: Mutex<HashSet<String>>,
}

/// Takes a wait off the ones under way however its wake ends.
struct UnderWay(Arc<LocalWaits>, String);

impl Drop for UnderWay {
    fn drop(&mut self) {
        self.0.delivering.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.1);
    }
}

impl LocalWaits {
    pub fn new(db: Db, ports: Arc<dyn LocalWaitPorts>, probes: Arc<dyn LocalProbes>) -> Self {
        Self { db, ports, probes, delivering: Mutex::default() }
    }

    pub async fn get(&self, id: &str) -> Result<Option<LocalWait>, DbError> {
        let id = id.to_string();
        self.db.read(move |db| db.query_row("SELECT * FROM local_waits WHERE id = ?", [id], to_wait).optional()).await
    }

    /// The open waits, oldest first: what the screens show.
    pub async fn open(&self, session_key: Option<&str>) -> Result<Vec<LocalWait>, DbError> {
        let key = session_key.map(str::to_string);
        self.db
            .read(move |db| {
                let mut query = db.prepare("SELECT * FROM local_waits WHERE state = 'open' AND (?1 IS NULL OR session_key = ?1) ORDER BY created_at")?;
                let rows = query.query_map([key], to_wait)?.collect();
                rows
            })
            .await
    }

    /// The second value is what happened, when the event is already there: the
    /// wait is born closed and no wake follows.
    pub async fn create(&self, input: NewLocalWait) -> Result<(LocalWait, Option<String>), LocalWaitError> {
        let refuse = |why: &str| Err(LocalWaitError::Refused(why.into()));
        let now = self.ports.now_ms();
        let deadline = match (&input.expires_at, input.expires_in_minutes) {
            (Some(at), _) => date_parse(at).map(|at| at as f64),
            (None, minutes) => minutes.map(|m| now as f64 + m * 60_000.0),
        };
        let Some(deadline) = deadline.filter(|d| d.is_finite()) else { return refuse("a deadline is required (a valid time)") };
        if deadline <= now as f64 {
            return refuse("the deadline is already past");
        }
        if deadline - now as f64 > MAX_WAIT_MS {
            return refuse("the deadline is at most 30 days away");
        }
        let mut subject = subject_of(&input).map_err(LocalWaitError::Refused)?;
        subject.baseline = baseline_of(&subject, &*self.probes).await.map_err(LocalWaitError::Refused)?;
        let first = look(&subject, &*self.probes).await;
        let wait = LocalWait {
            id: topics_server_metering::schedule::time::uuid(),
            session_key: input.session_key,
            subject,
            expires_at: iso_time(deadline as i64),
            created_at: iso_time(self.ports.now_ms()),
            state: if first.happened.is_some() { "matched" } else { "open" }.into(),
            wake_text: None,
            wake_state: "none".into(),
            last_seen: Some(first.seen),
        };
        let w = wait.clone();
        self.db
            .write(move |db| {
                db.execute(
                    "INSERT INTO local_waits (id, session_key, kind, target, contains_text, on_change, baseline, expires_at, state, last_seen, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    params![w.id, w.session_key, w.subject.kind.as_str(), w.subject.target, w.subject.contains, i64::from(w.subject.on_change), w.subject.baseline, w.expires_at, w.state, w.last_seen, w.created_at],
                )
            })
            .await?;
        self.ports.changed(&wait.id);
        Ok((wait, first.happened))
    }

    /// One change of a row that may no longer be there to change: did it happen?
    async fn change(&self, id: &str, sql: &'static str, values: Vec<Option<String>>) -> Result<bool, DbError> {
        let done = self.db.write(move |db| db.execute(sql, rusqlite::params_from_iter(values))).await? > 0;
        if done {
            self.ports.changed(id);
        }
        Ok(done)
    }

    /// An open wait, or a fired one whose message is not in the chat yet: neither wakes anybody.
    pub async fn cancel(&self, id: &str) -> Result<bool, DbError> {
        if self.change(id, "UPDATE local_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'", vec![Some(id.into())]).await? {
            return Ok(true);
        }
        let Some(fired) = self.get(id).await?.filter(|w| w.wake_state == "pending") else { return Ok(false) };
        let (session, of) = (fired.session_key, id.to_string());
        if self.db.read(move |db| wake_stored(db, &session, &of)).await? {
            return Ok(false);
        }
        self.change(id, "UPDATE local_waits SET wake_state = 'dropped' WHERE id = ? AND wake_state = 'pending'", vec![Some(id.into())]).await
    }

    async fn close(&self, id: &str, state: &str, text: String) -> Result<bool, DbError> {
        let sql = "UPDATE local_waits SET state = ?, wake_text = ?, wake_state = 'pending' WHERE id = ? AND state = 'open'";
        self.change(id, sql, vec![Some(state.into()), Some(text), Some(id.into())]).await
    }

    /// The wakes not delivered yet.
    pub(super) async fn owed(&self) -> Result<Vec<LocalWait>, DbError> {
        self.db
            .read(|db| {
                let mut query = db.prepare("SELECT * FROM local_waits WHERE wake_state = 'pending'")?;
                let rows = query.query_map([], to_wait)?.collect();
                rows
            })
            .await
    }

    pub(super) fn deliver(self: &Arc<Self>, wait: LocalWait) {
        if !self.delivering.lock().unwrap_or_else(PoisonError::into_inner).insert(wait.id.clone()) {
            return;
        }
        let under_way = UnderWay(self.clone(), wait.id.clone());
        tokio::spawn(async move {
            let waits = &under_way.0;
            // A wake that ended after the round read `wait` is marked by now: it must not go out again.
            match waits.get(&wait.id).await {
                Ok(Some(now)) if now.wake_state == "pending" => {}
                Ok(_) => return,
                Err(error) => {
                    eprintln!("[local-wait] reading {} before its wake failed: {error}", wait.id);
                    return;
                }
            }
            let target = ChatWakeTarget { id: wait.id.clone(), owner_id: wait.session_key, wake_text: wait.wake_text };
            let mark = match waits.ports.wake_chat(target).await {
                Wake::Retry => return,
                Wake::Done => "delivered",
                Wake::Gone => "dropped",
            };
            let sql = "UPDATE local_waits SET wake_state = ? WHERE id = ? AND wake_state = 'pending'";
            if let Err(error) = waits.change(&wait.id, sql, vec![Some(mark.into()), Some(wait.id.clone())]).await {
                eprintln!("[local-wait] marking the wake of {} failed: {error}", wait.id);
            }
        });
    }

    /// One round: every open wait looked at, the ones that happened or ran out of
    /// time closed, the wakes owed started.
    pub async fn sweep(self: &Arc<Self>) -> Result<(), DbError> {
        for w in self.open(None).await? {
            if !self.ports.chat_open(&w.session_key) {
                self.cancel(&w.id).await?;
                continue;
            }
            let seen = look(&w.subject, &*self.probes).await;
            if w.last_seen.as_ref() != Some(&seen.seen) {
                let (id, words) = (w.id.clone(), seen.seen.clone());
                self.db.write(move |db| db.execute("UPDATE local_waits SET last_seen = ? WHERE id = ?", [words, id])).await?;
            }
            let what = subject_text(&w.subject);
            if let Some(happened) = seen.happened {
                self.close(&w.id, "matched", format!("The wait for {what} is over: {happened} (wait {}). You decide what to do now.", w.id)).await?;
            } else if date_parse(&w.expires_at).is_some_and(|at| at <= self.ports.now_ms()) {
                let text = format!("The wait for {what} reached its deadline without the event (wait {}). Last state seen: {}. You decide what to do now.", w.id, seen.seen);
                self.close(&w.id, "expired", text).await?;
            }
        }
        self.owed().await?.into_iter().for_each(|w| self.deliver(w));
        Ok(())
    }

    /// The rounds, never two at once. The first one finds what an earlier server left open.
    pub async fn run(self: Arc<Self>) {
        loop {
            tokio::time::sleep(BEAT).await;
            if let Err(error) = self.sweep().await {
                eprintln!("[local-wait] round failed: {error}");
            }
        }
    }
}
