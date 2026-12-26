//! The health of every machine Topics uses, written for the tray
//! (`lib/machine-health.ts`, and the loop of `boot/machine-health.ts`).

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use topics_server_core::{js, rusqlite};

use super::jsdate;
use crate::api::machine::{CheckStatus, MachineSecurity, MachineSecurityReport};
use crate::ports::machine::{Calendar, Fut, RoundMachines};

pub const STEP_S: i64 = 300;
pub const HISTORY_POINTS: i64 = 288;
pub const SECURITY_EVERY_MS: i64 = 30 * 60_000;
const HISTORY_FILE_VERSION: i64 = 1;
pub const MACHINES_HEALTH_FILE: &str = "machines-health.json";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Sample {
    pub t: i64,
    #[serde(default)]
    pub cpu: Option<f64>,
    #[serde(default)]
    pub mem: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HealthTarget {
    pub id: String,
    pub name: String,
    /// `local` or `remote`.
    pub kind: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MachineHistory {
    pub step_s: i64,
    pub from: i64,
    pub cpu: Vec<Option<f64>>,
    pub mem: Vec<Option<f64>>,
}

fn slot(t: i64) -> i64 {
    t.div_euclid(STEP_S)
}

/// 24 hours at most; two samples of one 5 minute slot are one, the last wins.
pub fn push_sample(list: &[Sample], sample: Sample) -> Vec<Sample> {
    let mut next: Vec<Sample> = list.iter().copied().filter(|s| slot(s.t) != slot(sample.t)).collect();
    next.push(sample);
    let oldest = (slot(sample.t) - (HISTORY_POINTS - 1)) * STEP_S;
    next.retain(|s| s.t >= oldest);
    next.sort_by_key(|s| s.t);
    next
}

pub fn build_history(samples: &[Sample], now_s: i64) -> MachineHistory {
    let first = slot(now_s) - (HISTORY_POINTS - 1);
    let mut cpu = vec![None; HISTORY_POINTS as usize];
    let mut mem = vec![None; HISTORY_POINTS as usize];
    for s in samples {
        let i = slot(s.t).saturating_sub(first);
        if (0..HISTORY_POINTS).contains(&i) {
            cpu[i as usize] = s.cpu;
            mem[i as usize] = s.mem;
        }
    }
    MachineHistory { step_s: STEP_S, from: first * STEP_S, cpu, mem }
}

/// `Math.round`.
pub(crate) fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// Samples of a machine from the usage hub's minute log.
pub fn samples_from_minute_log(text: &str, since_s: i64) -> Vec<Sample> {
    let mut slots: BTreeMap<i64, (Vec<f64>, Vec<f64>)> = BTreeMap::new();
    for line in text.split('\n').filter(|l| !l.is_empty()) {
        let Ok(row) = serde_json::from_str::<Value>(line) else { continue };
        let Some(t) = row.get("t").and_then(Value::as_f64).filter(|t| *t >= since_s as f64) else { continue };
        let bucket = slots.entry((t / STEP_S as f64).floor() as i64).or_default();
        bucket.0.extend(row.get("cpu").and_then(Value::as_f64));
        bucket.1.extend(row.get("mem").and_then(Value::as_f64));
    }
    let average = |v: &[f64]| (!v.is_empty()).then(|| js_round(v.iter().sum::<f64>() / v.len() as f64));
    slots
        .into_iter()
        .map(|(slot, (cpu, mem))| Sample { t: slot.saturating_mul(STEP_S), cpu: average(&cpu), mem: average(&mem) })
        .filter(|s| s.cpu.is_some() || s.mem.is_some())
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRun {
    /// `None`: this computer.
    pub machine_id: Option<String>,
    pub created_at: String,
}

/// The cards that ran since `since_ms`, one entry per run.
pub fn card_runs_today(db: &rusqlite::Connection, since_ms: i64) -> rusqlite::Result<Vec<CardRun>> {
    let since = js::iso_time(since_ms);
    let mut attempts = db.prepare("SELECT t.machine_id, a.created_at, t.id FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE a.created_at >= ?")?;
    let rows: Vec<(Option<String>, String, String)> = attempts.query_map([&since], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
    let with_attempt: HashSet<String> = rows.iter().map(|r| r.2.clone()).collect();
    let mut out: Vec<CardRun> = rows.into_iter().map(|(machine_id, created_at, _)| CardRun { machine_id, created_at }).collect();
    let mut running = db.prepare("SELECT id, machine_id, in_progress_at FROM tasks WHERE status = 'in_progress' OR in_progress_at >= ?")?;
    let mut found = running.query([&since])?;
    while let Some(r) = found.next()? {
        let id: String = r.get(0)?;
        if with_attempt.contains(&id) {
            continue;
        }
        let started: Option<String> = r.get(2)?;
        out.push(CardRun { machine_id: r.get(1)?, created_at: started.filter(|s| *s >= since).unwrap_or_else(|| since.clone()) });
    }
    Ok(out)
}

/// Today's cards per hour of the user's clock.
pub fn cards_per_hour(created_at: &[String], now_ms: i64, calendar: &dyn Calendar) -> Vec<u32> {
    let mut out = vec![0; 24];
    let midnight = calendar.start_of_day_ms(now_ms);
    for iso in created_at {
        let Some(t) = jsdate::parse(iso, calendar).filter(|t| (midnight..=now_ms).contains(t)) else { continue };
        if let Some(hour) = out.get_mut(calendar.zoned_parts(t).hour as usize) {
            *hour += 1;
        }
    }
    out
}

pub fn empty_security() -> MachineSecurity {
    MachineSecurity { checked_at: None, status: CheckStatus::Unknown, checks: Vec::new() }
}

/// A temporary file next to it and `rename`: the tray never reads half a file.
pub fn write_json_atomic(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", std::process::id()));
    std::fs::write(&tmp, js::stringify(value))?;
    std::fs::rename(&tmp, path)
}

pub use super::security::Clock;

const STATUSES: [&str; 5] = ["ok", "warn", "problem", "unknown", "info"];
const CHECK_KEYS: [&str; 7] = ["updates", "disk", "access", "antivirus", "pressure", "services", "backup"];

fn clean_msgs(v: &Value) -> Option<Vec<Value>> {
    let mut out = Vec::new();
    for m in v.as_array()? {
        let code = m.as_object()?.get("code")?.as_str()?;
        let params: Map<String, Value> = m["params"]
            .as_object()
            .map(|p| p.iter().filter(|(_, v)| v.is_string() || v.is_number()).map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default();
        out.push(json!({ "code": code, "params": params }));
    }
    Some(out)
}

fn clean_security(v: &Value) -> Option<Value> {
    let status = v["status"].as_str().filter(|s| STATUSES.contains(s))?;
    let mut checks = Vec::new();
    for c in v["checks"].as_array()? {
        let Some(key) = c["key"].as_str().filter(|k| CHECK_KEYS.contains(k)) else { continue };
        let Some(state) = c["status"].as_str().filter(|s| STATUSES.contains(s)) else { continue };
        let mut check = json!({ "key": key, "status": state, "detail": c["detail"].as_str().unwrap_or("") });
        if let Some(msgs) = clean_msgs(&c["msgs"]) {
            check["msgs"] = Value::Array(msgs);
        }
        checks.push(check);
    }
    let checked_at = Some(&v["checked_at"]).filter(|at| at.is_number()).cloned().unwrap_or(Value::Null);
    Some(json!({ "checked_at": checked_at, "status": status, "checks": checks }))
}

/// `GET /api/machines/health` (`routes/machine-health.ts`): the last round,
/// rebuilt field by field. The file also holds history and ssh servers, whose
/// id carries a login and an address: none of that reaches the browser.
pub fn health_answer(file_text: Option<&str>) -> Value {
    let parsed: Value = file_text.and_then(|t| serde_json::from_str(t).ok()).unwrap_or(Value::Null);
    let machines: Vec<Value> = parsed["machines"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let id = m["id"].as_str().filter(|id| !id.starts_with("ssh:"))?;
                    let name = m["name"].as_str()?;
                    let kind = m["kind"].as_str().filter(|k| matches!(*k, "local" | "remote"))?;
                    let security = clean_security(&m["security"])?;
                    Some(json!({ "id": id, "name": name, "kind": kind, "security": security }))
                })
                .collect()
        })
        .unwrap_or_default();
    let at = Some(&parsed["at"]).filter(|at| at.is_number()).cloned().unwrap_or(json!(0));
    json!({ "at": at, "machines": machines })
}

pub trait HealthDeps: Send + Sync {
    fn targets(&self) -> Fut<'_, Vec<HealthTarget>>;
    /// CPU and memory in percent; `None` when the machine does not answer.
    fn read_metrics<'a>(&'a self, target: &'a HealthTarget) -> Fut<'a, Option<(Option<f64>, Option<f64>)>>;
    /// Readings from another source, for the slots the machine did not fill.
    fn external_samples<'a>(&'a self, target: &'a HealthTarget, since_s: i64) -> Fut<'a, Vec<Sample>>;
    /// `None`: no answer, the last result stays.
    fn probe<'a>(&'a self, target: &'a HealthTarget) -> Fut<'a, Option<MachineSecurityReport>>;
    fn attempts_today(&self, since_ms: i64) -> Fut<'_, Vec<CardRun>>;
    /// The machine of the file a card's machine id belongs to; `None`: none.
    fn attribute<'a>(&'a self, machine_id: Option<&'a str>) -> Fut<'a, Option<String>>;
    fn on_round(&self, machines: RoundMachines) -> Fut<'_, Result<(), String>>;
    fn now(&self) -> i64;
    fn calendar(&self) -> &dyn Calendar;
    fn log(&self, line: &str);
}

#[derive(Default)]
struct State {
    loaded: bool,
    /// In the order the machines were first seen, as a JavaScript `Map` keeps them.
    samples: Vec<(String, Vec<Sample>)>,
    security: Vec<(String, MachineSecurity)>,
}

fn get<'a, T>(map: &'a [(String, T)], id: &str) -> Option<&'a T> {
    map.iter().find(|(k, _)| k == id).map(|(_, v)| v)
}

