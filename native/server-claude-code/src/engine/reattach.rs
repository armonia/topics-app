//! A turn that outlived a restart in the daemon: probe it, adopt it, keep
//! hearing it.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::sync::{oneshot, watch};

use super::process::killed_cause;
use super::send::Hold;
use super::steer::Steering;
use super::{aborted, emit, now, Inner, Rec, State, TurnState};
use crate::api::{AbortReason, AttachResult, Error, Reattach, SessionInfo, Sink};
use crate::provider::row_turn::row_turn;
use crate::turn::background_work::closed_work;
use crate::turn::persistent_process::{background_alive, date_replay};

fn outcome_of(found: &Result<AttachResult, Error>) -> Option<(bool, bool)> {
    found.as_ref().ok().map(|s| (s.missing, s.alive))
}

impl Inner {
    /// The reason a resync found nothing to re-attach, daemon side included.
    async fn why_no_resync(&self, key: &str, pooled: bool) -> String {
        if pooled {
            return "its process has exited".into();
        }
        let daemon = match self.deps.broker.peek_sessions().await {
            Ok(sessions) => match sessions.iter().find(|s| s.id == key).filter(|s| s.alive) {
                Some(info) => format!(
                    "the daemon holds a live child for it (pid {}, {} byte(s)) that no process of ours drives: no turn handler to deliver it to",
                    info.pid, info.end_offset
                ),
                None => "the daemon holds no live child for it either".into(),
            },
            Err(err) => format!("the daemon did not answer ({err})"),
        };
        format!("no process of ours holds the session; {daemon}")
    }

    /// `resyncStream`: re-attach a live turn from the last byte folded.
    pub(super) async fn resync_stream(self: &Arc<Self>, key: &str, attempts: Option<u32>) -> bool {
        if !self.use_bridge {
            return false;
        }
        enum Next {
            Gone(bool),
            Early,
            Join(watch::Receiver<Option<bool>>),
            Run(Hold, watch::Sender<Option<bool>>),
        }
        let next = {
            let mut st = self.lock();
            match st.pool.get(key).copied() {
                Some(id) if st.recs.get(&id).is_some_and(|r| r.pp.alive) => {
                    let (early, running) = st.recs.get(&id).map_or((true, None), |r| (r.pp.attach_pending || r.pp.replay_mute, r.pp.resyncing.clone()));
                    if early {
                        Next::Early
                    } else if let Some(running) = running {
                        Next::Join(running)
                    } else {
                        let (tx, rx) = watch::channel(None);
                        match self.hold(&mut st, id) {
                            Some(held) => {
                                if let Some(rec) = st.recs.get_mut(&id) {
                                    rec.pp.resyncing = Some(rx);
                                }
                                Next::Run(held, tx)
                            }
                            None => Next::Gone(true),
                        }
                    }
                }
                found => Next::Gone(found.is_some()),
            }
        };
        match next {
            Next::Gone(pooled) => {
                eprintln!("[claude-code] Stream resync for {key}: nothing to re-attach, {}", self.why_no_resync(key, pooled).await);
                false
            }
            Next::Early => {
                eprintln!("[claude-code] Stream resync for {key}: its first attach (a spawn's, or a re-adoption's scan) has not landed yet, so there is no offset to re-attach from");
                false
            }
            Next::Join(mut running) => running.wait_for(Option::is_some).await.is_ok_and(|v| *v == Some(true)),
            Next::Run(held, done) => {
                let ok = self.resync_now(key, held.id, attempts).await;
                self.with(held.id, |_, rec| rec.pp.resyncing = None);
                let _ = done.send(Some(ok));
                ok
            }
        }
    }

