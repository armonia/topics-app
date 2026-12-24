//! What holds back a planned restart (`server/lib/quiescence.ts`). The texts a
//! person reads are Bun's, word for word.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use crate::pty_activity::js_trim;

/// Where each open turn is counted from.
#[derive(Debug, Clone, Default)]
pub struct QuiescenceSources {
    pub cards: i64,
    pub stream_keys: Vec<String>,
    pub broker_open_keys: Vec<String>,
    /// Chats parked on a question; a caller that must not be held by them leaves it empty.
    pub ask_open_keys: Vec<String>,
}

/// `has_reattach`: the provider can re-adopt a turn. `reattach_enabled`: the
/// answer of its switch, `None` when it has none.
pub fn provider_survives_restart(has_reattach: bool, reattach_enabled: Option<bool>) -> bool {
    has_reattach && reattach_enabled.unwrap_or(true)
}

/// A chat comes back (the boot resumes it); a card does not.
pub fn turn_survives_restart(provider_reattaches: bool, board_card: bool) -> bool {
    provider_reattaches || !board_card
}

pub fn turn_comes_back(bridge_on: bool, broker_keeps: bool, native_turn: bool, native_detached: bool) -> bool {
    bridge_on && if native_turn { native_detached } else { broker_keeps }
}

/// Zero only when nothing is lost and every streaming turn is found again.
pub fn chat_grace_ms(unrecoverable: i64, every_turn_comes_back: bool, cap_ms: i64) -> i64 {
    if unrecoverable == 0 && every_turn_comes_back {
        0
    } else {
        cap_ms
    }
}

/// Keys of the streams `(session_key, survives_restart)` a restart would lose.
pub fn unadoptable_streams<'a>(streams: impl IntoIterator<Item = (&'a str, bool)>) -> Vec<String> {
    streams.into_iter().filter(|(_, survives)| !survives).map(|(key, _)| key.to_string()).collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct CardTurn {
    pub task_id: String,
    pub session_key: String,
}

#[derive(Debug, Default, PartialEq)]
pub struct CardTurns {
    pub holding: Vec<CardTurn>,
    pub waiting: Vec<CardTurn>,
}

/// A card turn only waiting on our own checks holds nothing; a doubt holds.
pub fn card_turns_holding_reload(turns: impl IntoIterator<Item = CardTurn>, only_waiting: impl Fn(&str) -> Result<bool, String>) -> CardTurns {
    let mut out = CardTurns::default();
    for turn in turns {
        match only_waiting(&turn.task_id) {
            Ok(true) => out.waiting.push(turn),
            _ => out.holding.push(turn),
        }
    }
    out
}

/// The registered streams whose row is still open; a row that cannot be read counts.
pub fn unfinished_streams<T>(streams: impl IntoIterator<Item = T>, message_id: impl Fn(&T) -> &str, turn_finished: impl Fn(&str) -> Result<bool, String>) -> Vec<T> {
    streams.into_iter().filter(|s| !matches!(turn_finished(message_id(s)), Ok(true))).collect()
}

#[derive(Debug, PartialEq)]
pub struct SplitTurns<T> {
    pub working: Vec<T>,
    pub on_person: Vec<T>,
}

/// Working turns apart from the ones only waiting for a person; a doubt means working.
pub fn split_on_person<T>(turns: impl IntoIterator<Item = T>, key_of: impl Fn(&T) -> &str, waits_for_person: impl Fn(&str) -> Result<bool, String>) -> SplitTurns<T> {
    let mut out = SplitTurns { working: Vec::new(), on_person: Vec::new() };
    for turn in turns {
        match waits_for_person(key_of(&turn)) {
            Ok(true) => out.on_person.push(turn),
            _ => out.working.push(turn),
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Proceed,
    Wait,
    Expired,
    Defer,
}

impl Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Verdict::Proceed => "procedi",
            Verdict::Wait => "aspetta",
            Verdict::Expired => "scaduto",
            Verdict::Defer => "rinvia",
        }
    }
}

