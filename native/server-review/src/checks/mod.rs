//! The checks a delivery must pass before anybody looks at it: the round that runs
//! them, the gate that keeps it out of the request, and the brakes of a loaded machine.

pub mod api;
pub mod brakes;
pub mod cancel;
pub mod format;
pub mod gate;
pub mod lights;
pub mod parse;
pub mod regenerate;
pub mod review_bounce;
pub mod runner;
pub mod stale_note;
pub mod stale_stream;
pub mod sweep;
#[cfg(test)]
mod tests;
mod text;
