//! Security rounds turned into board cards (`lib/machine-security-alerts.ts`,
//! `boot/machine-security-alerts.ts`).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Map, Value};

use super::health::{write_json_atomic, Clock};
use crate::api::machine::{CheckStatus, SecurityCheck};
use crate::ports::machine::{AlertBoard, AlertCard, MachineSettings, RoundMachines};

/// A check that stays `warn` this long counts as a problem.
pub const WARN_AS_PROBLEM_MS: i64 = 24 * 3_600_000;
const DAY_MS: f64 = 86_400_000.0;
pub const ALERT_KEY_PREFIX: &str = "security:";

pub fn alert_key(machine_id: &str, check: &str) -> String {
    format!("{ALERT_KEY_PREFIX}{machine_id}:{check}")
}

/// Kept as JSON, the shape the state file has: `{key: {status, warnSinceMs}}`.
pub type TrackedChecks = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AlertToOpen {
    pub key: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AlertToClose {
    pub key: String,
    pub outcome: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AlertPlan {
    pub open: Vec<AlertToOpen>,
    pub close: Vec<AlertToClose>,
    pub tracked: TrackedChecks,
}

fn status_word(status: CheckStatus) -> Value {
    serde_json::to_value(status).unwrap_or(Value::Null)
}

fn self_reported_since(check: &SecurityCheck, now_ms: i64) -> Option<f64> {
    let days = check.msgs.iter().flatten().find_map(|m| m.params.as_ref()?.get("days")?.as_f64())?;
    Some(now_ms as f64 - days * DAY_MS)
}

/// `unknown` never opens and never closes a card; `info` is ignored.
pub fn security_alerts(prev: &TrackedChecks, next: &RoundMachines, open_cards: &HashSet<String>, now_ms: i64) -> AlertPlan {
    let mut plan = AlertPlan::default();
    for (machine_id, name, security) in next {
        for check in security.checks.iter().filter(|c| c.status != CheckStatus::Info) {
            let key = alert_key(machine_id, &check.key);
            let warn_since = (check.status == CheckStatus::Warn).then(|| {
                self_reported_since(check, now_ms).unwrap_or_else(|| {
                    prev.get(&key).filter(|p| p["status"] == "warn").and_then(|p| p["warnSinceMs"].as_f64()).unwrap_or(now_ms as f64)
                })
            });
            plan.tracked.insert(key.clone(), json!({ "status": status_word(check.status), "warnSinceMs": warn_since }));
            let red = check.status == CheckStatus::Problem || warn_since.is_some_and(|since| now_ms as f64 - since >= WARN_AS_PROBLEM_MS as f64);
            if red && !open_cards.contains(&key) {
                plan.open.push(AlertToOpen { title: format!("{name}: {}", check.detail), detail: check.detail.clone(), key });
            } else if check.status == CheckStatus::Ok && open_cards.contains(&key) {
                plan.close.push(AlertToClose { outcome: check.detail.clone(), key });
            }
        }
    }
    plan
}

/// The alert key of a card's `<key>@<time>`, cut at the last separator: an ssh
/// machine id carries an `@` of its own.
fn alert_key_of(idempotency_key: &str) -> &str {
    idempotency_key.rsplit_once('@').map_or(idempotency_key, |(key, _)| key)
}

pub struct SecurityAlertsRound {
    pub board: Arc<dyn AlertBoard>,
    pub settings: Arc<dyn MachineSettings>,
    pub state_path: PathBuf,
    pub now: Clock,
}

impl SecurityAlertsRound {
    pub async fn run(&self, machines: &RoundMachines) -> Result<(), String> {
        let Some(project_id) = self.settings.security_alerts_project_id().filter(|p| !p.is_empty()) else { return Ok(()) };
        let prev: TrackedChecks = std::fs::read_to_string(&self.state_path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let rows = self.board.open_alert_cards(&project_id, ALERT_KEY_PREFIX).await?;
        let ids: HashMap<&str, &str> = rows.iter().map(|(id, key)| (alert_key_of(key), id.as_str())).collect();
        let keys: HashSet<String> = ids.keys().map(|k| k.to_string()).collect();
        let plan = security_alerts(&prev, machines, &keys, (self.now)());
        for alert in &plan.open {
            self.board
                .open_card(AlertCard {
                    project_id: project_id.clone(),
                    title: alert.title.clone(),
                    detail: alert.detail.clone(),
                    fingerprint: alert.key.clone(),
                    idempotency_key: format!("{}@{}", alert.key, (self.now)()),
                    description: format!("A security check reported: {}\n\nThe card closes by itself when the check is green again.", alert.detail),
                    bar: "The check is back to ok in the next security round.".into(),
                    stay_local_reason: "security check: only the hub that measured the machine can reach it".into(),
                })
                .await?;
        }
        for alert in &plan.close {
            if let Some(task_id) = ids.get(alert.key.as_str()) {
                self.board.close_card(&project_id, task_id, &format!("Back to ok: {}", alert.outcome)).await?;
            }
        }
        write_json_atomic(&self.state_path, &Value::Object(plan.tracked)).map_err(|e| e.to_string())
    }
}
