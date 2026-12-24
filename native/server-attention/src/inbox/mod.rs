//! Mail in: the declared mailboxes, the receiving round, the adapters, reading
//! a mail without the shell, and the rules. See the facade in `crate::api`.

pub mod abort;
pub mod address;
pub mod contract;
pub mod gmail;
pub mod imap;
pub mod imap_watch;
#[allow(clippy::module_inception)]
pub mod inbox;
pub(crate) mod js;
pub mod mailboxes;
pub mod read;
pub mod rules;
pub mod store;
pub mod wiring;

mod drive;
mod drive_round;
#[cfg(test)]
mod tests;

pub use drive::drive;
