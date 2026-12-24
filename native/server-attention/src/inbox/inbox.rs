//! `server/mail/inbox/inbox.ts`: the receiving round, one mailbox at a time,
//! under a lease kept in SQLite; bells of `watch` bring a round forward.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::Value;
use topics_server_core::{Db, DbError};

use super::abort::Abort;
use super::contract::{AdapterError, ListAdapter, ListRequest, LIST_LIMIT, LIST_TIMEOUT_MS};
use super::js::{date_parse, stringify};
use super::mailboxes::{is_own_address, is_readable, Mailbox};
use super::store::{self, CommitRound};
use crate::ports::inbox::{BoxFuture, InboxHooks};

pub const CADENCE_MS: i64 = 60_000;
pub const FAST_CADENCE_MS: i64 = 15_000;
pub const FAST_WINDOW_MS: i64 = 30 * 60_000;
pub const STALE_AFTER_MS: i64 = 10 * 60_000;
pub const FAILURES_BEFORE_ALERT: i64 = 3;
/// Longer than the longest round: two list calls, each with its limit and grace.
const LEASE_TTL_MS: i64 = 2 * (LIST_TIMEOUT_MS as i64 + 5_000) + 20_000;
const BEAT_MS: u64 = 5_000;
pub const RESTART_MIN_MS: u64 = 1_000;
pub const RESTART_MAX_MS: u64 = 5 * 60_000;
const HEALTHY_RUN_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq)]
pub struct InboxAlert {
    pub subject: String,
    pub scope: String,
    pub title: String,
    pub body: String,
}

