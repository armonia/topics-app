//! What a card is expected to weigh in memory (`server/services/dispatch-card-price.ts`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::budget::{estimated_agent_mem_cost, reserved_cost, AgentCost, AGENT_COST_FLOOR_MEM_GB};
use super::ports::CardPriceHost;

pub const MIN_MEASURED_CARDS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CardWeight {
    Light,
    Standard,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardPriceTask {
    pub project_id: Option<String>,
    pub dispatch_weight: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardPriceBoard {
    pub dispatch_use_worktree: bool,
    /// The checks as the board stores them; only the host reads inside.
    pub review_checks: Vec<Value>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct LiveMemory {
    #[serde(rename = "nowGB")]
    pub now_gb: f64,
    #[serde(rename = "peakGB")]
    pub peak_gb: f64,
    pub samples: f64,
}

fn valid(gb: Option<f64>) -> Option<f64> {
    gb.filter(|g| g.is_finite() && *g > 0.0)
}

fn sorted_valid(list: Vec<f64>) -> Vec<f64> {
    let mut out: Vec<f64> = list.into_iter().filter(|g| g.is_finite() && *g > 0.0).collect();
    out.sort_by(f64::total_cmp);
    out
}

pub struct CardPrices<H>(pub H);

impl<H: CardPriceHost> CardPrices<H> {
    fn board(&self, project_id: Option<&str>) -> Option<CardPriceBoard> {
        self.0.board(project_id.filter(|p| !p.is_empty())?)
    }

    pub fn weight_for(&self, project_id: Option<&str>, dispatch_weight: Option<&str>) -> CardWeight {
        let Some(board) = self.board(project_id) else { return CardWeight::Standard };
        if dispatch_weight == Some("heavy") {
            return CardWeight::Standard;
        }
        let template = self.0.remote_template();
        if !self.0.has_no_local_checks(&board, &template) {
            return CardWeight::Standard;
        }
        if !board.dispatch_use_worktree || self.0.declared_elsewhere(&board, &template) {
            CardWeight::Light
        } else {
            CardWeight::Standard
        }
    }

    fn reservation(&self) -> f64 {
        self.0.reservation_for_runtime(self.0.is_cli_runtime())
    }

    fn live_candidate_gb(&self, dispatch_weight: Option<&str>) -> Option<f64> {
        let v = sorted_valid(self.0.measured_peaks());
        if v.len() < MIN_MEASURED_CARDS {
            return None;
        }
        let floor = self.reservation();
        if dispatch_weight == Some("heavy") {
            return Some(floor.max(v[v.len() - 1]));
        }
        let position = 0.9 * (v.len() - 1) as f64;
        let low = position.floor() as usize;
        let at = if low + 1 < v.len() { v[low] + (v[low + 1] - v[low]) * (position - low as f64) } else { v[low] };
        Some(floor.max(at))
    }

    pub fn price_for(&self, project_id: Option<&str>, dispatch_weight: Option<&str>) -> f64 {
        let project = project_id.filter(|p| !p.is_empty());
        let heavy = dispatch_weight == Some("heavy");
        if let (false, Some(project)) = (heavy, project) {
            if let Some(measured) = valid(self.0.measured(project)) {
                return measured;
            }
        }
        if self.weight_for(project, dispatch_weight) != CardWeight::Light {
            if let Some(live) = self.live_candidate_gb(dispatch_weight) {
                return live;
            }
        }
        if project.is_none() && !heavy {
            if let Some(machine) = valid(self.0.machine_measured()) {
                return self.reservation().max(machine);
            }
        }
        if self.weight_for(project, dispatch_weight) == CardWeight::Light {
            return self.reservation();
        }
        estimated_agent_mem_cost(&self.0.peaks())
    }

    fn unknown_burst_gb(&self, task_id: &str) -> f64 {
        let task = self.0.task_of(task_id);
        if let Some(task) = task.as_ref().filter(|t| t.dispatch_weight.as_deref() != Some("heavy")) {
            let project = task.project_id.as_deref().filter(|p| !p.is_empty());
            if let Some(measured) = project.and_then(|p| valid(self.0.measured(p))) {
                return measured;
            }
            if let Some(board) = self.board(project) {
                if self.0.has_no_local_checks(&board, &self.0.remote_template()) {
                    return self.reservation();
                }
            }
        }
        let peaks = sorted_valid(self.0.peaks());
        if !peaks.is_empty() {
            return AGENT_COST_FLOOR_MEM_GB.max(peaks[peaks.len() / 2]);
        }
        let task = task.unwrap_or_default();
        self.price_for(task.project_id.as_deref(), task.dispatch_weight.as_deref())
    }

    /// Per launch `(task, at)`, the memory still to set aside.
    pub fn reservation_per_card(&self, launches: &[(String, f64)], now: f64) -> Vec<(String, f64)> {
        launches
            .iter()
            .map(|(task_id, at)| {
                let live = self.0.live_gb(task_id).filter(|l| {
                    l.now_gb.is_finite() && l.peak_gb.is_finite() && l.peak_gb > 0.0 && l.samples >= MIN_MEASURED_CARDS as f64
                });
                if let Some(live) = live {
                    let mut burst = valid(self.0.burst_gb(task_id)).unwrap_or(0.0).max(valid(self.0.own_peak_gb(task_id)).unwrap_or(0.0));
                    if burst <= 0.0 {
                        burst = self.unknown_burst_gb(task_id);
                    }
                    return (task_id.clone(), (live.peak_gb - live.now_gb).max(burst).max(0.0));
                }
                let task = self.0.task_of(task_id).unwrap_or_default();
                let price = valid(self.0.own_peak_gb(task_id))
                    .unwrap_or_else(|| self.price_for(task.project_id.as_deref(), task.dispatch_weight.as_deref()));
                let seen = valid(self.0.observed_gb(task_id)).unwrap_or(0.0);
                let cost = AgentCost { core_units: 0.0, mem_gb: (price - seen).max(0.0) };
                (task_id.clone(), reserved_cost(&[*at], cost, now).mem_gb)
            })
            .collect()
    }

    pub fn reserved_mem_gb(&self, launches: &[(String, f64)], now: f64) -> f64 {
        self.reservation_per_card(launches, now).iter().fold(0.0, |sum, (_, gb)| sum + gb)
    }
}
