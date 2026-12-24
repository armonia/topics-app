//! The traits this crate needs from the rest of the server, one set per group.
//! The integration connects them; tests use fakes.

pub use crate::codex::ports::*;
pub use crate::muse::ports::*;
pub use crate::openai::ports::*;
pub use crate::registry::ports::*;
