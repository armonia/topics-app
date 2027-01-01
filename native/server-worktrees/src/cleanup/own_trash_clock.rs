//! The hold of Topics' own Trash (WORKTREE-09): with the clock of the computer put
//! forward, every entry is old at once. A jump between two rounds holds every
//! deletion until Topics has been on for a day.

use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::disk::DAY_MS;

/// Not the name of an entry: the list passes over it.
const NOTE: &str = "last-round.json";
const VERSION: u8 = 1;

/// What is written down of a round.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct Round {
    version: u8,
    /// When it passed, by the clock of the computer.
    at: i64,
    /// How long Topics has been on since a hold opened; `None`: there is no hold.
    held: Option<i64>,
}

impl Round {
    /// The round that follows `last` at `now`.
    fn after(last: Option<Round>, now: i64) -> Round {
        let held = match last {
            // Nothing says what the clock did.
            None => Some(0),
            Some(last) => {
                // Back in time, or more than a day apart: a jump, and not time Topics was on.
                let on = Some(now.saturating_sub(last.at)).filter(|gap| (0..=DAY_MS).contains(gap));
                match (last.held, on) {
                    (None, Some(_)) => None,
                    (None, None) => Some(0),
                    // A new jump does not start the hold over, it only does not count: a computer
                    // on for a few hours every other day still gets to the end of it.
                    (Some(held), on) => Some(held.saturating_add(on.unwrap_or(0))).filter(|held| *held < DAY_MS),
                }
            }
        };
        Round { version: VERSION, at: now, held }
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
        let known = *self.memory();
        Round::after(known.or_else(|| read(dir)), now_ms).held.map(|held| DAY_MS - held)
    }

    /// One round at `now_ms`. False while a hold is open: nothing is to be deleted.
    pub(super) fn round(&self, dir: &Path, now_ms: i64) -> bool {
        let mut memory = self.memory();
        let next = Round::after(memory.or_else(|| read(dir)), now_ms);
        *memory = Some(next);
        if let Err(error) = write(dir, next) {
            eprintln!("[topics-trash] the last round could not be written down: {error}");
        }
        next.held.is_none()
    }
}

fn read(dir: &Path) -> Option<Round> {
    let round: Round = serde_json::from_slice(&fs::read(dir.join(NOTE)).ok()?).ok()?;
    (round.version == VERSION).then_some(round)
}

/// Whole or not at all: half a note would open a hold.
fn write(dir: &Path, round: Round) -> std::io::Result<()> {
    let draft = dir.join(format!("{NOTE}.tmp"));
    fs::write(&draft, serde_json::to_vec(&round)?)?;
    fs::rename(&draft, dir.join(NOTE))
}
