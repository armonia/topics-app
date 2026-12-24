//! What a card weighs in memory, measured on the cards that ran, per board.
//!
//! The footprint of the server's whole tree with no local turn is the baseline;
//! with N turns, what it grew by is split between them and each card keeps the
//! highest it reached. The price of a board is the median of its last cards. The
//! votes go to a file because the server restarts often; turns in flight and the
//! baseline describe this process and stay in memory.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Map, Value};
use topics_server_core::js;

use super::num;
use super::slots::CLI_AGENT_PEAK_GB;
use crate::ports::{CardWeightSource, AGENT_COST_CEILING_MEM_GB};

/// How far back a card still votes on its board's price.
pub const MEASURED_WEIGHT_WINDOW_MS: f64 = 259_200_000.0;
/// Cards a board needs before its measured weight replaces its price.
pub const MEASURED_WEIGHT_MIN_CARDS: usize = 3;
/// Cards kept per board.
pub const MEASURED_WEIGHT_KEPT: usize = 9;
/// The machine-wide weight needs this many cards of the last 24 hours.
pub const MACHINE_WEIGHT_MIN_CARDS: usize = 5;
pub const MACHINE_WEIGHT_WINDOW_MS: f64 = 86_400_000.0;
/// With no baseline the session peak is the only measure: under this many readings it is no vote.
pub const MEASURED_WEIGHT_MIN_READINGS: u32 = 3;
/// Never under one agent's measured peak.
pub const MEASURED_WEIGHT_FLOOR_GB: f64 = CLI_AGENT_PEAK_GB;
/// Idle readings the baseline is the median of, and how long one counts.
const BASELINE_KEPT: usize = 5;
const BASELINE_MAX_AGE_MS: f64 = 21_600_000.0;

/// A local turn in flight at the instant of the reading.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WeighedTurn {
    pub task_id: String,
    pub project_id: String,
}

/// Where the votes outlive the process.
pub trait CardWeightStore: Send + Sync {
    /// `None` when there is nothing to read.
    fn load(&self) -> Option<String>;
    fn save(&self, text: &str) -> std::io::Result<()>;
}

/// A file replaced whole: a reader sees the old votes or the new ones.
pub struct FileCardWeightStore(pub PathBuf);

impl CardWeightStore for FileCardWeightStore {
    fn load(&self) -> Option<String> {
        fs::read(&self.0).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }

    fn save(&self, text: &str) -> std::io::Result<()> {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        if let Some(dir) = self.0.parent() {
            fs::create_dir_all(dir)?;
        }
        // The name the boot cleanup recognises: process, time, sequence.
        let mut temp = self.0.clone().into_os_string();
        temp.push(format!(".tmp.{}.{}.{}", std::process::id(), js::now_ms(), SEQ.fetch_add(1, Ordering::Relaxed) + 1));
        let written = fs::File::options()
            .write(true)
            .create_new(true)
            .open(&temp)
            .and_then(|mut file| file.write_all(text.as_bytes()))
            .and_then(|()| fs::rename(&temp, &self.0));
        if written.is_err() {
            // Never created, or already renamed.
            let _ = fs::remove_file(&temp);
        }
        written
    }
}

/// A saved vote. The object is kept whole: a field this version does not know
/// goes back to the file.
struct Vote {
    task_id: String,
    gb: f64,
    at: f64,
    saved: Map<String, Value>,
}

impl Vote {
    fn new(task_id: &str, gb: f64, at: f64) -> Self {
        let mut saved = Map::new();
        saved.insert("taskId".into(), task_id.into());
        saved.insert("gb".into(), gb.into());
        saved.insert("at".into(), at.into());
        Self { task_id: task_id.to_string(), gb, at, saved }
    }

    /// `None` when it is not a vote.
    fn read(value: &Value) -> Option<Self> {
        let saved = value.as_object()?;
        let number = |key: &str| num::finite(saved.get(key).and_then(Value::as_f64));
        Some(Self { task_id: saved.get("taskId")?.as_str()?.to_string(), gb: number("gb").filter(|gb| *gb >= 0.0)?, at: number("at")?, saved: saved.clone() })
    }

