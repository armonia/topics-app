//! The wait of a chat for an event of a pull request. No model turn runs while
//! it waits, and the state lives in `pr_waits`: a restart loses nothing.
//!
//! This is the writer of the table; a chat that hands its waits over moves its
//! rows in the transaction of `server-tasks` (`side/cards/close_handoff.rs`).

use regex::Regex;
use std::sync::LazyLock;
use std::collections::hash_map::Entry::{Occupied, Vacant};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Row};
use topics_server_core::wake_rows::wake_stored;
use topics_server_core::{Db, DbError};

use super::js;
use super::pr_checks::{judge_checks, read_head_checks, ChecksVerdict};
use super::spawn::{argv, Spawn, CALL_TIMEOUT_MS};
use crate::ports::ci::{Chats, Got, Wake};

pub const PR_UNTIL: [&str; 3] = ["merged", "dequeued", "checks_done"];
pub const PR_WAITS_TABLE: &str = "pr_waits";
const MAX_WAIT_MS: i64 = 30 * 24 * 3_600_000;
const BEAT_MS: u64 = 30_000;
/// One round in this many looks at the pull requests a chat only names.
const WATCH_EVERY: usize = 4;

/// What one look at GitHub says about the pull request.
#[derive(Clone, Debug, Default, PartialEq, Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PrSnapshot {
    /// `OPEN`, `CLOSED` or `MERGED`.
    pub state: String,
    pub merge_commit: Option<String>,
    pub in_merge_queue: bool,
    pub queue_state: Option<String>,
    pub queue_position: Option<i64>,
    /// Open, out of the queue, and the last queue event a removal: its reason.
    pub ejected_reason: Option<String>,
    /// `judge_checks`; UNKNOWN when they could not be read, `None` when there are none.
    pub checks: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_notes: Option<String>,
    /// Closed without a merge, and its maintainers named the pull request that collected it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub successor: Option<i64>,
}

