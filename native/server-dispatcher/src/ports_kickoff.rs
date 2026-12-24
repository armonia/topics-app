//! Foreign functions used by the kickoff part. Its owner fills this trait and adds
//! `impl KickoffPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait KickoffPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl KickoffPorts for crate::fake::Fake {}