    async fn resync_now(self: &Arc<Self>, key: &str, id: u64, attempts: Option<u32>) -> bool {
        // Read before the attach: its replay moves the cursor.
        let Some((from, live_again)) = self.with(id, |_, rec| (rec.pp.consumed_offset, rec.pp.reattach_live)) else { return false };
        let broker = &self.deps.broker;
        let mut live_from = None;
        let found = if live_again {
            broker.attach_live(key, attempts).await.map(|(res, at)| {
                live_from = Some(at);
                res
            })
        } else {
            broker.attach_from(key, from, attempts).await
        };
        let res = match found {
            Ok(res) => res,
            Err(err) => {
                eprintln!("[claude-code] Stream resync failed for {key}: {err}");
                return false;
            }
        };
        if let Some(at) = live_from {
            self.with(id, |_, rec| {
                rec.pp.reattach_live = false;
                rec.pp.consumed_offset = rec.pp.consumed_offset.max(at);
            });
        }
        // A live daemon that does not have the session proves the child died.
        if res.missing || !res.alive {
            self.with(id, |st, rec| {
                // Only two known pids that differ say the daemon changed.
                let changed = matches!((rec.pp.daemon_pid, self.deps.broker.daemon_pid()), (Some(a), Some(b)) if a != b);
                let cause = if res.missing && changed { "broker-died" } else { "process-died" };
                eprintln!("[claude-code] Stream resync for {key}: the broker no longer has a live child — finalizing the turn as died ({cause})");
                self.finalize_dead(st, rec, cause);
            });
            return false;
        }
        match live_from {
            Some(at) => println!("[claude-code] Stream resync for {key}: attached live at offset {at}, past the history a scan cut short left"),
            None => println!(
                "[claude-code] Stream resync for {key}: re-attached from offset {from}, recovered {} byte(s)",
                res.end_offset.saturating_sub(from)
            ),
        }
        true
    }

    /// `probeStreamLag`: one round. Acts on the second sighting of a gap.
    pub(super) async fn probe_stream_lag(self: &Arc<Self>) {
        let live: Vec<(String, u64)> = {
            let mut st = self.lock();
            if !self.use_bridge || st.lag_probing {
                return;
            }
            let live: Vec<(String, u64)> = st
                .pool
                .iter()
                .filter(|(_, id)| {
                    st.recs.get(id).is_some_and(|r| {
                        r.pp.alive && !r.pp.attach_pending && r.pp.stopped_exit.is_none() && !r.pp.replay_mute && !r.pp.replay_silent
                    })
                })
                .map(|(k, id)| (k.clone(), *id))
                .collect();
            if live.is_empty() {
                return;
            }
            st.lag_probing = true;
            live
        };
        self.lag_round(live).await;
        self.lock().lag_probing = false;
    }

    async fn lag_round(self: &Arc<Self>, live: Vec<(String, u64)>) {
        let sessions: Vec<SessionInfo> = match self.deps.broker.peek_sessions().await {
            Ok(sessions) => sessions,
            Err(err) => {
                let mut st = self.lock();
                if now() - st.lag_warned_at > 60_000 {
                    st.lag_warned_at = now();
                    eprintln!("[claude-code] Stream lag probe: the daemon did not answer ({err}), skipping this round");
                }
                return;
            }
        };
        let at = now();
        let retry_ms = self.timing.lag_retry_ms as i64;
        for (key, id) in live {
            let end = sessions.iter().find(|s| s.id == key).map(|s| s.end_offset);
            let again = {
                let mut st = self.lock();
                if st.pool.get(&key) != Some(&id) {
                    continue;
                }
                let Some(pp) = st.recs.get_mut(&id).map(|r| &mut r.pp).filter(|pp| pp.alive && pp.resyncing.is_none()) else { continue };
                let cursor = pp.consumed_offset;
                let Some(end) = end.filter(|end| *end > cursor) else {
                    pp.lag = None;
                    continue;
                };
                let Some(gap) = pp.lag.as_mut().filter(|g| g.from == cursor) else {
                    pp.lag = Some(crate::turn::persistent_process::Lag { from: cursor, seen_at: at, tried_at: None });
                    continue;
                };
                if gap.tried_at.is_some_and(|t| at - t < retry_ms) {
                    continue;
                }
                let retry = gap.tried_at.is_some();
                gap.tried_at = Some(at);
                eprintln!(
                    "[claude-code] Stream behind on {key}: the daemon holds {} byte(s) past offset {cursor} that never reached us ({} ms) — {}",
                    end - cursor,
                    at - gap.seen_at,
                    if retry { "re-attaching again" } else { "re-attaching" }
                );
                true
            };
            // One attempt: a retry drops the socket every turn shares.
            if again && !self.resync_stream(&key, Some(1)).await {
                let st = self.lock();
                if st.pool.get(&key) == Some(&id) && st.recs.get(&id).is_some_and(|r| r.pp.alive) {
                    eprintln!(
                        "[claude-code] Stream behind on {key}: the re-attach did not land, next try on this gap in {} s",
                        self.timing.lag_retry_ms / 1000
                    );
                }
            }
        }
    }

