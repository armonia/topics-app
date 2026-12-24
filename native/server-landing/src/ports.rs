//! What this crate needs from parts of the server that belong to other cards.
//! Each group of modules declares its own traits in its file under `ports/`;
//! fake implementations for the tests live next to the tests.

mod process;

pub use process::*;
