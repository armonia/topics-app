//! Foreign functions used by the launch part. Its owner fills this trait and adds
//! `impl LaunchPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait LaunchPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl LaunchPorts for crate::fake::Fake {}
