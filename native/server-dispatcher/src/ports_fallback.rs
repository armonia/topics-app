//! Foreign functions used by the fallback part. Its owner fills this trait and adds
//! `impl FallbackPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait FallbackPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl FallbackPorts for crate::fake::Fake {}