    fn raise(&mut self, gb: f64) {
        self.gb = gb;
        self.saved.insert("gb".into(), gb.into());
    }
}

/// The boards of the file up to the first one that is not a list, which is where
/// Bun stops reading. Unreadable text is no vote at all.
fn parse_votes(text: Option<&str>) -> Vec<(String, Vec<Vote>)> {
    let boards: Vec<(String, Value)> = match serde_json::from_str(text.unwrap_or("{}")) {
        Ok(Value::Object(boards)) => {
            // `Object.entries` lists the keys that are indexes first, in order.
            let index = |key: &str| key.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == key);
            let mut boards: Vec<_> = boards.into_iter().collect();
            boards.sort_by_key(|(key, _)| index(key).map_or(u64::MAX, u64::from));
            boards
        }
        Ok(Value::Array(boards)) => boards.into_iter().enumerate().map(|(i, list)| (i.to_string(), list)).collect(),
        _ => Vec::new(),
    };
    boards
        .iter()
        .map_while(|(project, list)| {
            let mut votes: Vec<Vote> = list.as_array()?.iter().filter_map(Vote::read).collect();
            keep_newest(&mut votes);
            Some((project.clone(), votes))
        })
        .collect()
}

fn keep_newest(votes: &mut Vec<Vote>) {
    votes.drain(..votes.len().saturating_sub(MEASURED_WEIGHT_KEPT));
}

fn median(values: &[f64]) -> f64 {
    let v = num::sorted(values.iter().copied());
    let mid = v.len() / 2;
    if v.len() % 2 == 1 {
        v[mid]
    } else {
        (v[mid - 1] + v[mid]) / 2.0
    }
}

fn percentile_90(values: &[f64]) -> f64 {
    let v = num::sorted(values.iter().copied());
    let position = 0.9 * (v.len() - 1) as f64;
    let low = position.floor() as usize;
    match v.get(low + 1) {
        Some(next) => v[low] + (next - v[low]) * (position - low as f64),
        None => v[low],
    }
}

/// Which votes make a price and how they are read as one number.
struct Rule {
    window_ms: f64,
    min_cards: usize,
    stat: fn(&[f64]) -> f64,
}

struct Turn {
    project_id: String,
    /// `None`: no baseline ever weighed it.
    gb: Option<f64>,
}

pub struct CardWeightMeter {
    source: Box<dyn CardWeightSource>,
    store: Option<Box<dyn CardWeightStore>>,
    /// Weight and time of each idle reading, oldest first.
    idle: VecDeque<(f64, f64)>,
    running: HashMap<String, Turn>,
    boards: Vec<(String, Vec<Vote>)>,
}

impl CardWeightMeter {
    pub fn new(source: Box<dyn CardWeightSource>, store: Option<Box<dyn CardWeightStore>>) -> Self {
        let boards = parse_votes(store.as_ref().and_then(|s| s.load()).as_deref());
        Self { source, store, idle: VecDeque::new(), running: HashMap::new(), boards }
    }

    fn persist(&self) {
        let Some(store) = &self.store else { return };
        let votes = |list: &[Vote]| Value::Array(list.iter().map(|v| Value::Object(v.saved.clone())).collect());
        let boards: Map<String, Value> = self.boards.iter().map(|(project, list)| (project.clone(), votes(list))).collect();
        if let Err(error) = store.save(&js::stringify(&Value::Object(boards))) {
            self.source.warn("[card-weight] votes not saved", &error.to_string());
        }
    }

    fn baseline_gb(&mut self, at: f64) -> Option<f64> {
        while self.idle.front().is_some_and(|(_, then)| at - then > BASELINE_MAX_AGE_MS) {
            self.idle.pop_front();
        }
        let weights: Vec<f64> = self.idle.iter().map(|(gb, _)| *gb).collect();
        (!weights.is_empty()).then(|| median(&weights))
    }