#[async_trait]
pub trait PrReader: Send + Sync {
    /// A failed call is an error, never "no change"; `None`: no such pull request.
    async fn read(&self, repo: &str, number: i64) -> Got<Option<PrSnapshot>>;
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWait {
    pub id: String,
    pub session_key: String,
    pub repo: String,
    pub pr_number: i64,
    pub until: String,
    pub expires_at: String,
    /// `open`, `matched`, `expired` or `cancelled`.
    pub state: String,
    pub wake_text: Option<String>,
    /// `none`, `pending`, `delivered` or `dropped`.
    pub wake_state: String,
    pub last_seen: Option<String>,
}

fn to_wait(row: &Row) -> topics_server_core::rusqlite::Result<PrWait> {
    Ok(PrWait {
        id: row.get("id")?,
        session_key: row.get("session_key")?,
        repo: row.get("repo")?,
        pr_number: row.get("pr_number")?,
        until: row.get("until_event")?,
        expires_at: row.get("expires_at")?,
        state: row.get("state")?,
        wake_text: row.get("wake_text")?,
        wake_state: row.get("wake_state")?,
        last_seen: row.get("last_seen")?,
    })
}

#[derive(Debug)]
pub enum PrWaitError {
    /// The request is wrong: the words go back to who asked.
    Refused(String),
    Db(DbError),
}

impl std::fmt::Display for PrWaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PrWaitError::Refused(why) => f.write_str(why),
            PrWaitError::Db(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for PrWaitError {}

impl From<DbError> for PrWaitError {
    fn from(e: DbError) -> Self {
        PrWaitError::Db(e)
    }
}

/// One line, at most `max` long: what came from GitHub goes into a chat message.
fn flat(text: &str, max: usize) -> String {
    let spaced: String = text.chars().map(|c| if c < ' ' || matches!(c, '\u{7f}' | '\u{2028}' | '\u{2029}') { ' ' } else { c }).collect();
    js::cut(js::trim(&spaced), max)
}

fn describe(s: &PrSnapshot) -> String {
    let queue = if s.in_merge_queue {
        let place = s.queue_position.map(|n| format!(", position {n}")).unwrap_or_default();
        format!("in the merge queue ({}{place})", s.queue_state.as_deref().unwrap_or("state unknown"))
    } else if let Some(reason) = &s.ejected_reason {
        let reason = flat(reason, 80);
        format!("thrown out of the merge queue ({})", if reason.is_empty() { "no reason given" } else { &reason })
    } else {
        "not in the merge queue".into()
    };
    let filled = |text: &Option<String>| text.clone().filter(|t| !t.is_empty());
    let merge = filled(&s.merge_commit).map(|c| format!(", merge commit {}", js::cut(&c, 12))).unwrap_or_default();
    let notes = filled(&s.check_notes).map(|n| format!("; {n}")).unwrap_or_default();
    format!("{}, {queue}{merge}, checks {}{notes}", s.state, s.checks.as_deref().unwrap_or("none"))
}

/// The outcome when the event happened, `None` while the wait goes on. A merged
/// or closed pull request ends every wait.
pub fn outcome_of(until: &str, s: &PrSnapshot) -> Option<String> {
    match (s.state.as_str(), until) {
        ("MERGED", _) => Some("merged".into()),
        ("CLOSED", _) => Some("closed without merging".into()),
        (_, "dequeued") => (!s.in_merge_queue && s.ejected_reason.is_some()).then(|| "dequeued".into()),
        (_, "checks_done") => s.checks.as_deref().filter(|c| !matches!(*c, "" | "PENDING" | "EXPECTED" | "UNKNOWN")).map(|c| format!("checks done ({c})")),
        _ => None,
    }
}

pub struct NewPrWait {
    pub session_key: String,
    pub repo: String,
    /// As the caller sent it: a fraction is refused.
    pub pr_number: f64,
    pub until: String,
    pub expires_at: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Swept {
    pub matched: u32,
    pub expired: u32,
    pub delivered: u32,
}

/// The chats' close verdicts (`server/close-state/service.ts`).
pub trait NamedPulls: Send + Sync {
    /// The pull requests a chat names with no open wait of their own: looked at
    /// on a slower beat, nobody is woken.
    fn watched(&self) -> Vec<(String, i64)>;
    /// A pull request seen merged or closed, whoever asked.
    fn ended(&self, repo: &str, number: i64, state: &str);
}

pub struct PrWaits {
    db: Db,
    named: std::sync::OnceLock<Arc<dyn NamedPulls>>,
    round: std::sync::atomic::AtomicUsize,
    read: Arc<dyn PrReader>,
    chats: Arc<dyn Chats>,
    /// Hears the id of every wait that changed.
    on_changed: Arc<dyn Fn(&str) + Send + Sync>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// The chat wakes on their way, until the turn each one opened ends.
    delivering: Arc<Mutex<std::collections::HashSet<String>>>,
}

/// One chat wake still to be run, true when its turn was delivered.
type Delivery = std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, DbError>> + Send>>;

/// Takes a wait off the ones under way however its wake ends.
struct UnderWay(Arc<Mutex<std::collections::HashSet<String>>>, String);

impl Drop for UnderWay {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.1);
    }
}

fn is_repo(text: &str) -> bool {
    let part = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
    text.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name))
}

fn waits(db: &Connection, filter: &str) -> topics_server_core::rusqlite::Result<Vec<PrWait>> {
    db.prepare(&format!("SELECT * FROM pr_waits WHERE {filter}"))?.query_map([], to_wait)?.collect()
}

impl PrWaits {
    pub fn new(db: Db, read: Arc<dyn PrReader>, chats: Arc<dyn Chats>, on_changed: Arc<dyn Fn(&str) + Send + Sync>) -> Self {
        Self::at(db, read, chats, on_changed, Arc::new(now_ms))
    }

    /// With a clock of the caller's.
    pub fn at(db: Db, read: Arc<dyn PrReader>, chats: Arc<dyn Chats>, on_changed: Arc<dyn Fn(&str) + Send + Sync>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { db, named: Default::default(), round: Default::default(), read, chats, on_changed, now, timer: Mutex::new(None), delivering: Default::default() }
    }

