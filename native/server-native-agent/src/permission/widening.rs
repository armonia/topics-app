//! `server/lib/permission-widening.ts`: the one signature gate for anything that
//! can make a chat act with less oversight. Who is a verified person is the
//! caller's to say; it is only asked when a chat would get looser.

use rusqlite::Connection;

use super::policy::{all_topic_rows, effective_policies, widened_chats, Policies, PolicyWorld};

/// Whether a write that turns `before` into `after` must be refused: one chat got
/// looser and no verified person asked. Tightening is always free.
pub fn widening_refused(before: &Policies, after: &Policies, verified: impl FnOnce() -> bool) -> bool {
    !widened_chats(before, after).is_empty() && !verified()
}

/// The same for a change to the set of live projects (archive, delete, restore, a
/// nested registration), judged before it happens.
pub fn world_refused(db: &Connection, world: &PolicyWorld, verified: impl FnOnce() -> bool) -> bool {
    let rows = all_topic_rows(db);
    widening_refused(&effective_policies(db, &rows, &PolicyWorld::default()), &effective_policies(db, &rows, world), verified)
}
