//! The attention state of chats, terminals and cards: `server/attention/**`,
//! `shared/attention.ts`, `shared/needs-you.ts`. See the facade in `crate::api`.

pub mod background;
pub mod boot;
pub mod card_sync;
pub mod compose;
mod drive;
pub mod entry;
pub mod external;
pub mod fake;
pub(crate) mod js;
pub mod named;
pub mod needs_you;
pub mod store;
pub mod tracker;
pub mod waiting;
pub mod wire;

#[cfg(test)]
mod tests;

pub use drive::drive;