    pub(super) async fn has_live_session(&self, key: &str) -> bool {
        if !self.use_bridge {
            return false;
        }
        if self.lock().pooled(key).is_some_and(|r| r.pp.alive) {
            return true;
        }
        self.deps.broker.list().await.is_ok_and(|list| list.iter().any(|s| s.id == key && s.alive))
    }

    // ------------------------------------------------------------ the scan

    /// A muted `attach(0)` that learns the shape of the store's tail.
    async fn scan_store(self: &Arc<Self>, key: &str, id: u64, whole: bool) -> Result<(bool, bool), Error> {
        self.with(id, |_, rec| {
            let pp = &mut rec.pp;
            pp.replay_mute = true;
            pp.replay_tail_open = false;
            pp.replay_tail_init_only = false;
            pp.replay_last_result = None;
            pp.replay_after_last_result_offset = Some(0);
            rec.row_turns = None;
        });
        let broker = &self.deps.broker;
        let found = if whole { broker.attach_whole(key, 0, None).await } else { broker.attach_from(key, 0, None).await };
        self.with(id, |_, rec| match &found {
            // Cut short, the cursor is inside the history: the next re-attach goes live.
            Err(_) => rec.pp.reattach_live = true,
            Ok(scan) => {
                rec.pp.daemon_pid = broker.daemon_pid();
                date_replay(&mut rec.pp, scan.last_data_at, Some(scan.protocol));
            }
        });
        let shape = outcome_of(&found);
        match found {
            Err(err) => Err(err),
            Ok(_) => Ok(shape.unwrap_or((false, false))),
        }
    }

    // ------------------------------------------------------------ parked scans

