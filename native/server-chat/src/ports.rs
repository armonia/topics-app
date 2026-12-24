//! The functions this crate needs from the rest of the server, as traits.
//! Whoever wires the crate implements them; the tests use fakes.

mod checks;
pub use checks::*;
mod external;
pub use external::*;
mod resume;
pub use resume::*;
mod turn;
pub use turn::*;
