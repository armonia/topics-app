//! Foreign functions used by the events part. Its owner fills this trait and adds
//! `impl EventsPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait EventsPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl EventsPorts for crate::fake::Fake {}
