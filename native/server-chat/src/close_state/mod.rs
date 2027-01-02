//! Can a chat be closed, and what does it wait for (`server/close-state/`,
//! `shared/close-state.ts`, `shared/close-phrase.ts`, CHAT-CLOSE-02).
//!
//! `verdict` is the pure rule, `reader` the only file that knows the tables,
//! `service` keeps the verdicts current. `ruling` asks the judge about
//! a wait on the owner. The host is `wire/chat/close_state.rs`.

pub mod declaration;
pub mod phrase;
pub mod reader;
pub mod ruling;
pub mod service;
pub mod tail;
pub mod verdict;
