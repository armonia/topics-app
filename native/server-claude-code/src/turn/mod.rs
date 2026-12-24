//! The `turn` area: sub-agents, background work, turns the CLI opens by itself,
//! the per-session process record and the per-session spawn plumbing.

mod text;

pub mod background_shell;
pub mod background_work;
pub mod partial_input;
pub mod persistent_process;
pub mod session;
pub mod sidechain;
pub mod wake_source;
pub mod woken;

pub use persistent_process::PersistentProcess;
pub use sidechain::SidechainTracker;
