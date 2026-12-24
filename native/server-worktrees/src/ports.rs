//! What this crate asks of the other slices. One trait per module; the fakes live
//! in the tests, the real ones are wired by whoever links the slices.

/// Needed by [`crate::git`].
pub trait GitPorts: Send + Sync {}

/// Needed by [`crate::branches`].
pub trait BranchPorts: Send + Sync {}

/// Needed by [`crate::lifecycle`].
pub trait LifecyclePorts: Send + Sync {}

/// Needed by [`crate::cleanup`].
pub trait CleanupPorts: Send + Sync {}
