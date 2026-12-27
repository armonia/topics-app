//! The choice of provider: the registry, the snapshot the picker reads, the
//! resolver of a chat and the small pieces around them.

pub mod config;
mod drive;
pub mod init;
pub mod ports;
#[allow(clippy::module_inception)]
pub mod registry;
pub mod resolve;
pub mod small;
pub mod snapshot;

pub use config::ProviderConfig;
pub use drive::drive;
pub use registry::{provider_preference_rank, Registry};
