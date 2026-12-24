//! `server/routes/historyCleanupPolicy.ts` and `server/routes/chat-session-key.ts`.

/// What the broker says about the turn of a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrokerTurnState {
    Open,
    Idle,
    Unknown,
}

#[derive(Debug, Clone, Copy)]
pub struct HistoryCleanupInput {
    pub stream_in_memory: bool,
    pub has_partial_rows: bool,
    /// `None`: nobody asked the broker.
    pub broker_state: Option<BrokerTurnState>,
}

/// True when the turn is alive and the history cleanup must not touch it.
pub fn is_turn_still_live(input: HistoryCleanupInput) -> bool {
    input.stream_in_memory || input.broker_state == Some(BrokerTurnState::Open)
}

/// Is asking the broker worth a round trip?
pub fn should_consult_broker(stream_in_memory: bool, has_partial_rows: bool) -> bool {
    !stream_in_memory && has_partial_rows
}

/// The topic's short id a key with the full uuid stands for, when it is one.
pub fn full_id_of_session_key(key: &str) -> Option<&str> {
    let id = key.get(..6).filter(|head| head.eq_ignore_ascii_case("topic:")).and_then(|_| key.get(6..))?;
    let shape = id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() });
    shape.then_some(id)
}

/// `resolveFullIdSessionKey`: `by_key` and `by_id` give the stored session key
/// of a chat. `None`: the key names no chat. Any other key passes through.
pub fn resolve_full_id_session_key(
    key: &str,
    by_key: impl FnOnce(&str) -> Option<String>,
    by_id: impl FnOnce(&str) -> Option<String>,
) -> Option<String> {
    match full_id_of_session_key(key) {
        None => Some(key.to_string()),
        Some(id) => by_key(key).or_else(|| by_id(id)),
    }
}
