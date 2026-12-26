//! Delivery checks, CI evidence, previews and visual proof, without a transport.
//!
//! Nothing here is wired yet: the host implements the traits of [`ports`] and
//! calls what [`api`] exports.

pub mod api;
pub mod ports;

#[cfg(feature = "checks")]
pub mod checks;
#[cfg(feature = "ci")]
pub mod ci;
#[cfg(feature = "ci")]
pub mod conflict;
#[cfg(feature = "evidence")]
pub mod evidence;
#[cfg(feature = "preview")]
pub mod preview;
