//! Terminals of the Topics server (slice S5 of the Rust port).
//!
//! `live` is the whole of it in the server without Bun. The other modules are the
//! older read-only slice of the front, which answers from what is written down (the database, the settings
//! files, the PTY bridge) exactly as Bun does, and writes nothing. The roster of
//! live terminals is memory of the Bun process, read by modules that have not
//! been ported, so every route that needs it stays there.
//!
//! Every function answers `None` when it cannot be sure to say what Bun would
//! say: the server then forwards the request, and Bun answers it.

pub mod api;
pub mod buffer;
pub mod dormant;
pub mod environment;
mod inherited_mcp;
pub mod live;
mod slash_commands;
pub mod slice;

use std::path::PathBuf;

use serde_json::Value;

/// A JSON answer, as `ctx.json` of Bun builds it (`Cache-Control: no-store` included).
#[derive(Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: String,
}

impl Reply {
    pub fn json(status: u16, value: &Value) -> Self {
        Self { status, body: value.to_string() }
    }
}

/// The process Bun runs in, as far as these routes can see it: its working
/// folder and its environment.
pub struct Host<'a> {
    pub cwd: PathBuf,
    pub var: &'a dyn Fn(&str) -> Option<String>,
}

impl Host<'_> {
    /// A variable that is set and not empty, which is what `||` sees in Bun.
    pub fn var(&self, name: &str) -> Option<String> {
        (self.var)(name).filter(|value| !value.is_empty())
    }
}