    /// Once: whoever keeps the close verdicts comes up after the waits.
    pub fn name_pulls(&self, named: Arc<dyn NamedPulls>) {
        let _ = self.named.set(named);
    }

    /// The verdicts read and write the database: off the async threads.
    async fn ask_named<T: Send + 'static>(&self, ask: impl FnOnce(&dyn NamedPulls) -> T + Send + 'static) -> Option<T> {
        let named = self.named.get()?.clone();
        tokio::task::spawn_blocking(move || ask(&*named)).await.map_err(|e| eprintln!("[pr-wait] end listener failed: {e}")).ok()
    }

    async fn report_end(&self, repo: &str, number: i64, seen: &PrSnapshot) {
        if matches!(seen.state.as_str(), "MERGED" | "CLOSED") {
            let (repo, state) = (repo.to_string(), seen.state.clone());
            self.ask_named(move |n| n.ended(&repo, number, &state)).await;
        }
    }

    async fn look_at_named(&self) {
        for (repo, number) in self.ask_named(|n| n.watched()).await.unwrap_or_default() {
            if let Ok(Some(seen)) = self.read.read(&repo, number).await {
                self.report_end(&repo, number, &seen).await;
            }
        }
    }

    pub async fn get(&self, id: &str) -> Result<Option<PrWait>, DbError> {
        let id = id.to_string();
        self.db.read(move |db| db.query_row("SELECT * FROM pr_waits WHERE id = ?", [id], to_wait).optional()).await
    }

    pub async fn create(&self, input: NewPrWait) -> Result<PrWait, PrWaitError> {
        let refuse = |why: String| Err(PrWaitError::Refused(why));
        if !is_repo(&input.repo) {
            return refuse("'repo' must be owner/name".into());
        }
        if !(input.pr_number.is_finite() && input.pr_number.fract() == 0.0 && input.pr_number > 0.0) {
            return refuse("'number' must be a positive integer".into());
        }
        if !PR_UNTIL.contains(&input.until.as_str()) {
            return refuse(format!("'until' must be one of {}", PR_UNTIL.join(", ")));
        }
        let now = (self.now)();
        let Some(deadline) = js::date_parse(&input.expires_at) else { return refuse("a deadline is required (a valid time)".into()) };
        if deadline <= now {
            return refuse("the deadline is already past".into());
        }
        if deadline - now > MAX_WAIT_MS {
            return refuse("the deadline is at most 30 days away".into());
        }
        self.merge_twins().await?;
        let wait = PrWait {
            id: uuid::Uuid::new_v4().to_string(),
            session_key: input.session_key,
            repo: input.repo,
            pr_number: input.pr_number as i64,
            until: input.until,
            expires_at: iso_time(deadline),
            state: "open".into(),
            wake_text: None,
            wake_state: "none".into(),
            last_seen: None,
        };
        // Asked again (a chat re-declares its wait after a restart or a new turn): the open
        // one takes the new deadline, so the chat reads one wait and gets one wake.
        let wait = self
            .db
            .write(move |db| {
                let sql = "UPDATE pr_waits SET expires_at = ? WHERE id = (SELECT id FROM pr_waits WHERE state = 'open' AND session_key = ? AND repo = ? COLLATE NOCASE AND pr_number = ? AND until_event = ?) RETURNING *";
                if let Some(renewed) = db.query_row(sql, params![wait.expires_at, wait.session_key, wait.repo, wait.pr_number, wait.until], to_wait).optional()? {
                    return Ok(renewed);
                }
                let sql = "INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?,?,?,?,?,?,?)";
                db.execute(sql, params![wait.id, wait.session_key, wait.repo, wait.pr_number, wait.until, wait.expires_at, iso_time(now)])?;
                Ok(wait)
            })
            .await?;
        (self.on_changed)(&wait.id);
        Ok(wait)
    }

    /// Open rows of one chat on one event of one pull request become the oldest
    /// of them, with the longest deadline: rows written before `create` renewed,
    /// or moved in by a hand-over, would otherwise wake the chat once each.
    async fn merge_twins(&self) -> Result<(), DbError> {
        let changed = self
            .db
            .write(|db| {
                let mut kept: HashMap<(String, String, i64, String), PrWait> = HashMap::new();
                let mut changed = Vec::new();
                for w in waits(db, "state = 'open' ORDER BY created_at, id")? {
                    let first = match kept.entry((w.session_key.clone(), w.repo.to_lowercase(), w.pr_number, w.until.clone())) {
                        Vacant(slot) => {
                            slot.insert(w);
                            continue;
                        }
                        Occupied(slot) => slot.into_mut(),
                    };
                    if w.expires_at > first.expires_at {
                        db.execute("UPDATE pr_waits SET expires_at = ? WHERE id = ?", [&w.expires_at, &first.id])?;
                        first.expires_at = w.expires_at;
                        changed.push(first.id.clone());
                    }
                    db.execute("UPDATE pr_waits SET state = 'cancelled' WHERE id = ?", [&w.id])?;
                    changed.push(w.id);
                }
                Ok(changed)
            })
            .await?;
        changed.iter().for_each(|id| (self.on_changed)(id));
        Ok(())
    }

    /// An open wait, or a fired one whose message is not in the chat yet: neither wakes anybody.
    pub async fn cancel(&self, id: &str) -> Result<bool, DbError> {
        let of = id.to_string();
        let mut changed = self.db.write(move |db| db.execute("UPDATE pr_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'", [of])).await? > 0;
        if !changed {
            if let Some(fired) = self.get(id).await?.filter(|w| w.wake_state == "pending") {
                let (session, of) = (fired.session_key, id.to_string());
                if !self.db.read(move |db| wake_stored(db, &session, &of)).await? {
                    let of = id.to_string();
                    let sql = "UPDATE pr_waits SET wake_state = 'dropped' WHERE id = ? AND wake_state = 'pending'";
                    changed = self.db.write(move |db| db.execute(sql, [of])).await? > 0;
                }
            }
        }
        if changed {
            (self.on_changed)(id);
        }
        Ok(changed)
    }

    async fn close(&self, id: &str, state: &'static str, text: String) -> Result<(), DbError> {
        let of = id.to_string();
        let sql = "UPDATE pr_waits SET state = ?, wake_text = ?, wake_state = 'pending' WHERE id = ? AND state = 'open'";
        if self.db.write(move |db| db.execute(sql, params![state, text, of])).await? > 0 {
            (self.on_changed)(id);
        }
        Ok(())
    }

    /// One round: every open wait looked at, the ones that ended closed, the
    /// wakes owed delivered.
    pub async fn sweep(&self) -> Result<Swept, DbError> {
        let (mut out, owed) = self.round_of_waits().await?;
        for delivery in owed {
            out.delivered += u32::from(delivery.await?);
        }
        Ok(out)
    }

    /// The round without the chat turns: those come back for the caller to run.
    async fn round_of_waits(&self) -> Result<(Swept, Vec<Delivery>), DbError> {
        let mut out = Swept::default();
        let mut owed = Vec::new();
        self.merge_twins().await?;
        for listed in self.db.read(|db| waits(db, "state = 'open'")).await? {
            // Read again at its turn: a look at GitHub takes seconds, and a hand-over may have given the wait to another chat.
            let Some(w) = self.get(&listed.id).await?.filter(|w| w.state == "open") else { continue };
            if !self.chats.is_open(&w.session_key).await {
                self.cancel(&w.id).await?;
                continue;
            }
            let pull = format!("{}#{}", w.repo, w.pr_number);
            let mut last = w.last_seen.clone();
            if let Ok(Some(seen)) = self.read.read(&w.repo, w.pr_number).await {
                self.report_end(&w.repo, w.pr_number, &seen).await;
                let (id, words) = (w.id.clone(), describe(&seen));
                last = Some(words.clone());
                self.db.write(move |db| db.execute("UPDATE pr_waits SET last_seen = ? WHERE id = ?", [words, id])).await?;
                if let Some(outcome) = outcome_of(&w.until, &seen) {
                    let text = format!("Pull request {pull}: {outcome} (wait {}). Last state: {}. You decide what to do now.", w.id, describe(&seen));
                    self.close(&w.id, "matched", text).await?;
                    out.matched += 1;
                    continue;
                }
            }
            if js::date_parse(&w.expires_at).is_some_and(|at| at <= (self.now)()) {
                let last = last.as_deref().unwrap_or("never read");
                let text = format!(
                    "The wait for pull request {pull} ({}) reached its deadline without the event (wait {}). Last state seen: {last}. You decide what to do now.",
                    w.until, w.id
                );
                self.close(&w.id, "expired", text).await?;
                out.expired += 1;
            }
        }
        if self.round.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % WATCH_EVERY == 0 {
            self.look_at_named().await;
        }
        for listed in self.db.read(|db| waits(db, "wake_state = 'pending'")).await? {
            let Some(w) = self.get(&listed.id).await? else { continue };
            owed.extend(self.deliver(w));
        }
        Ok((out, owed))
    }

    /// `None` while an earlier round's turn for this wait is still running.
    fn deliver(&self, w: PrWait) -> Option<Delivery> {
        if !self.delivering.lock().unwrap_or_else(|p| p.into_inner()).insert(w.id.clone()) {
            return None;
        }
        let under_way = UnderWay(self.delivering.clone(), w.id.clone());
        let (db, chats, on_changed) = (self.db.clone(), self.chats.clone(), self.on_changed.clone());
        Some(Box::pin(async move {
            let _under_way = under_way;
            let verdict = chats.wake(&w.id, &w.session_key, w.wake_text.as_deref()).await.unwrap_or_else(|e| {
                eprintln!("[pr-wait] wake of {} failed: {e}", w.id);
                Wake::Retry
            });
            let state = match verdict {
                Wake::Retry => return Ok(false),
                Wake::Done => "delivered",
                Wake::Gone => "dropped",
            };
            let id = w.id.clone();
            db.write(move |db| db.execute("UPDATE pr_waits SET wake_state = ? WHERE id = ? AND wake_state = 'pending'", [state, &id])).await?;
            on_changed(&w.id);
            Ok(verdict == Wake::Done)
        }))
    }

    /// A round every 30 seconds, never two at once.
    pub fn start(self: &Arc<Self>) {
        let mut timer = self.timer.lock().unwrap_or_else(|p| p.into_inner());
        if timer.is_some() {
            return;
        }
        let waits = Arc::downgrade(self);
        *timer = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(BEAT_MS)).await;
                let Some(waits) = waits.upgrade() else { return };
                // A long turn holds neither the next round nor the wakes of other chats.
                match waits.round_of_waits().await {
                    Ok((_, owed)) => {
                        for delivery in owed {
                            tokio::spawn(async move {
                                if let Err(e) = delivery.await {
                                    eprintln!("[pr-wait] marking a wake failed: {e}");
                                }
                            });
                        }
                    }
                    Err(e) => eprintln!("[pr-wait] round failed: {e}"),
                }
            }
        }));
    }

    pub fn stop(&self) {
        if let Some(timer) = self.timer.lock().unwrap_or_else(|p| p.into_inner()).take() {
            timer.abort();
        }
    }
}

