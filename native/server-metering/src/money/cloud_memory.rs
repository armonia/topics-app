//! `usage/cloud-pace-memory.ts`: what the cloud's pace keeps across restarts,
//! the last measured cost of a session and the sessions that ended lately,
//! whose burn still shows in the quota history. Without a file it remembers
//! nothing.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Longer than the window the burn is measured over.
const ENDED_KEPT_MS: f64 = 6.0 * 3_600_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedSession {
    pub started_at: f64,
    pub ended_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Ended {
    account: String,
    #[serde(flatten)]
    session: EndedSession,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Memory {
    session_cost: Option<f64>,
    ended: Vec<Ended>,
}

#[derive(Debug, Default)]
pub struct CloudPaceMemory {
    file: Option<PathBuf>,
    writer: Mutex<()>,
}

impl CloudPaceMemory {
    pub fn at(file: PathBuf) -> Self {
        Self { file: Some(file), writer: Mutex::default() }
    }

    fn read(&self) -> Memory {
        let Some(file) = &self.file else { return Memory::default() };
        std::fs::read_to_string(file).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    /// A memory that cannot be written must not stop a session from closing or
    /// the brake from answering.
    fn write(&self, memory: &Memory) {
        let Some(file) = &self.file else { return };
        let written = (|| -> std::io::Result<()> {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let mut tmp = file.clone().into_os_string();
            tmp.push(".tmp");
            std::fs::write(&tmp, serde_json::to_string(memory)?)?;
            std::fs::rename(&tmp, file)
        })();
        if let Err(error) = written {
            eprintln!("[cloud-pace] memory not written {error}");
        }
    }

    pub fn session_cost(&self) -> Option<f64> {
        self.read().session_cost
    }

    pub fn remember_session_cost(&self, cost: f64) {
        let _writer = self.writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let memory = self.read();
        if memory.session_cost != Some(cost) {
            self.write(&Memory { session_cost: Some(cost), ..memory });
        }
    }

    pub fn record_ended(&self, account: &str, started_at: f64, ended_at: f64) {
        let _writer = self.writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut memory = self.read();
        memory.ended.retain(|e| ended_at - e.session.ended_at < ENDED_KEPT_MS);
        memory.ended.push(Ended { account: account.to_string(), session: EndedSession { started_at, ended_at } });
        self.write(&memory);
    }

    pub fn ended_of(&self, account: &str) -> Vec<EndedSession> {
        self.read().ended.into_iter().filter(|e| e.account == account).map(|e| e.session).collect()
    }
}
