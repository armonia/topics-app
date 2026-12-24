//! Foreign functions used by the resume part. Its owner fills this trait and adds
//! `impl ResumePorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait ResumePorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl ResumePorts for crate::fake::Fake {}