impl Drop for PrWaits {
    fn drop(&mut self) {
        self.stop();
    }
}

const QUERY: &str = "query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){state mergeCommit{oid} mergeQueueEntry{state position} comments(last:10){nodes{body authorAssociation}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} timelineItems(last:10,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename ... on RemovedFromMergeQueueEvent{reason}}}}}}";

/// The newest comment of a maintainer that names where a closed pull request went.
fn successor_of(pr: &Value) -> Option<i64> {
    static COLLECTED_INTO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:superseded by|replaced by|included in|folded into|collected in(?:to)?|inside|dentro)\s+#(\d+)").expect("static pattern") // allow-italian: the word the maintainers write
    });
    pr["comments"]["nodes"].as_array()?.iter().rev().find_map(|comment| {
        // Anyone can comment on a public repository.
        if !matches!(comment["authorAssociation"].as_str(), Some("OWNER" | "MEMBER" | "COLLABORATOR")) {
            return None;
        }
        COLLECTED_INTO.captures(comment["body"].as_str()?)?[1].parse().ok()
    })
}

/// The production reader: one GraphQL call; the checks are read one by one only
/// when the rollup cannot be trusted.
pub struct GhPrReader {
    pub spawn: Arc<dyn Spawn>,
    pub cwd: String,
}

