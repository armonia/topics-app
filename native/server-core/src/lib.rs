//! The base of the Rust server: what a slice gets and how it plugs in.
//!
//! A slice is a [`Slice`]: an id and a `Router<Ctx>`. Its handlers take [`Ctx`]
//! as an argument (never `State<Ctx>`, which does not know the caller), read
//! through [`Db::read`], write through [`Db::write`] only the tables it owns, ask
//! Bun to write everything else with [`Bun::call`], and answer with [`Reply`].

pub mod background;
mod bun;
mod caller;
pub mod card_questions;
#[cfg(test)]
mod card_questions_tests;
mod channels_db;
mod db;
pub mod chat_evidence;
pub mod dirs;
pub mod etag;
pub mod git_known;
pub mod github_token;
pub mod usage_words;
mod events;
pub mod js;
pub mod land_stops;
pub mod listing;
mod off_loop;
pub mod page;
mod recent;
pub mod outbound_confirm;
pub mod pane_marks;
mod reply;
pub mod other_base;
pub mod playwright;
pub mod readonly_origin;
pub mod reconciler_mode;
pub mod review_place;
pub mod secret_cache;
pub mod server_jobs;
pub mod settings;
pub mod slow_sql;
pub mod step_owners;
pub mod wake_rows;
pub mod work_branch;
pub mod worktree_birth;
pub mod write_fence;
mod writer_watch;

use std::convert::Infallible;
use std::path::PathBuf;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;

pub use bun::{Bun, BunError, BunReply};
pub use caller::{Caller, Role};
pub use channels_db::open_channels_db;
pub use db::{write_transaction, Db, DbError, SOLE_WRITER};
pub use events::Events;
pub use off_loop::{off_the_loop, open_paths, OpenPath};
pub use recent::Recent;
pub use reply::Reply;
pub use rusqlite;
pub use writer_watch::{asked_writes_end, holding_the_writer, inside_a_write};
/// The path boundary of slice S3: resolve, join, "is this inside that folder".
pub use topics_server_files::paths;

/// Everything a handler can reach.
#[derive(Clone)]
pub struct Ctx {
    pub db: Db,
    /// The home folder of the user running the server.
    pub home: PathBuf,
    /// Bun's `DATA_DIR`.
    pub data_dir: PathBuf,
    pub caller: Caller,
    pub bun: Bun,
    pub events: Events,
}

impl FromRequestParts<Ctx> for Ctx {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, state: &Ctx) -> Result<Self, Infallible> {
        let mut ctx = state.clone();
        if let Some(caller) = parts.extensions.get::<Caller>() {
            ctx.caller = caller.clone();
        }
        Ok(ctx)
    }
}

/// One ported part of the server. Off unless it is switched on by its id.
pub trait Slice: Send + Sync {
    fn id(&self) -> &str;
    fn router(&self) -> axum::Router<Ctx>;
    /// The tables this slice is the one writer of. [`Db::write`] refuses any
    /// other, and two slices cannot claim the same one.
    fn owned_tables(&self) -> &'static [&'static str] {
        &[]
    }
}
