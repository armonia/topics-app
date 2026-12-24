//! Foreign functions used by the turn_end part. Its owner fills this trait and adds
//! `impl TurnEndPorts for crate::fake::Fake` at the bottom (under `#[cfg(any(test, feature = "fake"))]`).

pub trait TurnEndPorts: Send + Sync {}

#[cfg(any(test, feature = "fake"))]
impl TurnEndPorts for crate::fake::Fake {}
