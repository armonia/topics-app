//! The hold of Topics' own Trash (WORKTREE-09): with the clock of the computer put
//! forward, every entry is old at once. A jump between two rounds holds every
//! deletion until Topics has been on for a day; a computer that was off is not on. A
//! jump under a day looks like a computer that was off and opens no hold: for the
//! deletions of a short disk, which come after a day, the hours on are counted for
//! each entry too.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::disk::DAY_MS;
use super::runner::GC_INTERVAL;

/// Not the name of an entry: the list passes over it.
const NOTE: &str = "last-round.json";
const VERSION: u8 = 1;
/// Rounds further apart than this had Topics closed, or the computer asleep, in between.
/// A few beats, not one: a long round skips some.
const ON_GAP_MS: i64 = 4 * GC_INTERVAL.as_millis() as i64;

/// What is written down of a round.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Round {
    version: u8,
    /// When it passed, by the clock of the computer.
    at: i64,
    /// How long Topics has been on since a hold opened; `None`: there is no hold.
    held: Option<i64>,
    /// How long Topics has been on since a round first found each entry.
    #[serde(default)]
    on_for: BTreeMap<String, i64>,
}

impl Round {
    /// The round that follows `last` at `now`, with the entries it finds.
    fn after<'a>(last: Option<&Round>, now: i64, ids: impl Iterator<Item = &'a str>) -> Round {
        let gap = last.map_or(-1, |last| now.saturating_sub(last.at));
        let on = if (0..=ON_GAP_MS).contains(&gap) { gap } else { 0 };
        let known = |id: &str| last.and_then(|last| last.on_for.get(id)).map_or(0, |had| had.saturating_add(on));
        let on_for = ids.map(|id| (id.to_owned(), known(id))).collect();
        let held = match last {
            // Nothing says what the clock did.
            None => Some(0),
            Some(last) => {
                // Back in time, or more than a day apart: a jump.
                let jump = !(0..=DAY_MS).contains(&gap);
                match last.held {
                    None => jump.then_some(0),
                    // A new jump does not start the hold over, it only does not count: a computer
                    // on for a few hours every other day still gets to the end of it.
                    Some(held) => Some(held.saturating_add(on)).filter(|held| *held < DAY_MS),
                }
            }
        };
        Round { version: VERSION, at: now, held, on_for }
    }
}

/// The last round, in memory too: on a full disk nothing can be written down and
/// the hold still has to end, which is what makes room.
#[derive(Default)]
pub struct OwnTrashClock(Mutex<Option<Round>>);

impl OwnTrashClock {
    fn memory(&self) -> MutexGuard<'_, Option<Round>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// How long Topics still has to be on before anything is deleted; `None` with no hold.
    pub fn hold_left(&self, dir: &Path, now_ms: i64) -> Option<i64> {
        let known = self.memory().clone();
        Round::after(known.or_else(|| read(dir)).as_ref(), now_ms, std::iter::empty()).held.map(|held| DAY_MS - held)
    }

    /// How long Topics has been on since a round first found the entry `id`.
    pub(super) fn on_for(&self, id: &str) -> i64 {
        self.memory().as_ref().and_then(|last| last.on_for.get(id).copied()).unwrap_or(0)
    }

    /// One round at `now_ms` over the entries `ids`. False while a hold is open: nothing is to be deleted.
    pub(super) fn round<'a>(&self, dir: &Path, now_ms: i64, ids: impl Iterator<Item = &'a str>) -> bool {
        let mut memory = self.memory();
        let next = Round::after(memory.take().or_else(|| read(dir)).as_ref(), now_ms, ids);
        if let Err(error) = write(dir, &next) {
            eprintln!("[topics-trash] the last round could not be written down: {error}");
        }
        let free = next.held.is_none();
        *memory = Some(next);
        free
    }
}

fn read(dir: &Path) -> Option<Round> {
    let round: Round = serde_json::from_slice(&fs::read(dir.join(NOTE)).ok()?).ok()?;
    (round.version == VERSION).then_some(round)
}

/// Whole or not at all: half a note would open a hold.
fn write(dir: &Path, round: &Round) -> std::io::Result<()> {
    let draft = dir.join(format!("{NOTE}.tmp"));
    fs::write(&draft, serde_json::to_vec(round)?)?;
    fs::rename(&draft, dir.join(NOTE))
}
