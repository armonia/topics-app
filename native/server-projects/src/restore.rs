//! Rollback, turn restore and their plans (`server/routes/checkpoints.ts`).

use rusqlite::Connection;

use crate::{Env, Outcome, Request};

pub(crate) fn handle(_env: &Env, _db: &Connection, _request: &Request) -> Option<Outcome> {
    None
}
