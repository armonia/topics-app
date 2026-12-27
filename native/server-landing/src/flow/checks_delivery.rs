//! `tasks-checks-delivery.ts`: the pre-review checks gate and the delivery rounds
//! that outlive their request.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::js;

use super::land::Hand;
use super::words::*;
use super::{head, lock, text, Flow};
use crate::auto_merge::RealignOutcome;
use crate::github::same_red_redelivery::{same_red_gate, settle_same_red, CheckRow, SameRed};
use crate::ports::flow::*;
use crate::records::pending::{
    bump_pending_delivery_round, forget_pending_delivery, load_pending_deliveries,
    save_pending_delivery, PendingDelivery,
};

/// How many times a boot restarts the SAME round before saying so instead.
const MAX_DELIVERY_ROUNDS: i64 = 3;
/// More waits on the pull request CI after a round with no verdict for a cause that passes.
const CI_REMEASURES: usize = 3;

/// How many pre-review check runs may execute at once, from `TOPICS_CHECKS_LANES`
/// (`forced`) or the machine.
pub fn checks_lanes(forced: Option<&str>, cores: usize) -> usize {
    let forced = forced
        .and_then(|f| f.trim().parse::<f64>().ok())
        .filter(|f| f.is_finite() && *f >= 1.0);
    match forced {
        Some(f) => f.floor() as usize,
        None if cores >= 12 => 2,
        None => 1,
    }
}

type StillRunning = Arc<dyn Fn(&str) -> bool + Send + Sync>;
type Checkout = Arc<dyn Fn(Option<&str>) -> Option<CheckoutRef> + Send + Sync>;

/// What the router remembers of the deliveries under way.
#[derive(Default)]
pub struct Delivery {
    pending: HashMap<String, (String, Map<String, Value>)>,
    /// The commit the round in flight measures, after the realign.
    round_commit: HashMap<String, Option<String>>,
    /// The deliveries a previous process was in the middle of, by commit.
    restored: HashMap<String, Option<String>>,
    wait_since: HashMap<String, i64>,
    /// Other gates a delivery can be waiting on, besides the checks gate.
    extra_gates: Vec<StillRunning>,
}

/// One call of `runChecksGate`.
pub struct LegRequest {
    pub task_id: String,
    pub project_id: String,
    pub leg_ms: u64,
    /// A throwaway checkout instead of the card's worktree (the node meter).
    pub checkout: Option<Checkout>,
    pub fresh: bool,
}

impl LegRequest {
    pub fn new(task_id: &str, project_id: &str, leg_ms: u64) -> Self {
        Self {
            task_id: task_id.to_owned(),
            project_id: project_id.to_owned(),
            leg_ms,
            checkout: None,
            fresh: false,
        }
    }
}