    fn park_scan(&self, st: &mut State, key: &str, id: u64) {
        self.evict_parked_scan(st, key);
        let (me, owned) = (self.weak(), key.to_owned());
        let ttl = self.timing.parked_scan_ttl_ms;
        let task = self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(ttl)).await;
            let Some(inner) = me.upgrade() else { return };
            let mut st = inner.lock();
            if st.parked.get(&owned).map(|(p, _)| *p) != Some(id) {
                return;
            }
            eprintln!("[claude-code] scan parcheggiato scaduto su {owned}: nessuna riadozione in {ttl}ms — lo smonto");
            inner.evict_parked_scan(&mut st, &owned);
        });
        st.parked.insert(key.to_owned(), (id, task.abort_handle()));
    }

    /// Takes the parked scan out, atomically.
    fn claim_parked_scan(&self, st: &mut State, key: &str) -> Option<u64> {
        let (id, evict) = st.parked.shift_remove(key)?;
        evict.abort();
        Some(id)
    }

    pub(super) fn evict_parked_scan(&self, st: &mut State, key: &str) {
        if let Some(id) = self.claim_parked_scan(st, key) {
            self.teardown_scan(st, key, id);
        }
    }

    /// The session has a new owner: let the scan go without detaching by key.
    pub(super) fn drop_parked_scan(&self, st: &mut State, key: &str) {
        let Some(id) = self.claim_parked_scan(st, key) else { return };
        self.with_locked(st, id, |_, rec| {
            rec.pp.replay_mute = false;
            rec.pp.alive = false;
            self.cleanup_timers(rec);
        });
    }

    fn teardown_scan(&self, st: &mut State, key: &str, id: u64) {
        self.with_locked(st, id, |_, rec| {
            rec.pp.replay_mute = false;
            rec.pp.alive = false;
            self.cleanup_timers(rec);
        });
        self.deps.broker.detach(key);
        self.deps.broker.unregister(key);
    }

    // ------------------------------------------------------------ the probe

    /// Is a turn in flight in this session, according to the broker?
    pub(super) async fn broker_turn_state(self: &Arc<Self>, key: &str, park: bool) -> TurnState {
        // One probe per key at a time.
        let gate = self.lock().probes.entry(key.to_owned()).or_default().clone();
        let _turn = gate.lock().await;
        let state = self.probe_now(key, park).await;
        let mut st = self.lock();
        // Ours and the map's: nobody is waiting behind us.
        if Arc::strong_count(&gate) == 2 {
            st.probes.remove(key);
        }
        state
    }

    async fn probe_now(self: &Arc<Self>, key: &str, park: bool) -> TurnState {
        if !self.use_bridge {
            return TurnState::Unknown;
        }
        let held = {
            let mut st = self.lock();
            if let Some(rec) = st.pooled(key) {
                return if rec.pp.alive && rec.pp.stream_handler.is_some() { TurnState::Open } else { TurnState::Idle };
            }
            // A parked scan is the answer: its tail follows the store live.
            if let Some((id, _)) = st.parked.get(key) {
                if st.recs.get(id).is_some_and(|r| r.pp.replay_tail_open) {
                    return TurnState::Open;
                }
                self.evict_parked_scan(&mut st, key);
                return TurnState::Idle;
            }
            let id = self.adopt_broker_process(&mut st, key);
            match self.hold(&mut st, id) {
                Some(held) => held,
                None => return TurnState::Unknown,
            }
        };
        let id = held.id;
        // Parked, it is the re-adoption's phase 1.
        let scan = self.scan_store(key, id, park).await;
        let mut st = self.lock();
        let (mut keep, mut parked) = (false, false);
        let state = match scan {
            Err(_) => TurnState::Unknown,
            Ok((missing, alive)) if missing || !alive => TurnState::Idle,
            Ok(_) => {
                let (open, work) = st.recs.get(&id).map_or((false, false), |r| (r.pp.replay_tail_open, background_alive(&r.pp, now())));
                if open {
                    parked = park;
                    TurnState::Open
                } else {
                    // No turn, but live background work: the scan becomes the session's process.
                    keep = work && !st.pool.contains_key(key);
                    let silent = if keep {
                        Vec::new()
                    } else {
                        closed_work(st.recs.get(&id).and_then(|r| r.pp.background.as_ref()), "silent")
                    };
                    st.silent_at_probe.insert(key.to_owned(), silent);
                    TurnState::Idle
                }
            }
        };
        if keep {
            st.pool.insert(key.to_owned(), id);
            self.with_locked(&mut st, id, |_, rec| {
                rec.pp.replay_mute = false;
                self.reset_inactivity(rec);
            });
        } else if parked {
            self.park_scan(&mut st, key, id);
        } else {
            self.teardown_scan(&mut st, key, id);
        }
        state
    }

    // ------------------------------------------------------------ reattach

    /// Adopts an in-flight turn that survived a restart.
    pub(super) async fn reattach(self: &Arc<Self>, key: &str, handler: Sink, row_id: Option<String>) -> Reattach {
        let (held, parked) = {
            let mut st = self.lock();
            let existing = st.pool.get(key).copied();
            if st.pooled(key).is_some_and(|r| r.pp.alive && r.pp.stream_handler.is_some()) {
                return Reattach::Live;
            }
            // The entry being replaced is disarmed, not just dropped.
            if let Some(id) = existing {
                self.with_locked(&mut st, id, |_, rec| self.cleanup_timers(rec));
                self.drop_parked_scan(&mut st, key);
            }
            let parked = if existing.is_some() { None } else { self.claim_parked_scan(&mut st, key) };
            let id = parked.unwrap_or_else(|| self.adopt_broker_process(&mut st, key));
            st.pool.insert(key.to_owned(), id);
            if let Some(old) = existing {
                st.collect(old);
            }
            let Some(held) = self.hold(&mut st, id) else { return Reattach::Dead };
            if let Some(rec) = st.recs.get_mut(&id) {
                rec.pp.readopting = true;
            }
            (held, parked.is_some())
        };
        let id = held.id;
        // What the last server wrote on this child's stdin: heard in the replay, taken back at the turn's end.
        let mut carried = Steering::resume(self, key, id);
        let drive = self.reattach_drive(key, id, &handler, parked, row_id.as_deref());
        tokio::pin!(drive);
        let driven = loop {
            tokio::select! {
                biased;
                said = async { carried.as_mut().map(Steering::next).expect("steering").await }, if carried.is_some() => {
                    if let Some(carried) = &mut carried {
                        carried.heard(said);
                    }
                }
                driven = &mut drive => break driven,
            }
        };
        let mut stopped = None;
        // The one net: a failure here must still close the row.
        let outcome = match driven {
            Ok(outcome) => outcome,
            Err(err) => {
                stopped = Some(self.with(id, |_, rec| rec.pp.abort_reason).flatten().unwrap_or(AbortReason::Watchdog));
                self.with(id, |_, rec| self.finalize_failed_reattach(key, rec, &handler, &err));
                Reattach::Dead
            }
        };
        self.with(id, |_, rec| rec.pp.readopting = false);
        if let Some(carried) = carried {
            carried.close(self, id, stopped).await;
        }
        outcome
    }

    async fn reattach_drive(
        self: &Arc<Self>,
        key: &str,
        id: u64,
        handler: &Sink,
        pre_scanned: bool,
        row_id: Option<&str>,
    ) -> Result<Reattach, Error> {
        // Phase 1: scan.
        let (missing, alive) = if pre_scanned {
            (false, self.with(id, |_, rec| rec.pp.alive).unwrap_or(false))
        } else {
            self.scan_store(key, id, true).await?
        };
        let gone = || Error("the session record is gone".into());
        let (own, open, has_result) = self
            .with(id, |_, rec| {
                rec.pp.replay_mute = false;
                let own = row_turn(rec.row_turns.as_ref(), row_id);
                (own, rec.pp.replay_tail_open, rec.pp.replay_last_result.is_some())
            })
            .ok_or_else(gone)?;
        if missing {
            self.with(id, |st, rec| {
                rec.pp.stream_handler = Some(handler.clone());
                self.finalize_dead(st, rec, "process-died");
            });
            return Ok(Reattach::Dead);
        }

        // The row's own turn where its message was marked; else the store's tail.
        let in_flight = match &own {
            Some(turn) => turn.end.is_none(),
            None => open,
        };
        if !in_flight {
            if has_result || own.is_some() {
                // Completed while detached: replayed from its mark.
                self.replay_completed(key, id, handler, own.map(|t| t.from as u64)).await?;
                return Ok(Reattach::Completed);
            }
            return self
                .with(id, |st, rec| {
                    rec.pp.stream_handler = Some(handler.clone());
                    // A live child with nothing to adopt is a normal end, not a death.
                    if alive {
                        self.finalize_idle(rec);
                        return Reattach::Completed;
                    }
                    self.finalize_dead(st, rec, "process-died");
                    Reattach::Dead
                })
                .ok_or_else(gone);
        }

        // Phase 2: only the in-flight turn folds into the handler.
        let (tx, turn_done) = oneshot::channel();
        let from = self
            .with(id, |st, rec| {
                rec.pp.stream_handler = Some(handler.clone());
                rec.pp.replay_silent = true;
                self.note_cli_turn(st, rec, true);
                rec.send_gen += 1;
                rec.pp.pending_send = Some(tx);
                own.map(|t| t.from as u64).or(rec.pp.replay_after_last_result_offset).unwrap_or(0)
            })
            .ok_or_else(gone)?;
        let res = self.rewind(key, id, from).await?;
        let state = self
            .with(id, |st, rec| {
                rec.pp.replay_silent = false;
                rec.pp.rewind_from = None;
                date_replay(&mut rec.pp, res.last_data_at, Some(res.protocol));
                if res.missing {
                    self.finalize_dead(st, rec, "process-died");
                    return Some(Reattach::Dead);
                }
                if rec.pp.stream_handler.is_none() {
                    return Some(Reattach::Completed);
                }
                if !res.alive {
                    self.finalize_dead(st, rec, "process-died");
                    return Some(Reattach::Dead);
                }
                // Questions still waiting for a person are shown again.
                for (tool, entry) in &rec.pp.pending_inputs {
                    emit(handler, "onUserInputRequired", vec![tool.clone().into(), "".into(), entry.schema.clone()]);
                }
                None
            })
            .ok_or_else(gone)?;
        if let Some(state) = state {
            return Ok(state);
        }
        let asking = self.with(id, |_, rec| !rec.pp.pending_inputs.is_empty()).unwrap_or(false);
        turn_done.await.map_err(|_| gone())??;
        Ok(if asking { Reattach::AwaitingInput } else { Reattach::Live })
    }

    async fn replay_completed(self: &Arc<Self>, key: &str, id: u64, handler: &Sink, own_from: Option<u64>) -> Result<(), Error> {
        // The next send waits for the replay, or it would be fed the store's tail.
        let replayed = {
            let mut st = self.lock();
            self.with_locked(&mut st, id, |_, rec| rec.pp.stream_handler = Some(handler.clone()));
            own_from.map(|_| Inner::enqueue(&mut st, key).1)
        };
        let mut result = Ok(());
        if let Some(from) = own_from {
            self.with(id, |_, rec| rec.pp.replay_silent = true);
            match self.rewind(key, id, from).await {
                Ok(res) => {
                    self.with(id, |_, rec| date_replay(&mut rec.pp, res.last_data_at, Some(res.protocol)));
                }
                Err(err) => result = Err(err),
            }
        }
        self.with(id, |st, rec| {
            let ours = rec.pp.stream_handler.as_ref().is_some_and(|h| Arc::ptr_eq(h, handler));
            if result.is_ok() && ours {
                if let Some(last) = rec.pp.replay_last_result.clone() {
                    // The replay did not reach it.
                    self.handle_stream_event(st, rec, &last);
                }
            }
            rec.pp.replay_silent = false;
            self.abandon_rewind(rec);
        });
        drop(replayed);
        result
    }

    /// Attaches below the cursor, naming the rewind until its replay is folded.
    async fn rewind(self: &Arc<Self>, key: &str, id: u64, from: u64) -> Result<AttachResult, Error> {
        let (done, rewinding) = watch::channel(false);
        self.with(id, |_, rec| {
            rec.pp.rewind_from = Some(from);
            rec.rewinding = Some(rewinding);
        });
        let found = self.deps.broker.attach_whole(key, from, None).await;
        self.with(id, |_, rec| rec.rewinding = None);
        let _ = done.send(true);
        found
    }

    fn abandon_rewind(&self, rec: &mut Rec) {
        let mut cursor = crate::ports::engine::Cursor { rewind_from: rec.pp.rewind_from, rewind_lost: rec.rewind_lost, ..Default::default() };
        self.deps.cursor.abandon_rewind(&mut cursor);
        rec.pp.rewind_from = cursor.rewind_from;
        rec.rewind_lost = cursor.rewind_lost;
    }

    /// The re-adoption failed: told through `onError`, which alone restores the row.
    fn finalize_failed_reattach(&self, key: &str, rec: &mut Rec, handler: &Sink, err: &Error) {
        eprintln!("[claude-code] reattach fallito su {key}: {err}");
        rec.pp.replay_mute = false;
        rec.pp.replay_silent = false;
        self.abandon_rewind(rec);
        if let Some(pending) = rec.pp.pending_send.take() {
            let _ = pending.send(Ok(String::new()));
        }
        let sink = rec.pp.stream_handler.clone().unwrap_or_else(|| handler.clone());
        self.release_handler(&mut rec.pp);
        match killed_cause(err) {
            Some(killed) => self.end_killed_turn(&sink, killed),
            None => emit(&sink, "onError", vec![format!("Riadozione del turno non riuscita: {err}").into()]),
        }
    }

    /// Nothing to adopt, the child alive: close the empty bubble.
    fn finalize_idle(&self, rec: &mut Rec) {
        if let Some(pending) = rec.pp.pending_send.take() {
            let _ = pending.send(Ok(String::new()));
        }
        if let Some(sink) = rec.pp.stream_handler.clone() {
            aborted(&sink, json!({ "end": "end_turn", "detail": "reattach: nessun turno in volo nello store" }));
            self.release_handler(&mut rec.pp);
        }
    }

    pub(super) fn finalize_dead(&self, st: &mut State, rec: &mut Rec, cause: &str) {
        rec.pp.alive = false;
        self.note_cli_turn(st, rec, false);
        if let Some(pending) = rec.pp.pending_send.take() {
            let _ = pending.send(Ok(String::new()));
        }
        if let Some(sink) = rec.pp.stream_handler.clone() {
            aborted(&sink, json!({ "end": "error", "cause": cause }));
            self.release_handler(&mut rec.pp);
        }
        self.cleanup_timers(rec);
    }

    /// `resync` of every live session after the broker socket came back.
    pub(super) async fn resync_all(self: Arc<Self>) {
        let live: Vec<String> = {
            let st = self.lock();
            st.pool.iter().filter(|(_, id)| st.recs.get(id).is_some_and(|r| r.pp.alive)).map(|(k, _)| k.clone()).collect()
        };
        if live.is_empty() {
            return;
        }
        eprintln!("[claude-code] Broker socket reconnected — re-attaching {} live session(s)", live.len());
        // One at a time: one socket carries every replay.
        for key in live {
            self.resync_stream(&key, None).await;
        }
    }

}
