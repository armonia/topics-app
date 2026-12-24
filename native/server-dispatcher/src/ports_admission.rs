//! Foreign functions used by the admission part. Its owner fills this trait and adds
//! `impl AdmissionPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait AdmissionPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl AdmissionPorts for crate::fake::Fake {}
