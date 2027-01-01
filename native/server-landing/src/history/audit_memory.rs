//! What the landing audit told "not on main", and from what. The same main, branch and
//! commit give the same verdict: a hundred deliveries were judged again every half hour
//! against a main that had not moved, twelve minutes each time (1/1/2027).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

use super::landing_candidates::SETTLED_LANDING_RECHECK_MS;
use crate::api::LandingState;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Judged {
    /// Main, the branch, the commit and the status of the card it was judged from.
    from: String,
    at: i64,
}

/// Kept on disk too: the first audit after an update is the one that weighs most.
#[derive(Default)]
pub struct AuditMemory {
    file: Option<PathBuf>,
    known: Mutex<HashMap<String, Judged>>,
}

impl AuditMemory {
    /// A file that is missing or unreadable is an empty memory: every card is judged.
    pub fn at(file: PathBuf) -> Self {
        let known = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        Self { file: Some(file), known: Mutex::new(known) }
    }

    fn known(&self) -> MutexGuard<'_, HashMap<String, Judged>> {
        self.known.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Was this card told "not on main" from the same things, less than a day ago?
    /// After a day it is judged anyway: who else holds its commits is not among them.
    pub fn unchanged(&self, task_id: &str, from: &str, now: i64) -> bool {
        self.known().get(task_id).is_some_and(|j| j.from == from && (0..SETTLED_LANDING_RECHECK_MS).contains(&(now - j.at)))
    }

    /// Only an accusation is remembered: a card told as landed is asked again by its own rule.
    pub fn note(&self, task_id: &str, state: LandingState, from: &str, now: i64) {
        let mut known = self.known();
        if state == LandingState::Unlanded {
            known.insert(task_id.into(), Judged { from: from.into(), at: now });
        } else {
            known.remove(task_id);
        }
    }

    /// At the end of a pass. What is older than a day would be judged anyway.
    pub fn save(&self, now: i64) -> std::io::Result<()> {
        let Some(file) = &self.file else { return Ok(()) };
        let bytes = {
            let mut known = self.known();
            known.retain(|_, j| now - j.at < SETTLED_LANDING_RECHECK_MS);
            serde_json::to_vec(&*known)?
        };
        let half = file.with_extension("tmp");
        std::fs::write(&half, bytes)?;
        std::fs::rename(half, file)
    }
}
