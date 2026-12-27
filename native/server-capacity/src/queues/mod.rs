//! Queues and lines: heavy commands, per-key serialisation, integration rounds,
//! the late answer of a closed turn.

pub mod heavy_command;
pub mod heavy_slot;
pub mod heavy_slot_default;
pub mod integration;
pub mod late_answer;
pub mod serial_queue;
pub mod slot_acquired;
pub mod testing;
#[cfg(test)]
mod tests;
