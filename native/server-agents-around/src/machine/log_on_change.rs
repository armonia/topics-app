//! `server/lib/log-on-change.ts`: a recurring line, only when its text changes,
//! plus a slow heartbeat.

use std::collections::HashMap;

pub const HEARTBEAT_MS: f64 = 30.0 * 60_000.0;

pub struct ChangeLogger {
    last_printed: HashMap<String, (String, f64)>,
    heartbeat_ms: f64,
}

impl Default for ChangeLogger {
    fn default() -> Self {
        ChangeLogger::new(HEARTBEAT_MS)
    }
}

impl ChangeLogger {
    pub fn new(heartbeat_ms: f64) -> Self {
        ChangeLogger { last_printed: HashMap::new(), heartbeat_ms }
    }

    /// The line to print now, if any. No text forgets the key.
    pub fn log<'a>(&mut self, key: &str, text: Option<&'a str>, now_ms: f64) -> Option<&'a str> {
        let Some(text) = text.filter(|t| !t.is_empty()) else {
            self.last_printed.remove(key);
            return None;
        };
        if self.last_printed.get(key).is_some_and(|(prev, at)| prev == text && now_ms - at < self.heartbeat_ms) {
            return None;
        }
        self.last_printed.insert(key.to_owned(), (text.to_owned(), now_ms));
        Some(text)
    }
}
