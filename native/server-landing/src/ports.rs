//! What this crate needs from parts of the server that belong to other cards.
//! Each group of modules declares its own traits in its file under `ports/`;
//! fake implementations for the tests live next to the tests.

mod auto_merge;
mod conflict;
mod github;
pub mod history;
pub mod flow;
mod process;
mod records;

pub use auto_merge::*;
pub use conflict::*;
pub use github::*;
pub use process::*;
pub use records::*;