impl GhPrReader {
    async fn judge(&self, rollup: &str, repo: &str, number: i64) -> ChecksVerdict {
        match read_head_checks(repo, number, &*self.spawn, &self.cwd).await {
            Ok(head) => judge_checks(rollup, &head, |name| flat(name, 80)),
            // A failed second read never hides a merge or a removal from the queue.
            Err(e) => ChecksVerdict { checks: Some("UNKNOWN".into()), notes: format!("checks unreadable: {}", flat(&e, 200)) },
        }
    }
}

#[async_trait]
impl PrReader for GhPrReader {
    async fn read(&self, repo: &str, number: i64) -> Got<Option<PrSnapshot>> {
        let mut parts = repo.split('/');
        let (owner, name) = (parts.next().unwrap_or("undefined"), parts.next().unwrap_or("undefined"));
        let query = argv(&["gh", "api", "graphql", "-f", &format!("query={QUERY}"), "-f", &format!("o={owner}"), "-f", &format!("n={name}"), "-F", &format!("num={number}")]);
        let r = self.spawn.run(&query, &self.cwd, CALL_TIMEOUT_MS).await;
        if r.code != 0 {
            let said = if r.err.is_empty() { &r.out } else { &r.err };
            return Err(format!("gh api graphql exited {}: {}", r.code, js::cut(js::trim(said), 300)));
        }
        let answer: Value = serde_json::from_str(&r.out).map_err(|e| format!("gh api graphql: unreadable answer ({e})"))?;
        // `null.data` throws in Bun: the whole answer being `null` is unreadable.
        if answer.is_null() {
            return Err("gh api graphql: unreadable answer (null)".into());
        }
        let pr = &answer["data"]["repository"]["pullRequest"];
        if pr.is_null() {
            return Ok(None);
        }
        let text = |v: &Value| v.as_str().map(str::to_string);
        // Any other word counts as open. Clippy reads this as `unwrap_or`, which would let it through.
        #[allow(clippy::manual_unwrap_or)]
        let state = match pr["state"].as_str() {
            Some(state @ ("MERGED" | "CLOSED")) => state,
            _ => "OPEN",
        };
        let open = state == "OPEN";
        let entry = &pr["mergeQueueEntry"];
        let queued = open && !entry.is_null();
        let last = pr["timelineItems"]["nodes"].as_array().and_then(|nodes| nodes.last());
        let ejected = last.filter(|e| open && !queued && e["__typename"] == "RemovedFromMergeQueueEvent");
        let rollup = text(&pr["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"]);
        let (checks, check_notes) = match rollup.as_deref() {
            Some(red) if matches!(red, "FAILURE" | "ERROR") || (!matches!(red, "" | "SUCCESS") && !open) => {
                let judged = self.judge(red, repo, number).await;
                (judged.checks, Some(judged.notes))
            }
            _ => (rollup, None),
        };
        Ok(Some(PrSnapshot {
            state: state.into(),
            merge_commit: text(&pr["mergeCommit"]["oid"]),
            in_merge_queue: queued,
            queue_state: text(&entry["state"]),
            queue_position: entry["position"].as_f64().map(|n| n as i64),
            ejected_reason: ejected.map(|e| text(&e["reason"]).unwrap_or_default()),
            checks,
            check_notes,
            successor: if state == "CLOSED" { successor_of(pr) } else { None },
        }))
    }
}