fn set<T>(map: &mut Vec<(String, T)>, id: &str, value: T) {
    match map.iter_mut().find(|(k, _)| k == id) {
        Some(entry) => entry.1 = value,
        None => map.push((id.to_string(), value)),
    }
}

pub struct MachineHealth {
    deps: Arc<dyn HealthDeps>,
    file: PathBuf,
    state_file: PathBuf,
    state: Mutex<State>,
    running: tokio::sync::Mutex<()>,
}

impl MachineHealth {
    pub fn new(deps: Arc<dyn HealthDeps>, file: PathBuf, state_file: PathBuf) -> Self {
        Self { deps, file, state_file, state: Mutex::default(), running: tokio::sync::Mutex::new(()) }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn load(&self) {
        let mut state = self.state();
        if state.loaded {
            return;
        }
        state.loaded = true;
        let Some(saved) = std::fs::read_to_string(&self.state_file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return };
        if saved["version"].as_f64() != Some(HISTORY_FILE_VERSION as f64) {
            return;
        }
        for (id, list) in saved["samples"].as_object().into_iter().flatten() {
            let list = list.as_array().into_iter().flatten().filter_map(|s| serde_json::from_value(s.clone()).ok()).collect();
            set(&mut state.samples, id, list);
        }
        for (id, security) in saved["security"].as_object().into_iter().flatten() {
            if let Ok(security) = serde_json::from_value(security.clone()) {
                set(&mut state.security, id, security);
            }
        }
    }

    /// What the next round would write.
    pub async fn snapshot(&self, targets: &[HealthTarget]) -> Value {
        let now = self.deps.now();
        let calendar = self.deps.calendar();
        let midnight = calendar.start_of_day_ms(now);
        let mut per_machine: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for run in self.deps.attempts_today(midnight).await {
            if let Some(id) = self.deps.attribute(run.machine_id.as_deref()).await.filter(|id| !id.is_empty()) {
                per_machine.entry(id).or_default().push(run.created_at);
            }
        }
        let now_s = now.div_euclid(1000);
        let state = self.state();
        let machines: Vec<Value> = targets
            .iter()
            .map(|t| {
                json!({
                    "id": t.id,
                    "name": t.name,
                    "kind": t.kind,
                    "security": get(&state.security, &t.id).cloned().unwrap_or_else(empty_security),
                    "history": build_history(get(&state.samples, &t.id).map_or(&[][..], Vec::as_slice), now_s),
                    "cards_today": cards_per_hour(per_machine.get(&t.id).map_or(&[][..], Vec::as_slice), now, self.deps.calendar()),
                })
            })
            .collect();
        json!({ "at": now_s, "machines": machines })
    }

    /// One round. A call while one runs waits for it and does nothing else.
    pub async fn tick(&self) {
        let Ok(_round) = self.running.try_lock() else {
            let _ = self.running.lock().await;
            return;
        };
        if let Err(error) = self.run_once().await {
            self.deps.log(&format!("[machines-health] round skipped: {error}"));
        }
    }

    async fn run_once(&self) -> std::io::Result<()> {
        self.load();
        let targets = self.deps.targets().await;
        let now = self.deps.now();
        let now_s = now.div_euclid(1000);
        // The machines are read together: one that does not answer must not delay the others' sample.
        let readings = join_all(targets.iter().map(|t| {
            let due = get(&self.state().security, &t.id).and_then(|s| s.checked_at).is_none_or(|at| now.saturating_sub(at.saturating_mul(1000)) >= SECURITY_EVERY_MS - 30_000);
            Box::pin(async move { tokio::join!(self.deps.read_metrics(t), async { if due { self.deps.probe(t).await } else { None } }) }) as Fut<'_, Reading>
        }))
        .await;
        for (target, (metrics, report)) in targets.iter().zip(readings) {
            let (cpu, mem) = metrics.unwrap_or((None, None));
            let mut state = self.state();
            let list = push_sample(get(&state.samples, &target.id).map_or(&[][..], Vec::as_slice), Sample { t: now_s, cpu, mem });
            set(&mut state.samples, &target.id, list);
            if let Some(report) = report {
                set(&mut state.security, &target.id, MachineSecurity { checked_at: Some(report.checked_at), status: report.status, checks: report.checks });
            }
        }
        let since = now_s - HISTORY_POINTS * STEP_S;
        let external = join_all(targets.iter().map(|t| self.deps.external_samples(t, since))).await;
        {
            let mut state = self.state();
            for (target, extra) in targets.iter().zip(external) {
                if extra.is_empty() {
                    continue;
                }
                let mut list = get(&state.samples, &target.id).cloned().unwrap_or_default();
                for sample in extra {
                    let own = list.iter().find(|x| slot(x.t) == slot(sample.t));
                    if !own.is_some_and(|x| x.cpu.is_some() || x.mem.is_some()) {
                        list = push_sample(&list, sample);
                    }
                }
                set(&mut state.samples, &target.id, list);
            }
            let ids: BTreeSet<&str> = targets.iter().map(|t| t.id.as_str()).collect();
            state.samples.retain(|(id, _)| ids.contains(id.as_str()));
            state.security.retain(|(id, _)| ids.contains(id.as_str()));
        }
        let file = self.snapshot(&targets).await;
        write_json_atomic(&self.file, &file)?;
        let (saved, machines) = {
            let state = self.state();
            let samples: Map<String, Value> = state.samples.iter().map(|(id, l)| (id.clone(), json!(l))).collect();
            let security: Map<String, Value> = state.security.iter().map(|(id, s)| (id.clone(), json!(s))).collect();
            let machines: RoundMachines = targets.iter().map(|t| (t.id.clone(), t.name.clone(), get(&state.security, &t.id).cloned().unwrap_or_else(empty_security))).collect();
            (json!({ "version": HISTORY_FILE_VERSION, "samples": samples, "security": security }), machines)
        };
        write_json_atomic(&self.state_file, &saved)?;
        if let Err(error) = self.deps.on_round(machines).await {
            self.deps.log(&format!("[machines-health] alerts skipped: {error}"));
        }
        Ok(())
    }
}

type Reading = (Option<(Option<f64>, Option<f64>)>, Option<MachineSecurityReport>);

/// `Promise.all`: every future on this task, results in order.
async fn join_all<'a, T>(mut futures: impl Iterator<Item = Fut<'a, T>>) -> Vec<T> {
    let mut pending: Vec<(Option<Fut<'a, T>>, Option<T>)> = futures.by_ref().map(|f| (Some(f), None)).collect();
    std::future::poll_fn(|cx| {
        let mut waiting = false;
        for (future, result) in pending.iter_mut() {
            if let Some(f) = future {
                match f.as_mut().poll(cx) {
                    std::task::Poll::Ready(value) => {
                        *result = Some(value);
                        *future = None;
                    }
                    std::task::Poll::Pending => waiting = true,
                }
            }
        }
        if waiting {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    pending.into_iter().filter_map(|(_, result)| result).collect()
}

/// The loop: a first round after `first_delay`, then one every five minutes.
/// Dropping the handle stops it.
pub struct HealthLoop(tokio::task::JoinHandle<()>);

impl Drop for HealthLoop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub fn start_machine_health(health: Arc<MachineHealth>, first_delay: Duration) -> HealthLoop {
    HealthLoop(tokio::spawn(async move {
        tokio::time::sleep(first_delay).await;
        loop {
            let health = health.clone();
            // A round longer than the step keeps running while the next is due.
            tokio::spawn(async move { health.tick().await });
            tokio::time::sleep(Duration::from_secs(STEP_S as u64)).await;
        }
    }))
}

#[cfg(test)]
mod view_tests {
    use super::*;

    #[test]
    fn an_ssh_server_and_the_history_never_leave() {
        let file = json!({ "at": 5, "machines": [
            { "id": "a", "name": "n", "kind": "local", "history": [1], "security": { "status": "ok", "checks": [{ "key": "disk", "status": "ok", "x": 1 }] } },
            { "id": "ssh:user@host", "name": "host", "kind": "remote", "security": { "status": "ok", "checks": [] } },
        ] });
        let out = health_answer(Some(&file.to_string()));
        assert_eq!(out["machines"].as_array().map(Vec::len), Some(1));
        assert!(out["machines"][0].get("history").is_none());
        assert_eq!(out["machines"][0]["security"]["checks"][0], json!({ "key": "disk", "status": "ok", "detail": "" }));
        assert_eq!(health_answer(None), json!({ "at": 0, "machines": [] }));
    }
}
