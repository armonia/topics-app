//! Foreign functions used by the queue part. Its owner fills this trait and adds
//! `impl QueuePorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait QueuePorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl QueuePorts for crate::fake::Fake {}
