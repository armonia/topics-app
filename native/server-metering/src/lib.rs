//! Usage, ceilings and scheduled jobs of the Topics server.
//!
//! The public surface is [`api`]; everything this crate needs from another part
//! of the server is a trait in [`ports`].

pub mod api;
pub mod ports;

pub mod machine;
pub mod money;
pub mod review;
pub mod schedule;