    /// The price from the votes of one board, or of all. A check peak that came
    /// after the turn ended raises its vote.
    fn priced(&mut self, board: Option<&str>, rule: &Rule) -> Option<f64> {
        let since = self.source.now_ms() - rule.window_ms;
        let chosen = self.boards.iter_mut().filter(|(project, _)| board.is_none_or(|b| b == project));
        let mut recent: Vec<&mut Vote> = chosen.flat_map(|(_, votes)| votes).filter(|v| v.at >= since).collect();
        if recent.len() < rule.min_cards {
            return None;
        }
        let mut raised = false;
        for vote in &mut recent {
            let checks = num::finite(self.source.check_peak_gb(&vote.task_id).unwrap_or(None));
            if let Some(gb) = checks.filter(|gb| *gb > vote.gb) {
                vote.raise(gb);
                raised = true;
            }
        }
        let weights: Vec<f64> = recent.iter().map(|v| v.gb).collect();
        if raised {
            self.persist();
        }
        Some(num::clamp((rule.stat)(&weights), MEASURED_WEIGHT_FLOOR_GB, AGENT_COST_CEILING_MEM_GB))
    }

    /// One reading of the server's tree with the turns in flight at that instant.
    pub fn sample(&mut self, tree_gb: Option<f64>, turns: &[WeighedTurn]) {
        let Some(tree) = num::finite(tree_gb).filter(|gb| *gb > 0.0) else { return };
        let at = self.source.now_ms();
        if turns.is_empty() {
            self.idle.push_back((tree, at));
            if self.idle.len() > BASELINE_KEPT {
                self.idle.pop_front();
            }
            return;
        }
        let each = self.baseline_gb(at).map(|base| num::max(0.0, tree - base) / turns.len() as f64);
        for turn in turns {
            let seen = self.running.get(&turn.task_id).and_then(|t| t.gb);
            let gb = each.map_or(seen, |each| Some(num::max(seen.unwrap_or(0.0), each)));
            self.running.insert(turn.task_id.clone(), Turn { project_id: turn.project_id.clone(), gb });
        }
    }

    /// The turn ended: its highest reading becomes the card's vote.
    pub fn finish(&mut self, task_id: &str) {
        let Some(turn) = self.running.remove(task_id) else { return };
        let min_readings = if turn.gb.is_none() { MEASURED_WEIGHT_MIN_READINGS } else { 1 };
        let session = num::finite(self.source.live_peak_gb(task_id, min_readings).unwrap_or(None)).filter(|gb| *gb > 0.0);
        if turn.gb.is_none() && session.is_none() {
            return;
        }
        let at = self.source.now_ms();
        let index = self.boards.iter().position(|(project, _)| *project == turn.project_id).unwrap_or_else(|| {
            self.boards.push((turn.project_id.clone(), Vec::new()));
            self.boards.len() - 1
        });
        let votes = &mut self.boards[index].1;
        // A turn never weighed against a baseline cannot lower the vote it has.
        let saved = if turn.gb.is_none() { votes.iter().find(|v| v.task_id == task_id).map_or(0.0, |v| v.gb) } else { 0.0 };
        let gb = num::max(num::max(turn.gb.unwrap_or(0.0), session.unwrap_or(0.0)), saved);
        votes.retain(|v| v.task_id != task_id);
        votes.push(Vote::new(task_id, gb, at));
        keep_newest(votes);
        self.persist();
    }

    /// The board's measured weight, or `None` while it has too few recent cards.
    pub fn measured_gb(&mut self, project_id: Option<&str>) -> Option<f64> {
        let board = project_id.filter(|id| !id.is_empty())?;
        self.priced(Some(board), &Rule { window_ms: MEASURED_WEIGHT_WINDOW_MS, min_cards: MEASURED_WEIGHT_MIN_CARDS, stat: median })
    }

    /// The weight of a card here whatever its board: the 90th percentile, since
    /// a median would under-price half the cards.
    pub fn machine_measured_gb(&mut self) -> Option<f64> {
        self.priced(None, &Rule { window_ms: MACHINE_WEIGHT_WINDOW_MS, min_cards: MACHINE_WEIGHT_MIN_CARDS, stat: percentile_90 })
    }
}

#[cfg(test)]
#[path = "card_weight_tests.rs"]
mod tests;
