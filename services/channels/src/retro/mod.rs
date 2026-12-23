//! A retrospective for every finished job of a chat. It runs on a fork of the Topics chat: the original is only read, the
//! copy stays visible as a normal chat, and nothing can leave from it (`quiet.rs`). Off by default, all in `config.rs`.
pub mod config;
pub mod diary;

pub use config::Config;

pub(crate) fn init(c: &rusqlite::Connection) -> rusqlite::Result<()> {
    diary::init(c)
}
