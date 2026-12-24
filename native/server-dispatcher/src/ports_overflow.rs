//! Foreign functions used by the overflow part. Its owner fills this trait and adds
//! `impl OverflowPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait OverflowPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl OverflowPorts for crate::fake::Fake {}
