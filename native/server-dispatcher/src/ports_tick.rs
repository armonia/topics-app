//! Foreign functions used by the tick part. Its owner fills this trait and adds
//! `impl TickPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait TickPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl TickPorts for crate::fake::Fake {}
