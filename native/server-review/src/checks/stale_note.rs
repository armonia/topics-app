//! `server/services/stale-checks-note.ts`.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::ports::checks::{lock, CheckWords};

/// One service comment per pair of shas, for a card held because its bar measured
/// another commit than the one it delivers. The sweep asks every few seconds.
#[derive(Default)]
pub struct StaleChecksNoter {
    noted: Mutex<HashMap<String, String>>,
}

impl StaleChecksNoter {
    /// `add` writes the comment, signed `system`; its failure is a lost trace, never a gate.
    pub fn note(&self, words: &dyn CheckWords, task_id: &str, checks_commit: Option<&str>, delivery_commit: &str, add: impl FnOnce(&str) -> Result<(), String>) {
        let pair = format!("{}->{delivery_commit}", checks_commit.unwrap_or("null"));
        {
            let mut noted = lock(&self.noted);
            if noted.get(task_id) == Some(&pair) {
                return;
            }
            noted.insert(task_id.to_string(), pair);
        }
        let _ = add(&words.stale_checks_note(checks_commit.is_some_and(|c| !c.is_empty())));
    }
}