/// Work that will not come back is deferred, never cut by a clock.
pub fn quiescence_verdict(busy: Option<&str>, unrecoverable: i64, now_ms: i64, started_at_ms: i64, chat_cap_ms: i64) -> Verdict {
    if busy.is_none_or(str::is_empty) {
        Verdict::Proceed
    } else if unrecoverable > 0 {
        Verdict::Defer
    } else if now_ms.saturating_sub(started_at_ms) < chat_cap_ms {
        Verdict::Wait
    } else {
        Verdict::Expired
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Holders {
    pub cards: i64,
    pub unadoptable: i64,
    pub working_chats: i64,
    pub zero_turns: bool,
    /// Of `working_chats`, those that do not come back; `None` = all of them.
    pub lost_working_chats: Option<i64>,
}

/// Who does not come back when the restart was asked at zero turns.
pub fn unrecoverable_holders(h: Holders) -> i64 {
    h.cards.saturating_add(if h.zero_turns { h.lost_working_chats.unwrap_or(h.working_chats) } else { h.unadoptable })
}

/// Open while any chat holds, closed when only cards do.
pub fn dispatch_door(chats_holding: i64) -> &'static str {
    if chats_holding > 0 {
        "open"
    } else {
        "closed"
    }
}

/// Holders that are chats: card sessions are keys in the stream register too.
pub fn chats_holding<'a>(stream_keys: &[String], broker_open_keys: &[String], parked_keys: &[String], card_session_keys: impl IntoIterator<Item = &'a str>) -> usize {
    let cards: HashSet<&str> = card_session_keys.into_iter().collect();
    stream_keys.iter().chain(broker_open_keys).chain(parked_keys).filter(|k| !cards.contains(k.as_str())).count()
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReloadHeldNotice {
    pub title: String,
    pub body: String,
    pub dedupe_key: String,
}

#[derive(Debug, Clone, Default)]
pub struct HeldWait {
    pub waited_ms: i64,
    /// Past this a person is told.
    pub notice_after_ms: i64,
    /// What holds, as `describe_in_flight` words it.
    pub busy: String,
    pub holder_name: Option<String>,
    /// The holder is a parked question, not a running turn.
    pub question: bool,
    pub wait_id: String,
}

/// The notice to the one person who can end an endless wait.
pub fn reload_held_notice(w: &HeldWait) -> Option<ReloadHeldNotice> {
    if w.waited_ms < w.notice_after_ms {
        return None;
    }
    // `Math.round`: halves go up.
    let minutes = (w.waited_ms as f64 / 60_000.0 + 0.5).floor() as i64;
    let since = if minutes <= 1 { "da un minuto".to_string() } else { format!("da {minutes} minuti") };
    let who = match w.holder_name.as_deref().map(js_trim).filter(|n| !n.is_empty()) {
        Some(name) => format!("«{name}»"),
        None => w.busy.clone(),
    };
    let body = if w.question {
        format!("{who} aspetta una tua risposta {since}, e il riavvio non taglia una domanda a schermo. Aprila e rispondi alla domanda: il riavvio parte da solo subito dopo.")
    } else {
        format!("{who} ha un turno in corso {since}, e il riavvio non taglia un turno che non tornerebbe. Se e' piantato, fermalo dalla chat: il riavvio parte da solo subito dopo.")
    };
    Some(ReloadHeldNotice { title: "Un riavvio del server sta aspettando".into(), body, dedupe_key: format!("reload-held:{}", w.wait_id) })
}

/// What holds the restart, or `None`: the only answer that allows it.
pub fn describe_in_flight(s: &QuiescenceSources) -> Option<String> {
    if s.cards > 0 {
        return Some(format!("{} turno/i di card della board", s.cards));
    }
    if !s.stream_keys.is_empty() {
        return Some(format!("{} chat in streaming ({})", s.stream_keys.len(), s.stream_keys.join(", ")));
    }
    if !s.broker_open_keys.is_empty() {
        return Some(format!("{} turno/i di chat aperti nel broker ({})", s.broker_open_keys.len(), s.broker_open_keys.join(", ")));
    }
    if !s.ask_open_keys.is_empty() {
        return Some(format!("{} chat ferma/e su una domanda ({})", s.ask_open_keys.len(), s.ask_open_keys.join(", ")));
    }
    None
}

struct Run<T> {
    result: watch::Receiver<Option<T>>,
    started_at: i64,
}

type Slot<T> = Arc<Mutex<Option<(u64, Run<T>)>>>;

/// One run at a time, however many times somebody asks for it.
pub struct SharedWait<T> {
    current: Slot<T>,
    runs: Mutex<u64>,
}

impl<T> Default for SharedWait<T> {
    fn default() -> Self {
        Self { current: Arc::new(Mutex::new(None)), runs: Mutex::new(0) }
    }
}

impl<T: Clone + Send + Sync + 'static> SharedWait<T> {
    /// Starts `body`, or joins the run already going (then `body` is not called).
    /// The run goes on even if its caller leaves. `None` only if it panicked.
    pub async fn join<F>(&self, now_ms: i64, body: impl FnOnce() -> F) -> Option<T>
    where
        F: Future<Output = T> + Send + 'static,
    {
        let mut result = {
            let mut current = self.current.lock().unwrap_or_else(|p| p.into_inner());
            match current.as_ref().filter(|(_, run)| run.result.has_changed().is_ok()) {
                Some((_, run)) => run.result.clone(),
                None => {
                    let mut runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
                    *runs += 1;
                    let id = *runs;
                    let (done, result) = watch::channel(None);
                    let slot = self.current.clone();
                    let body = body();
                    *current = Some((id, Run { result: result.clone(), started_at: now_ms }));
                    tokio::spawn(async move {
                        let value = body.await;
                        let mut slot = slot.lock().unwrap_or_else(|p| p.into_inner());
                        if slot.as_ref().is_some_and(|(running, _)| *running == id) {
                            *slot = None;
                        }
                        drop(slot);
                        let _ = done.send(Some(value));
                    });
                    result
                }
            }
        };
        let value = result.wait_for(Option::is_some).await.ok()?.clone();
        value
    }

    /// When the first caller of the running wait asked, or `None`.
    pub fn in_progress(&self) -> Option<i64> {
        let current = self.current.lock().unwrap_or_else(|p| p.into_inner());
        current.as_ref().filter(|(_, run)| run.result.has_changed().is_ok()).map(|(_, run)| run.started_at)
    }
}
