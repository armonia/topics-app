//! What this crate needs from files owned by other cards. One trait per group,
//! with only the functions used; tests implement them with fakes.

#[cfg(feature = "checks")]
pub mod checks;
#[cfg(feature = "ci")]
pub mod ci;
#[cfg(feature = "evidence")]
pub mod evidence;
#[cfg(feature = "preview")]
pub mod preview;
