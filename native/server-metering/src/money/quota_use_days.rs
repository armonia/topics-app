//! `server/usage/quota-use-days.ts`: a day that is over, counted once and kept
//! as one JSON file beside the database. Either server reads the other's.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::history::HOUR_MS;

/// The key order is the one Bun writes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub project: Option<String>,
    pub project_name: String,
    pub hand: bool,
    pub chat: Option<String>,
    pub model: Option<String>,
    pub person: Option<String>,
    pub request: Option<String>,
    pub request_text: String,
    pub points: f64,
    pub calls: f64,
    pub last_at_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayBook {
    pub v: u8,
    pub start_ms: i64,
    pub total: f64,
    pub unseen: f64,
    pub unseen_last_ms: Option<f64>,
    pub cells: Vec<Cell>,
}

const KEEP_MS: i64 = 40 * 24 * HOUR_MS as i64;

#[derive(Debug, Clone)]
pub struct DayStore {
    dir: PathBuf,
}

impl DayStore {
    pub fn at(dir: PathBuf) -> Self {
        Self { dir }
    }

    /// `quota-use/` beside the database; none for a database with no file.
    pub fn of(db_path: Option<&Path>) -> Option<Self> {
        let path = db_path.filter(|p| !p.as_os_str().is_empty() && p.as_os_str() != ":memory:")?;
        Some(Self::at(path.parent()?.join("quota-use")))
    }

    fn file(&self, start_ms: i64) -> PathBuf {
        self.dir.join(format!("{start_ms}.json"))
    }

    pub fn read(&self, start_ms: i64) -> Option<DayBook> {
        let text = std::fs::read_to_string(self.file(start_ms)).ok()?;
        serde_json::from_str::<DayBook>(&text).ok().filter(|b| b.v == 1 && b.start_ms == start_ms)
    }

    pub fn write(&self, book: &DayBook) {
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(&self.dir)?;
            let file = self.file(book.start_ms);
            let tmp = self.dir.join(format!("{}.json.{}.tmp", book.start_ms, std::process::id()));
            std::fs::write(&tmp, serde_json::to_string(book)?)?;
            std::fs::rename(&tmp, file)
        };
        match write() {
            Ok(()) => self.drop_older(book.start_ms - KEEP_MS),
            Err(why) => eprintln!("[quota-use] day not kept: {why}"),
        }
    }

    /// Every kept day: the people behind them have changed.
    pub fn clear(&self) {
        self.drop_older(i64::MAX);
    }

    fn drop_older(&self, before: i64) {
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let day = name.strip_suffix(".json").filter(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()));
            if day.and_then(|d| d.parse::<i64>().ok()).is_some_and(|d| d < before) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}
