//! The writing routes of `server/routes/projects.ts`, and its icon.

use rusqlite::Connection;

use crate::{Env, Outcome, Request};

pub(crate) fn handle(_env: &Env, _db: &Connection, _request: &Request) -> Option<Outcome> {
    None
}
