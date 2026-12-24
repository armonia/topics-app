//! What this crate needs and does not own. The integrator wires it; tests fake it.

/// Filled in as the translation needs it; every method is a function of another slice.
pub trait Ports: Send + Sync {}