/// What the round needs from whoever builds it.
pub trait InboxWorld: Send + Sync {
    /// Read at every round: the person edits the list while the app runs.
    fn mailboxes(&self) -> Vec<Mailbox>;
    fn adapter_for(&self, mailbox: &Mailbox) -> Arc<dyn ListAdapter>;
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    /// The `watch` of a mailbox; `None`: no watcher is ever started.
    fn watch(&self, _mailbox: Mailbox, _on_bell: Box<dyn FnMut() + Send>, _abort: Abort) -> Option<BoxFuture<'static, Result<(), AdapterError>>> {
        None
    }
    fn can_watch(&self) -> bool {
        false
    }
    fn alert(&self, alert: InboxAlert);
    fn hooks(&self) -> Option<Arc<dyn InboxHooks>> {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoundOutcome {
    Read,
    Failed,
    NotDue,
    Busy,
    Skipped,
}

#[derive(Default)]
struct State {
    more: HashSet<String>,
    /// Bells: at most one early round in flight per mailbox, and one queued.
    early: HashMap<String, bool>,
    watchers: HashMap<String, (Abort, String)>,
    timer: Option<Abort>,
}

struct Inner {
    db: Db,
    world: Arc<dyn InboxWorld>,
    owner: String,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct Inbox(Arc<Inner>);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Inbox {
    /// `owner`: who holds the lease, one per server process.
    pub fn new(db: Db, world: Arc<dyn InboxWorld>, owner: Option<String>) -> Self {
        let owner = owner.unwrap_or_else(|| {
            let mut random = [0u8; 4];
            let _ = getrandom::fill(&mut random);
            format!("inbox-{}-{:08x}", std::process::id(), u32::from_le_bytes(random))
        });
        Self(Arc::new(Inner { db, world, owner, state: Mutex::default() }))
    }

    fn interval_for(&self, mailbox: &Mailbox) -> i64 {
        let expiry = self.0.world.hooks().and_then(|h| h.next_wait_expiry(&mailbox.name));
        match expiry {
            Some(expiry) if expiry - self.0.world.now_ms() <= FAST_WINDOW_MS => FAST_CADENCE_MS,
            _ => CADENCE_MS,
        }
    }

    async fn state_of(&self, name: &str) -> Result<store::InboxState, DbError> {
        let name = name.to_string();
        self.0.db.read(move |c| store::read_state(c, &name)).await
    }

    async fn is_due(&self, mailbox: &Mailbox) -> Result<bool, DbError> {
        if lock(&self.0.state).more.contains(&mailbox.name) {
            return Ok(true);
        }
        let tried = self.state_of(&mailbox.name).await?.last_try_at;
        Ok(match tried.filter(|t| !t.is_empty()) {
            None => true,
            Some(tried) => date_parse(&tried).is_some_and(|t| self.0.world.now_ms() - t >= self.interval_for(mailbox)),
        })
    }

    async fn run_round(&self, mailbox: &Mailbox) -> Result<bool, String> {
        let said = |e: DbError| e.to_string();
        let state = self.state_of(&mailbox.name).await.map_err(said)?;
        let since_ms = self.0.world.now_ms() - (mailbox.window_hours * 3_600_000.0) as i64;
        let adapter = self.0.world.adapter_for(mailbox);
        let mut response = adapter.list(ListRequest { cursor: state.cursor.clone(), since_ms, limit: LIST_LIMIT }).await.map_err(|e| e.0)?;
        // A cursor the provider forgot is never read as "from now": the window is read again.
        if response.expired {
            response = adapter.list(ListRequest { cursor: None, since_ms, limit: LIST_LIMIT }).await.map_err(|e| e.0)?;
        }
        if response.expired {
            return Err("the adapter still reports an expired cursor with no cursor".into());
        }
        let cursor = response.cursor.clone().or(state.cursor);
        let (now_ms, owner, mailbox, hooks, messages) = (self.0.world.now_ms(), self.0.owner.clone(), mailbox.clone(), self.0.world.hooks(), response.messages);
        self.0
            .db
            .write(move |c| {
                let round = CommitRound { mailbox: &mailbox.name, messages: &messages, cursor: cursor.as_deref(), now_ms, lease_owner: Some(&owner) };
                let as_value = serde_json::to_value(&mailbox).unwrap_or(Value::Null);
                Ok(store::commit_round(c, &round, &|from| is_own_address(&mailbox, from), &|db, fresh| match &hooks {
                    Some(hooks) => {
                        let fresh: Vec<Value> = fresh.iter().filter_map(|m| serde_json::to_value(m).ok()).collect();
                        hooks.on_stored(db, &as_value, &fresh)
                    }
                    None => Ok(()),
                }))
            })
            .await
            .map_err(said)??;
        Ok(response.more)
    }

    /// One round of one mailbox. A failure is written on the mailbox's state; the
    /// error is only for a database that cannot be reached.
    pub async fn read_mailbox(&self, mailbox: &Mailbox, force: bool) -> Result<RoundOutcome, DbError> {
        if !is_readable(mailbox) {
            return Ok(RoundOutcome::Skipped);
        }
        if !force && !self.is_due(mailbox).await? {
            return Ok(RoundOutcome::NotDue);
        }
        let (name, owner, now_ms) = (mailbox.name.clone(), self.0.owner.clone(), self.0.world.now_ms());
        if !self.0.db.write(move |c| store::take_lease(c, &name, &owner, now_ms, LEASE_TTL_MS)).await? {
            return Ok(RoundOutcome::Busy);
        }
        let outcome = match self.run_round(mailbox).await {
            Ok(more) => {
                let mut state = lock(&self.0.state);
                if more {
                    state.more.insert(mailbox.name.clone());
                } else {
                    state.more.remove(&mailbox.name);
                }
                RoundOutcome::Read
            }
            Err(message) => {
                lock(&self.0.state).more.remove(&mailbox.name);
                let (name, now_ms) = (mailbox.name.clone(), self.0.world.now_ms());
                self.0.db.write(move |c| store::record_failure(c, &name, &message, now_ms)).await?;
                RoundOutcome::Failed
            }
        };
        let (name, owner) = (mailbox.name.clone(), self.0.owner.clone());
        self.0.db.write(move |c| store::release_lease(c, &name, &owner)).await?;
        Ok(outcome)
    }

    async fn check_health(&self, mailbox: &Mailbox) -> Result<(), DbError> {
        let state = self.state_of(&mailbox.name).await?;
        let name = &mailbox.name;
        let subject = format!("mail:{name}");
        if state.failures >= FAILURES_BEFORE_ALERT {
            self.0.world.alert(InboxAlert {
                subject: subject.clone(),
                scope: format!("mail-inbox:{name}:failing"),
                title: format!("Mail \"{name}\" cannot be read"),
                body: format!("{} reads in a row failed: {}.", state.failures, state.last_error.as_deref().unwrap_or("no detail")),
            });
        }
        let waiting = self.0.world.hooks().map_or(0, |h| h.open_waits(name));
        if let Some(ok_at) = state.last_ok_at.as_deref().filter(|_| waiting > 0) {
            if date_parse(ok_at).is_some_and(|t| self.0.world.now_ms() - t > STALE_AFTER_MS) {
                self.0.world.alert(InboxAlert {
                    subject,
                    scope: format!("mail-inbox:{name}:stale"),
                    title: format!("Mail \"{name}\" is not up to date"),
                    body: format!("{waiting} wait(s) are open and the last good read was at {ok_at}."),
                });
            }
        }
        Ok(())
    }

    /// One beat: every readable mailbox that is due, one after the other.
    pub async fn tick(&self) -> Result<BTreeMap<String, RoundOutcome>, DbError> {
        let mut outcomes = BTreeMap::new();
        self.sync_watchers();
        for mailbox in self.0.world.mailboxes() {
            let outcome = self.read_mailbox(&mailbox, false).await?;
            outcomes.insert(mailbox.name.clone(), outcome);
            if outcome != RoundOutcome::Skipped {
                self.check_health(&mailbox).await?;
            }
        }
        Ok(outcomes)
    }

    /// Brings a mailbox's round forward, as a bell does.
    pub async fn ring(&self, mailbox: &Mailbox) {
        let (name, now_ms) = (mailbox.name.clone(), self.0.world.now_ms());
        if let Err(error) = self.0.db.write(move |c| store::record_bell(c, &name, now_ms)).await {
            eprintln!("[mail] bell not recorded: {error}");
        }
        {
            let mut state = lock(&self.0.state);
            if let Some(queued) = state.early.get_mut(&mailbox.name) {
                *queued = true;
                return;
            }
            state.early.insert(mailbox.name.clone(), false);
        }
        loop {
            lock(&self.0.state).early.insert(mailbox.name.clone(), false);
            let current = self.0.world.mailboxes().into_iter().find(|m| m.name == mailbox.name).unwrap_or_else(|| mailbox.clone());
            match self.read_mailbox(&current, true).await {
                // Another server holds the round: it reads what the bell announced.
                Ok(RoundOutcome::Busy) => break,
                Ok(_) => {}
                Err(error) => {
                    eprintln!("[mail] early round failed: {error}");
                    break;
                }
            }
            if !lock(&self.0.state).early.get(&mailbox.name).copied().unwrap_or(false) {
                break;
            }
        }
        lock(&self.0.state).early.remove(&mailbox.name);
    }

    async fn supervise(self, mailbox: Mailbox, abort: Abort) {
        let mut wait = RESTART_MIN_MS;
        while !abort.aborted() {
            let started = topics_server_core::js::now_ms();
            let (inbox, rung) = (self.clone(), mailbox.clone());
            let on_bell = Box::new(move || {
                let (inbox, rung) = (inbox.clone(), rung.clone());
                tokio::spawn(async move { inbox.ring(&rung).await });
            });
            if let Some(watch) = self.0.world.watch(mailbox.clone(), on_bell, abort.clone()) {
                if let Err(error) = watch.await {
                    eprintln!("[mail] watch of {} failed: {error}", mailbox.name);
                }
            }
            if abort.aborted() {
                return;
            }
            if topics_server_core::js::now_ms() - started >= HEALTHY_RUN_MS {
                wait = RESTART_MIN_MS;
            }
            self.wait_before_restart(wait, &abort).await;
            wait = (wait * 2).min(RESTART_MAX_MS);
        }
    }

    async fn wait_before_restart(&self, ms: u64, abort: &Abort) {
        abort.sleep(ms).await;
    }

    /// Starts a watcher for every readable mailbox that can, stops the others.
    pub fn sync_watchers(&self) {
        if !self.0.world.can_watch() {
            return;
        }
        let wanted: Vec<(Mailbox, String)> = self
            .0
            .world
            .mailboxes()
            .into_iter()
            .filter(|m| is_readable(m) && m.adapter.as_ref().is_some_and(|a| a.can_watch))
            .map(|m| {
                let argv = m.adapter.as_ref().and_then(|a| serde_json::to_value(a).ok()).map(|v| stringify(&v)).unwrap_or_default();
                (m, argv)
            })
            .collect();
        let mut state = lock(&self.0.state);
        state.watchers.retain(|name, (abort, argv)| {
            let keep = wanted.iter().any(|(m, a)| m.name == *name && a == argv);
            if !keep {
                abort.abort();
            }
            keep
        });
        for (mailbox, argv) in wanted {
            if state.watchers.contains_key(&mailbox.name) {
                continue;
            }
            let abort = Abort::default();
            state.watchers.insert(mailbox.name.clone(), (abort.clone(), argv));
            tokio::spawn(self.clone().supervise(mailbox, abort));
        }
    }

    pub fn start(&self) {
        let stop = {
            let mut state = lock(&self.0.state);
            if state.timer.is_some() {
                return;
            }
            state.timer.insert(Abort::default()).clone()
        };
        let inbox = self.clone();
        // One task: a beat never overlaps itself.
        tokio::spawn(async move {
            loop {
                stop.sleep(BEAT_MS).await;
                if stop.aborted() {
                    return;
                }
                if let Err(error) = inbox.tick().await {
                    eprintln!("[mail] inbox beat failed: {error}");
                }
            }
        });
    }

    pub fn stop(&self) {
        let mut state = lock(&self.0.state);
        if let Some(timer) = state.timer.take() {
            timer.abort();
        }
        for (_, (abort, _)) in state.watchers.drain() {
            abort.abort();
        }
    }
}
