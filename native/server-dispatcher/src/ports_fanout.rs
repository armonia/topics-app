//! Foreign functions used by the fanout part. Its owner fills this trait and adds
//! `impl FanoutPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait FanoutPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl FanoutPorts for crate::fake::Fake {}
