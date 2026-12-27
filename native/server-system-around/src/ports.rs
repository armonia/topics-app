//! What this crate needs from parts of the server owned by other cards: one
//! trait per owner, with only the functions used here. Each area declares its
//! own in `<area>/ports.rs`.

pub use crate::housekeeping::ports::*;
pub use crate::integrations::ports::*;
pub use crate::processes::ports::*;
pub use crate::product::ports::*;
pub use crate::security::ports::*;
