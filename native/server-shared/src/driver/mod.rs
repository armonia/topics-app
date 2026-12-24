//! The functions a parity test calls by name, `<module>.<function>` with JSON
//! arguments. Each group of modules answers its own.

use serde_json::Value;

use std::sync::atomic::{AtomicI64, Ordering};

/// A clock the scripts move by hand.
#[derive(Default)]
struct FakeClock(AtomicI64);

impl FakeClock {
    fn advance(&self, ms: i64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
}

impl crate::ports::Clock for FakeClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

mod g1;
mod g2;
mod g3;
mod g4;
mod g5;
mod g6;

/// `Err` is what Bun would have thrown: its message.
pub fn call(name: &str, args: &[Value]) -> Result<Value, String> {
    g1::call(name, args)
        .or_else(|| g2::call(name, args))
        .or_else(|| g3::call(name, args))
        .or_else(|| g4::call(name, args))
        .or_else(|| g5::call(name, args))
        .or_else(|| g6::call(name, args))
        .unwrap_or_else(|| Err(format!("unknown function {name}")))
}
