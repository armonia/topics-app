//! Foreign functions used by the usage part. Its owner fills this trait and adds
//! `impl UsagePorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait UsagePorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl UsagePorts for crate::fake::Fake {}