/// `decodeURIComponent`: `None` where it throws (a `%` without two hex digits, or
/// bytes that are no UTF-8).
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = |i: usize| bytes.get(i).and_then(|b| char::from(*b).to_digit(16));
            out.push(u8::try_from(hex(at + 1)? * 16 + hex(at + 2)?).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The session a coordinator's PATCH speaks for.
fn coordinator_of(pathname: &str) -> Option<&str> {
    let (session, _) = pathname
        .strip_prefix("/api/orchestrator-sessions/")?
        .split_once('/')?;
    (!session.is_empty()).then_some(session)
}

/// Everything a run of the gate carries into its own thread.
struct Round {
    task: String,
    project: String,
    at: CheckoutRef,
    checks: Vec<ReviewCheck>,
    local: Vec<ReviewCheck>,
    ci: Vec<ReviewCheck>,
    touched: Option<ReviewCheck>,
    same_delivery: bool,
    queue: crate::ports::QueueMode,
    /// What this delivery owes the card's red, when the CI of its commit decides.
    same_red: Option<SameRed>,
}

impl Flow {
    pub fn register_delivery_gate(&self, is_running: StillRunning) {
        lock(&self.delivery).extra_gates.push(is_running);
    }

    fn delivery_still_running(&self, task_id: &str) -> bool {
        if self.ports.gate.is_running(task_id) {
            return true;
        }
        let others = lock(&self.delivery).extra_gates.clone();
        others.iter().any(|is_running| is_running(task_id))
    }

    fn with_store<T: Default>(
        &self,
        work: impl Fn(&topics_server_core::rusqlite::Connection) -> T,
    ) -> T {
        let mut out = T::default();
        self.ports.store.with(&mut |db| out = work(db));
        out
    }

    /// The same for a write.
    fn change_store<T: Default>(
        &self,
        work: impl Fn(&topics_server_core::rusqlite::Connection) -> T,
    ) -> T {
        let mut out = T::default();
        self.ports.store.write(&mut |db| out = work(db));
        out
    }

    /// A delivery answered 202: remembered here and in `pending_deliveries`, so
    /// that it outlives the process.
    pub fn remember_delivery(&self, task_id: &str, pathname: &str, body: Map<String, Value>) {
        let commit = {
            let mut delivery = lock(&self.delivery);
            delivery
                .pending
                .insert(task_id.to_owned(), (pathname.to_owned(), body.clone()));
            // The commit of THIS round, never of the last one measured.
            delivery.round_commit.get(task_id).cloned().flatten()
        };
        let entry = PendingDelivery {
            task_id: task_id.to_owned(),
            pathname: pathname.to_owned(),
            body,
            commit,
        };
        self.change_store(|db| save_pending_delivery(db, &entry));
    }

    pub fn forget_delivery_memo(&self, task_id: &str) {
        {
            let mut delivery = lock(&self.delivery);
            delivery.pending.remove(task_id);
            delivery.round_commit.remove(task_id);
        }
        self.change_store(|db| forget_pending_delivery(db, task_id));
    }

    /// One line in the running tool call of the agent's stream while a leg waits.
    pub fn tell_chat_about_checks_wait(
        &self,
        session_key: &str,
        topic_id: Option<&str>,
        task_id: &str,
        project_id: &str,
        task: Option<&Value>,
    ) {
        let now = js::now_ms();
        let since = *lock(&self.delivery)
            .wait_since
            .entry(task_id.to_owned())
            .or_insert(now);
        let Some(call) = self.ports.host.running_tool_call(session_key) else {
            return;
        };
        let Ok(settings) = self.ports.cards.board_settings(project_id) else {
            return;
        };
        let progress: Option<Progress> = task
            .and_then(|t| t.get("checksProgress"))
            .and_then(|p| serde_json::from_value(p.clone()).ok());
        let total = progress
            .as_ref()
            .map_or(settings.review_checks.len(), |p| p.total);
        let partial = self.ports.checks.format_wait(
            progress.as_ref(),
            total,
            &settings.review_checks,
            now - since,
        );
        let mut message = Map::new();
        message.insert("type".into(), "stream:tool_update".into());
        message.insert("sessionKey".into(), session_key.into());
        let topic = topic_id.filter(|t| !t.is_empty());
        if let Some(topic) = topic_id {
            message.insert("topicId".into(), topic.into());
        }
        message.insert("toolCallId".into(), call.into());
        message.insert("partialResult".into(), partial.into());
        match topic {
            Some(topic) => self
                .ports
                .host
                .broadcast_topic(topic, Value::Object(message)),
            None => self.ports.host.broadcast(Value::Object(message)),
        }
    }

    /// The leg answered: the next wait starts its own clock (`checksWaitSince.delete`).
    pub fn clear_checks_wait(&self, task_id: &str) {
        lock(&self.delivery).wait_since.remove(task_id);
    }

    /// A delivery whose client gave up still lands its verdict: the remembered
    /// PATCH is sent again once nothing is running.
    pub fn settle_delivery(self: &Arc<Self>, task_id: &str) {
        self.settle_later(task_id, 0);
    }

    fn settle_later(self: &Arc<Self>, task_id: &str, attempt: u32) {
        if !lock(&self.delivery).pending.contains_key(task_id) {
            return;
        }
        let (flow, task) = (self.clone(), task_id.to_owned());
        let delay = Duration::from_millis(if attempt == 0 { 0 } else { 250 });
        self.ports.host.after(
            delay,
            Box::new(move || {
                if flow.delivery_still_running(&task) {
                    if attempt < 20 {
                        flow.settle_later(&task, attempt + 1);
                    }
                    return;
                }
                // The map entry goes, the row stays.
                let pending = lock(&flow.delivery).pending.remove(&task);
                if let Some((pathname, body)) = pending {
                    flow.reissue_delivery(&task, &pathname, body, "client andato");
                    // allow-italian: line of the server log
                }
            }),
        );
    }

    /// The remembered PATCH, back through the router's own front door, with a
    /// short leg: nobody waits for this answer.
    pub fn reissue_delivery(
        &self,
        task_id: &str,
        pathname: &str,
        mut body: Map<String, Value>,
        why: &str,
    ) {
        let mut headers = vec![("Content-Type", "application/json".to_owned())];
        // The coordinator must prove who it is here too.
        if let Some(raw) = coordinator_of(pathname) {
            // Bun throws on a session it cannot decode, and nothing is sent.
            let Some(session) = percent_decode(raw) else {
                return;
            };
            headers.push((
                "x-topics-session-token",
                self.ports.router.session_token(&session),
            ));
        }
        body.insert("legMs".into(), 1_000.into());
        let (router, host) = (self.ports.router.clone(), self.ports.host.clone());
        let (pathname, task, why) = (pathname.to_owned(), head(task_id, 8), why.to_owned());
        let card = task_id.to_owned();
        self.ports.host.spawn(Box::new(move || {
            match router.patch(&card, &pathname, &Value::Object(body), &headers) {
                Ok(status) => {
                    let status =
                        status.map_or_else(|| "nessuna risposta".to_owned(), |s| s.to_string()); // allow-italian: line of the server log
                    host.log(&format!(
                        "[Tasks] consegna di {task} completata dal server ({why}): HTTP {status}"
                    )); // allow-italian: line of the server log
                }
                Err(error) => host.log(&format!(
                    "[Tasks] consegna di {task}: il PATCH riemesso dal server è fallito: {error}"
                )), // allow-italian: line of the server log
            }
        }));
    }

    /// The round is not restarted a fourth time: the card is told, once.
    pub fn give_up_on_delivery(&self, task_id: &str, rounds: i64) {
        self.change_store(|db| forget_pending_delivery(db, task_id));
        self.log(&format!("[Tasks] consegna di {}: {rounds} giri di check ripartiti da zero senza verdetto, il giro non riparte", head(task_id, 8))); // allow-italian: line of the server log
        if self.task(task_id, None).is_none() {
            return;
        }
        let note = format!("I check di questa consegna sono ripartiti da zero {rounds} volte senza arrivare a un verdetto: ogni riavvio del server taglia il giro (i comandi locali durano minuti, le righe CI aspettano la pull request) e ricominciarlo non ha misurato niente. Il giro non riparte piu' da solo: serve un commit nuovo da consegnare, oppure una persona che guardi perche' questo giro non arriva in fondo."); // allow-italian: note on the card
        if self.note(task_id, Some("comment"), &note).is_ok() {
            if let Some(task) = self.task(task_id, None) {
                self.updated_frame(text(&task, "projectId").unwrap_or(""), &task);
            }
        }
    }

    /// Only a card still `in_progress` can get a delivery back.
    pub fn still_delivering(&self, task_id: &str) -> bool {
        self.task(task_id, None)
            .is_some_and(|t| text(&t, "status") == Some("in_progress"))
    }

    /// The local rows this card ran green on `commit`, when its round got as far
    /// as waiting on the pull request CI.
    fn local_rows_awaiting_ci(
        &self,
        task_id: &str,
        commit: &str,
        local: &[ReviewCheck],
    ) -> Option<Vec<CheckRun>> {
        let task = self.task(task_id, None)?;
        if text(&task, "checksCommit") != Some(commit)
            || matches!(text(&task, "checksState"), Some("pass" | "fail"))
        {
            return None;
        }
        let rows: Vec<CheckRun> = task
            .get("checks")?
            .as_array()?
            .iter()
            .map(|r| serde_json::from_value(r.clone()).ok())
            .collect::<Option<_>>()?;
        if rows.is_empty()
            || rows
                .iter()
                .any(|r| self.ports.thread_rules.is_ci_evidence(&r.cmd) || !r.ok)
        {
            return None;
        }
        local
            .iter()
            .map(|c| rows.iter().find(|r| r.cmd == c.cmd).cloned())
            .collect()
    }

    /// Was this delivery, on this commit, waiting only on GitHub?
    fn awaiting_ci_on(&self, task_id: &str, commit: &str) -> bool {
        let Some(task) = self.task(task_id, None) else {
            return false;
        };
        let Ok(settings) = self
            .ports
            .cards
            .board_settings(text(&task, "projectId").unwrap_or(""))
        else {
            return false;
        };
        let is_ci = |c: &ReviewCheck| self.ports.thread_rules.is_ci_evidence(&c.cmd);
        if !settings.review_checks.iter().any(is_ci) {
            return false;
        }
        let local: Vec<ReviewCheck> = settings
            .review_checks
            .iter()
            .filter(|c| !is_ci(c))
            .cloned()
            .collect();
        self.local_rows_awaiting_ci(task_id, commit, &local)
            .is_some()
    }

    fn dropped(&self, task_id: &str, line: &str) {
        self.change_store(|db| forget_pending_delivery(db, task_id));
        self.log(&format!("[Tasks] consegna di {} dimenticata{line}: la card non è più in lavorazione, nessun check lanciato", head(task_id, 8)));
        // allow-italian: line of the server log
    }

    /// At boot: the deliveries the previous process was still waiting on, each
    /// sent again once, only for a card that is still delivering.
    pub fn resume_pending_deliveries(self: &Arc<Self>) {
        let entries = self.with_store(load_pending_deliveries);
        for entry in entries {
            if !self.still_delivering(&entry.task_id) {
                self.dropped(&entry.task_id, " al boot"); // allow-italian: line of the server log
                continue;
            }
            // Counted before it restarts, but a round that was only waiting on GitHub costs nothing.
            // Same for a board with no commands, whose whole round is that wait.
            let wait_only = entry
                .commit
                .as_deref()
                .is_some_and(|c| !c.is_empty() && self.awaiting_ci_on(&entry.task_id, c))
                || self.with_store(|db| {
                    db.query_row(
                        "SELECT review_wait_key LIKE 'pr:%' FROM tasks WHERE id = ?1",
                        [&entry.task_id],
                        |r| r.get::<_, Option<bool>>(0),
                    )
                    .ok()
                    .flatten()
                        == Some(true)
                });
            let round = if wait_only {
                0
            } else {
                self.change_store(|db| bump_pending_delivery_round(db, &entry.task_id))
            };
            if round > MAX_DELIVERY_ROUNDS {
                self.give_up_on_delivery(&entry.task_id, round);
                continue;
            }
            {
                let mut delivery = lock(&self.delivery);
                delivery
                    .restored
                    .insert(entry.task_id.clone(), entry.commit.clone());
                delivery.pending.insert(
                    entry.task_id.clone(),
                    (entry.pathname.clone(), entry.body.clone()),
                );
            }
            let flow = self.clone();
            self.ports.host.after(
                Duration::ZERO,
                Box::new(move || {
                    // Asked again at the moment of the action.
                    if !flow.still_delivering(&entry.task_id) {
                        {
                            let mut delivery = lock(&flow.delivery);
                            delivery.pending.remove(&entry.task_id);
                            delivery.restored.remove(&entry.task_id);
                        }
                        flow.dropped(&entry.task_id, "");
                        return;
                    }
                    if lock(&flow.delivery)
                        .pending
                        .remove(&entry.task_id)
                        .is_none()
                    {
                        return;
                    }
                    let how = match entry.commit.as_deref().filter(|c| !c.is_empty()) {
                        Some(commit) if wait_only => format!("riprende l'attesa della CI sullo stesso commit ({}), senza rifare i comandi locali", head(commit, 7)), // allow-italian: line of the server log
                        Some(commit) => format!("i check ripartono sullo stesso commit ({}), nessun riallineamento in più", head(commit, 7)), // allow-italian: line of the server log
                        None => "i check ripartono con un riallineamento su main: il giro tagliato non era arrivato a farlo".to_owned(), // allow-italian: line of the server log
                    };
                    flow.log(&format!(
                        "[Tasks] consegna di {} ripresa dopo il riavvio: {how}",
                        head(&entry.task_id, 8)
                    )); // allow-italian: line of the server log
                    flow.reissue_delivery(
                        &entry.task_id,
                        &entry.pathname,
                        entry.body.clone(),
                        "riavvio del server",
                    ); // allow-italian: line of the server log
                }),
            );
        }
    }

    pub fn checks_running(&self) -> usize {
        self.ports.gate.running_count()
    }

    /// A delivery is on its way for this card, with or without a turn open on it.
    pub fn is_delivering(&self, task_id: &str) -> bool {
        self.delivery_still_running(task_id) || lock(&self.delivery).pending.contains_key(task_id)
    }

    pub fn cancel_checks(&self, task_id: &str) -> bool {
        {
            let mut delivery = lock(&self.delivery);
            delivery.round_commit.remove(task_id);
            delivery.pending.remove(task_id);
        }
        self.ports.gate.cancel(task_id)
    }

    /// The pre-review gate, one leg of it. `None` when it does not apply.
    pub fn run_checks_gate(self: &Arc<Self>, request: &LegRequest) -> Option<ChecksLeg> {
        let (task_id, project_id) = (request.task_id.as_str(), request.project_id.as_str());
        if request.fresh {
            self.ports.gate.forget(task_id);
        }
        let checkout = |target: Option<&str>| -> Option<CheckoutRef> {
            match &request.checkout {
                Some(checkout) => checkout(target),
                None => self
                    .ports
                    .host
                    .task_checkout(task_id)
                    .and_then(Result::ok)
                    .flatten(),
            }
        };
        // No checkout door at all: the gate does not apply.
        if request.checkout.is_none() && !self.ports.host.sees_checkouts() {
            return None;
        }
        let checks = self
            .ports
            .cards
            .board_settings(project_id)
            .ok()?
            .review_checks;
        if checks.is_empty() {
            return None;
        }
        // A server on its way out starts no round: the leg is held, then answered as interrupted.
        if self.ports.checks.stopping() {
            std::thread::sleep(Duration::from_millis(request.leg_ms));
            return Some(ChecksLeg::Interrupted(None));
        }
        let before = checkout(None);
        // A planted branch with no worktree: the node meter's own call does it all.
        if request.checkout.is_none() && before.is_none() {
            return None;
        }
        let on = before.as_ref().and_then(|b| b.commit.as_deref());
        // A round restarted for swap or by a restart is the SAME delivery: not realigned again.
        let same_delivery = self.ports.gate.is_running(task_id)
            || self.ports.gate.has_verdict_for(task_id, on)
            || self.ports.checks.swap_interrupted(task_id, on)
            || lock(&self.delivery)
                .restored
                .get(task_id)
                .is_some_and(|r| r.as_deref() == on);
        let mut realigned_commit: Option<String> = None;
        let queue = self.ports.host.queue_mode(task_id);
        // The checks measure the tree that lands.
        if !same_delivery && !self.ports.checks.queue_skips_realign(queue) {
            if let Some(answer) = self.ports.host.realign_for_checks(task_id) {
                match self.after_realign(task_id, project_id, answer) {
                    Ok(commit) => realigned_commit = commit,
                    Err(comment) => {
                        return Some(ChecksLeg::Verdict(ChecksVerdict { ok: false, comment }))
                    }
                }
            }
        }
        let at = checkout(realigned_commit.as_deref())?;
        lock(&self.delivery)
            .round_commit
            .insert(task_id.to_owned(), at.commit.clone());
        // Same red as the card has, no commit of its own since: refused before any command.
        let hand = Hand {
            cards: self.ports.cards.as_ref(),
            host: self.ports.host.as_ref(),
        };
        let rows_of = |card: &crate::ports::Card| -> Vec<CheckRow> {
            let rows = card
                .0
                .get("checks")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            rows.iter()
                .map(|r| CheckRow {
                    ok: r.get("ok") == Some(&Value::Bool(true)),
                    ci_evidence: self
                        .ports
                        .thread_rules
                        .is_ci_evidence(text(r, "cmd").unwrap_or("")),
                    tail: super::owned(r, "tail"),
                })
                .collect()
        };
        let same_red = same_red_gate(
            &hand,
            task_id,
            project_id,
            at.commit.as_deref(),
            rows_of,
            |since| self.ports.host.commits_since(&at.cwd, since),
        );
        if let Some(refused) = same_red.as_ref().filter(|s| !s.awaits_ci) {
            lock(&self.delivery).round_commit.remove(task_id);
            return Some(ChecksLeg::Verdict(ChecksVerdict {
                ok: false,
                comment: refused.refusal.clone(),
            }));
        }
        let mut round = self.round_of(task_id, project_id, at, checks, same_delivery, queue);
        round.same_red = same_red;
        let commit = round.at.commit.clone();
        let flow = self.clone();
        let run: GateRun = Box::new(move |lane| {
            flow.measure(&round, lane).inspect_err(|interrupt| {
                // Interrupted for swap: nothing else would restart the round.
                if *interrupt == Interrupt::Swap {
                    let (again, task) = (flow.clone(), round.task.clone());
                    flow.ports.host.after(
                        Duration::ZERO,
                        Box::new(move || again.settle_delivery(&task)),
                    );
                }
            })
        });
        Some(
            self.ports
                .gate
                .leg(task_id, commit.as_deref(), request.leg_ms, run),
        )
    }

    /// What the realign did: `Ok` the commit to measure, `Err` the verdict it already is.
    fn after_realign(
        &self,
        task_id: &str,
        project_id: &str,
        answer: Result<RealignOutcome, String>,
    ) -> Result<Option<String>, String> {
        let outcome = answer.unwrap_or_else(|error| RealignOutcome::Blocked {
            reason: format!("riallineamento fallito: {error}"), // allow-italian: note on the card
            files: None,
            unmeasured: false,
            kept: false,
        });
        match outcome {
            RealignOutcome::Done { note, commit } => {
                if let Some(note) = note.filter(|n| !n.is_empty()) {
                    // A trace, not the gate.
                    let _ = self.note(
                        task_id,
                        Some("service"),
                        &format!("Riallineato su main prima dei check: {note}"),
                    ); // allow-italian: note on the card
                }
                Ok(commit)
            }
            // The gates could not measure the merge: the checks run on the tree as it is.
            RealignOutcome::Blocked {
                unmeasured: true,
                reason,
                ..
            } => {
                let _ = self.note(task_id, Some("service"), &format!("Riallineamento su main non misurato, check partiti sul ramo com'è: {reason}")); // allow-italian: note on the card
                Ok(None)
            }
            RealignOutcome::Blocked { reason, kept, .. } => {
                let comment = if kept {
                    format!("{MERGED_GATE_RED_NOTE}, cancello statico rosso, check non partiti**: {reason}. La fusione con main è già committata nel tuo worktree: non rifarla. Correggi ciò che il cancello boccia, rilancia i cancelli veloci del progetto, committa, poi rimetti in review con update_task(status=\"review\").")
                // allow-italian: wording the agent reads
                } else {
                    format!("{REALIGN_FAILED_NOTE}, check non partiti**: {reason}. Nel worktree rifai la base: `git fetch origin && git rebase origin/main` (su un nodo il `main` locale è vecchio e non mostra il conflitto; mai un merge di main nel ramo), risolvi durante la rebase, `git rebase --continue`, poi rimetti in review con update_task(status=\"review\").")
                    // allow-italian: wording the agent reads
                };
                // The verdict counts more than its record.
                let row = json!({ "name": "realign", "cmd": "git merge origin/main", "ok": false, "code": 1, "ms": 0, "timedOut": false, "tail": reason });
                let record = ChecksRecord {
                    task_id,
                    state: Some("fail"),
                    commit: None,
                    runs: Some(vec![row]),
                    progress: None,
                    ci: None,
                };
                let recorded = self
                    .ports
                    .cards
                    .record_checks(&record)
                    .map(|_| ())
                    .and_then(|()| self.note(task_id, Some("comment"), &comment));
                if recorded.is_ok() {
                    self.publish(project_id, task_id);
                }
                Err(comment)
            }
        }
    }

    fn round_of(
        &self,
        task_id: &str,
        project_id: &str,
        at: CheckoutRef,
        mut checks: Vec<ReviewCheck>,
        same_delivery: bool,
        queue: crate::ports::QueueMode,
    ) -> Round {
        // The fast guards first, the heavy touched tests after whatever CI this board declares.
        let own = self.ports.checks.own_checks(&at.cwd);
        let touched = self
            .ports
            .checks
            .has_touched_tests(&at.cwd)
            .then(|| ReviewCheck {
                name: TOUCHED_TESTS_NAME.into(),
                cmd: TOUCHED_TESTS_CMD.into(),
            });
        if !own.is_empty() {
            let rest: Vec<ReviewCheck> = checks
                .into_iter()
                .filter(|c| !own.iter().any(|o| o.cmd == c.cmd))
                .collect();
            checks = own.into_iter().chain(rest).collect();
        }
        if let Some(touched) = &touched {
            if !checks.iter().any(|c| c.cmd == touched.cmd) {
                checks.push(touched.clone());
            }
        }
        // The CI evidence rows never reach a shell.
        let is_ci = |c: &ReviewCheck| self.ports.thread_rules.is_ci_evidence(&c.cmd);
        let local = checks
            .iter()
            .filter(|c| !is_ci(c) && touched.as_ref().is_none_or(|t| t.cmd != c.cmd))
            .cloned()
            .collect();
        let ci = checks.iter().filter(|c| is_ci(c)).cloned().collect();
        Round {
            task: task_id.to_owned(),
            project: project_id.to_owned(),
            at,
            checks,
            local,
            ci,
            touched,
            same_delivery,
            queue,
            same_red: None,
        }
    }

    /// `throwIfStopping`.
    fn stop_point(&self, lane: &dyn Lane) -> Result<(), Interrupt> {
        if self.ports.checks.stopping() {
            return Err(Interrupt::Shutdown);
        }
        lane.interrupted()
            .map_or(Ok(()), |_| Err(Interrupt::Cancelled))
    }

    fn lamp(&self, round: &Round, done: usize, runs: Option<Vec<CheckRun>>, ci: Option<CiLinks>) {
        let record = ChecksRecord {
            task_id: &round.task,
            state: Some("running"),
            commit: round.at.commit.as_deref(),
            runs: runs.map(|r| rows_json(&r)),
            progress: Some(Progress {
                done,
                total: round.checks.len(),
            }),
            ci,
        };
        // A lamp that fails to write never stops a delivery.
        if let Ok(task) = self.ports.cards.record_checks(&record) {
            self.updated_frame(&round.project, &task);
        }
    }

    /// The rows of the CI evidence; a reader that fails measured nothing.
    fn read_ci(
        &self,
        round: &Round,
        local_rows: &[CheckRun],
        lane: &dyn Lane,
    ) -> Result<Vec<CheckRun>, Interrupt> {
        let unread = |reason: &str, transient: bool| {
            round
                .ci
                .iter()
                .map(|c| self.ports.checks.ci_not_measured(c, reason, transient))
                .collect::<Vec<_>>()
        };
        let Some(commit) = round.at.commit.as_deref().filter(|c| !c.is_empty()) else {
            return Ok(unread("the worktree has no commit", false));
        };
        let ask = CiAsk {
            cwd: &round.at.cwd,
            sha: commit,
            task_id: &round.task,
            checks: &round.ci,
        };
        // The local rows travel with the links: a restart resumes the wait on them.
        let mut on_wait = |links: CiLinks| {
            self.lamp(
                round,
                round.local.len(),
                Some(local_rows.to_vec()),
                Some(links),
            )
        };
        match self.ports.checks.ci_evidence(&ask, lane, &mut on_wait) {
            None => Ok(unread("no CI evidence reader on this server", false)),
            Some(Err(CiFailure::Interrupted(interrupt))) => Err(interrupt),
            Some(Err(CiFailure::Error(error))) => Ok(unread(
                &format!("the CI evidence reader failed: {error}"),
                true,
            )),
            Some(Ok(rows)) => Ok(rows
                .into_iter()
                .map(|row| match round.ci.iter().find(|c| c.cmd == row.cmd) {
                    // A row of another head is not measured, and read again.
                    Some(check) => self.ports.checks.ci_row_of_this_head(row, check, commit),
                    None => row,
                })
                .collect()),
        }
    }

    fn measure(
        self: &Arc<Self>,
        round: &Round,
        lane: &dyn Lane,
    ) -> Result<ChecksVerdict, Interrupt> {
        let checks = &self.ports.checks;
        let task = round.task.as_str();
        let commit = round.at.commit.as_deref();
        // A round on a new branch ends the pull requests of the earlier rounds now.
        if !round.ci.is_empty() {
            let (port, cwd, id) = (checks.clone(), round.at.cwd.clone(), round.task.clone());
            self.ports
                .host
                .spawn(Box::new(move || port.supersede_earlier_rounds(&cwd, &id)));
        }
        // The same delivery cut while it waited on GitHub resumes the wait.
        let restored = lock(&self.delivery).restored.get(task).cloned().flatten();
        let resumed = commit
            .filter(|c| {
                !c.is_empty()
                    && !round.ci.is_empty()
                    && round.same_delivery
                    && restored.as_deref() == Some(c)
            })
            .and_then(|c| self.local_rows_awaiting_ci(task, c, &round.local));
        self.lamp(round, 0, None, None);
        let mut runs = match resumed {
            Some(rows) => rows,
            None => {
                let batch = LocalRun {
                    checks: &round.local,
                    cwd: &round.at.cwd,
                    task_id: task,
                    commit,
                };
                checks.run(&batch, lane, &mut |i| self.lamp(round, i + 1, None, None))?
            }
        };
        self.stop_point(lane)?;
        if !round.ci.is_empty() && runs.len() == round.local.len() && runs.iter().all(|r| r.ok) {
            // Waiting on GitHub holds no CPU.
            lane.release();
            let local_rows = runs.clone();
            let mut ci_runs = self.read_ci(round, &local_rows, lane)?;
            // A round with no verdict is measured again, not handed back.
            let mut again = 1;
            while again <= CI_REMEASURES && checks.ci_remeasurable(&ci_runs) {
                self.stop_point(lane)?;
                let why = ci_runs
                    .iter()
                    .find(|r| r.transient)
                    .map_or("no verdict", |r| r.tail.split('\n').next().unwrap_or(""));
                self.log(&format!("[checks] {}: CI senza verdetto ({why}), la rimisuro sulla stessa testa ({again}/{CI_REMEASURES})", head(task, 8))); // allow-italian: line of the server log
                ci_runs = self.read_ci(round, &local_rows, lane)?;
                again += 1;
            }
            // One row per declared CI check, whatever the reader answered.
            for check in &round.ci {
                let row = ci_runs.iter().find(|r| r.cmd == check.cmd).cloned();
                runs.push(row.unwrap_or_else(|| {
                    checks.ci_not_measured(
                        check,
                        "the CI evidence reader returned no row for it",
                        false,
                    )
                }));
            }
            self.stop_point(lane)?;
        }
        if let Some(touched) = &round.touched {
            self.touched_tests(round, touched, &mut runs, lane)?;
        }
        let total = round.checks.len();
        let mut ok = runs.len() == total && runs.iter().all(|r| r.ok);
        // Judged by the merge group.
        let delegated = !ok && checks.delegated_to_queue(&runs, total, round.queue);
        ok |= delegated;
        let is_ci = |cmd: &str| self.ports.thread_rules.is_ci_evidence(cmd);
        let owed = settle_same_red(
            round.same_red.as_ref(),
            &runs,
            &checks.verdict_of(&runs, total),
            is_ci,
        );
        ok &= !owed.uncured;
        // A free model's delivery also needs a paid reader of its diff.
        if ok {
            if let Some(passed) =
                checks.gate_free_delivery(task, &round.project, &round.at.cwd, &mut runs)
            {
                ok = passed;
            }
        }
        let comment = format!("{}{}", owed.note, checks.format_comment(&runs, commit));
        let mut summary = format!(
            "{}{}",
            owed.note,
            checks.format_thread_summary(&runs, commit)
        );
        if delegated && !owed.uncured {
            summary.push_str(&format!("\n\n{QUEUE_DELEGATED_NOTE}"));
        }
        self.record_verdict(round, ok, &runs, &summary, owed.kept);
        self.settle_delivery(task);
        Ok(ChecksVerdict { ok, comment })
    }

    /// The outcome counts more than its record.
    fn record_verdict(
        &self,
        round: &Round,
        ok: bool,
        runs: &[CheckRun],
        summary: &str,
        kept: Option<&SameRed>,
    ) {
        let checks = &self.ports.checks;
        let task = round.task.as_str();
        let commit = round.at.commit.as_deref();
        // Three outcomes: a run that timed out measured nothing.
        let state = checks.verdict_of(runs, round.checks.len());
        let record = match kept {
            Some(red) => ChecksRecord {
                task_id: task,
                state: Some("fail"),
                commit: Some(&red.commit),
                runs: Some(red.runs.clone()),
                progress: None,
                ci: None,
            },
            None => ChecksRecord {
                task_id: task,
                state: Some(&state),
                commit,
                runs: Some(rows_json(runs)),
                progress: None,
                ci: None,
            },
        };
        if self.ports.cards.record_checks(&record).is_err() {
            return;
        }
        if let Some(sha) = commit.filter(|c| ok && !c.is_empty()) {
            if runs
                .iter()
                .any(|r| r.ok && self.ports.thread_rules.is_ci_evidence(&r.cmd))
            {
                checks.attach_card_evidence(task, sha, &round.at.cwd);
            }
        }
        checks.forget_delivery(task);
        {
            // Measured: the next leg is a new delivery.
            let mut delivery = lock(&self.delivery);
            delivery.restored.remove(task);
            delivery.round_commit.remove(task);
        }
        if self
            .note(task, Some(if ok { "service" } else { "comment" }), summary)
            .is_ok()
        {
            self.publish(&round.project, task);
        }
    }

    /// The heavy local check waits its turn behind the CI verdict.
    fn touched_tests(
        &self,
        round: &Round,
        touched: &ReviewCheck,
        runs: &mut Vec<CheckRun>,
        lane: &dyn Lane,
    ) -> Result<(), Interrupt> {
        let checks = &self.ports.checks;
        let task = round.task.as_str();
        let commit = round.at.commit.as_deref();
        let prior_ok =
            runs.len() >= round.local.len() && runs.iter().take(round.local.len()).all(|r| r.ok);
        let ci_rows: Vec<&CheckRun> = runs
            .iter()
            .filter(|r| round.ci.iter().any(|c| c.cmd == r.cmd))
            .collect();
        let ci_ok = round.ci.is_empty()
            || (ci_rows.len() == round.ci.len() && ci_rows.iter().all(|r| r.ok));
        let row = |ok: bool, code: i64, not_measured: bool, tail: String| CheckRun {
            name: touched.name.clone(),
            cmd: touched.cmd.clone(),
            ok,
            code: Some(code),
            not_measured,
            tail,
            ..CheckRun::default()
        };
        if !prior_ok || !ci_ok {
            // A NOT MEASURED row, not a missing one: the round stays whole.
            let why = if prior_ok {
                "CI has no green verdict"
            } else {
                "an earlier local check is not green"
            };
            runs.push(row(
                false,
                NOT_MEASURED_EXIT,
                true,
                format!("skipped: {why}"),
            ));
            return Ok(());
        }
        let exhausted = !round.ci.is_empty()
            && checks.interruption_count(task, commit) >= SWAP_INTERRUPTS_PER_DELIVERY;
        // Two swap interruptions and a green CI: its verdict is taken, but for a diff the CI never runs.
        if exhausted && !checks.is_mac_only_diff(&round.at.cwd) {
            runs.push(row(true, 0, false, format!("macOS: non misurato, swap. Interrotto {SWAP_INTERRUPTS_PER_DELIVERY} volte dallo swap su questo commit: verdetto preso dalla CI."))); // allow-italian: row on the card
            let note = format!("**macOS: non misurato, swap.** `{}` interrotto {SWAP_INTERRUPTS_PER_DELIVERY} volte dallo swap su questo commit: il verdetto arriva dalla CI, non da questa macchina.", touched.name); // allow-italian: note on the card
                                                                                                                                                                                                                       // A note missed does not stop the verdict.
            let _ = self.note(task, Some("comment"), &note);
            return Ok(());
        }
        let only = std::slice::from_ref(touched);
        let batch = LocalRun {
            checks: only,
            cwd: &round.at.cwd,
            task_id: task,
            commit,
        };
        let done = round.checks.len().saturating_sub(1);
        let ran = checks.run(&batch, lane, &mut |_| self.lamp(round, done, None, None))?;
        runs.extend(ran.into_iter().take(1));
        self.stop_point(lane)
    }
}

fn rows_json(rows: &[CheckRun]) -> Vec<Value> {
    rows.iter()
        .map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
        .collect()
}

#[cfg(test)]
mod decode_tests {
    use super::percent_decode;

    #[test]
    fn decodes_what_javascript_decodes_and_refuses_what_it_throws_on() {
        assert_eq!(
            percent_decode("topic%3Aab%c3%a8").as_deref(),
            Some("topic:abè")
        );
        for bad in ["%", "a%2", "%zz", "%ff", "%c3"] {
            assert_eq!(percent_decode(bad), None, "{bad}");
        }
    }
}
