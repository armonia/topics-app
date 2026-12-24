//! Notices and web push: the notification log door, the push devices, the
//! sender, the words of an epoch, and the two services around a land. The public
//! names are in `crate::api`, the needs in `crate::ports`.

pub mod actions;
pub mod delivery;
pub mod devices;
pub mod land;
pub mod log;
pub mod service;
pub mod settings;
mod text;
pub mod transport;
pub mod triggers;
pub mod webpush;

mod driver;
#[cfg(test)]
mod tests;

pub use driver::drive;
