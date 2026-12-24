//! Foreign functions used by the claim part. Its owner fills this trait and adds
//! `impl ClaimPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait ClaimPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl ClaimPorts for crate::fake::Fake {}
