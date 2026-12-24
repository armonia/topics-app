//! Free slots, the resource floors and what a card weighs.

pub mod block_signal;
pub mod card_weight;
pub mod check_queue;
pub mod defaults;
pub mod dispatch_hold;
pub mod fleet_plan;
pub mod floor;
pub mod memory;
pub mod no_check;
pub mod num;
pub mod pressure;
pub mod reservations;
pub mod resource_block;
pub mod settings;
pub mod slots;
#[doc(hidden)]
pub mod testing;

use std::sync::{Mutex, MutexGuard};

/// A panic elsewhere must not stop the board: the value is still good.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
