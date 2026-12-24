//! Foreign functions used by the reconcile part. Its owner fills this trait and adds
//! `impl ReconcilePorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait ReconcilePorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl ReconcilePorts for crate::fake::Fake {}
