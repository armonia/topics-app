//! One module per tool family, as in `server/mcp`.

mod agent;
mod big_card;
mod board;
mod browser;
mod chat;
mod close_state;
mod disk;
mod goal;
mod process;
mod project;
mod prompt;
mod schedule;
mod view;
pub use process::format_ports_in_use;
pub mod login;
pub mod task_lines;

/// A random id, as `crypto.randomUUID` writes it.
pub(crate) fn uuid() -> crate::http::Tool {
    prompt::uuid_v4()
}
