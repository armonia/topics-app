//! What this crate needs from slices owned by other cards. One trait per area.

// --- capacity ---

// --- overflow ---

// --- queues ---

/// The clock, the machine and the process table the heavy-slot broker reads.
/// Memory comes from the capacity sampling, CPU from the machine slice.
pub trait HeavySlotMachine {
    fn now_ms(&self) -> i64;
    fn pressure(&self) -> crate::queues::heavy_slot::HeavyPressure;
    fn alive(&self, pid: i64) -> bool;
}
