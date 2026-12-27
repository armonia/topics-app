//! What this crate needs from other parts of the server, one trait per need.
//! The integrator wires them; the tests use fakes.

pub use crate::machine::ports::*;
pub use crate::money::ports::*;
pub use crate::review::ports::*;
pub use crate::schedule::ports::*;
