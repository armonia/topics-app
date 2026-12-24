pub mod attach_media_of_turn;
pub mod client_message_key;
pub mod empty_turn_headstone;
pub mod finalized_turn_guard;
pub mod headless_turns;
pub mod interrupted_turn_block;
pub mod message_author;
pub mod shared_clear_messages_policy;
pub mod shared_credit_exhausted;
pub mod shared_empty_turn;
pub mod shared_history_paging;
pub mod shared_message_blob;
pub mod stray_turn_answer;
pub mod stream_action_feed;
pub mod stream_catchup_frame;
pub mod turn_body_flush;
pub mod turn_body_persist;
pub mod turn_deadline;
pub mod turn_ended;
pub mod turn_gate;
pub mod turn_ledger;
pub mod turn_steer;
pub mod turno_troncato;
pub mod verdetto_turno_interrotto;
pub mod js_values;

/// A poisoned lock still holds usable data: a turn must not be lost to it.
pub(crate) fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests;
