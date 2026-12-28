//! The data already charged in a round. Windows does not count the names of a
//! file, so every file is remembered there: millions of them. File ids and clone
//! ids are handed out in runs, which compressed bitmaps keep in about two bytes
//! each or less.

use roaring::RoaringTreemap;
use std::collections::HashMap;

#[derive(Default)]
pub struct Seen(HashMap<u64, RoaringTreemap>);

impl Seen {
    /// True the first time `(volume, id)` is met.
    pub fn insert(&mut self, (volume, id): (u64, u64)) -> bool {
        self.0.entry(volume).or_default().insert(id)
    }
}
