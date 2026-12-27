//! Turns, messages and resume of the Topics chat: the `chat` files of the Rust
//! port (`openspec/changes/server-on-rust/ownership.json`). No transport: the
//! public surface is [`api`], what it needs from other crates is [`ports`].

pub mod api;
pub mod checks;
pub mod close_state;
#[doc(hidden)]
pub mod driver;
pub mod external;
pub mod ports;
pub mod resume;
pub mod transcript_gzip;
pub mod turn;
