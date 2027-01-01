//! The optional health checks (`machine-health-probes.ts`): memory pressure,
//! user services, backup. Absent where they do not apply.

use std::collections::HashMap;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::security::{clip, coded, msg, unknown, why_no_answer, Round};
use super::{js_trim, jsdate, re};
use crate::api::machine::{CheckStatus, RunResult, SecurityCheck};
use crate::ports::machine::Calendar;

const BACKUP_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_AGENTS: usize = 64;
const SIGTERM_STATUS: i64 = -15;
/// launchd keeps the status of the LAST exit while the new run is alive: past this age that failure no longer counts.
const SETTLED_UPTIME_S: u64 = 600;

fn succeeded(r: &RunResult) -> bool {
    !r.missing && !r.timed_out && r.code == Some(0)
}

async fn pressure(r: &Round) -> Option<SecurityCheck> {
    r.env.machine_health.as_ref().filter(|s| s.history_days > 0)?;
    let text = r.read_file(&r.env.pressure.history_path(&r.env.app_data_dir)).await;
    Some(r.env.pressure.check(text.as_deref().filter(|t| !t.is_empty()), r.now().div_euclid(1000)))
}

#[derive(Debug, Clone, Serialize)]
pub struct LaunchctlRow {
    pub pid: Option<i64>,
    pub status: Option<i64>,
    pub label: String,
}

pub fn parse_launchctl_list(text: &str) -> Vec<LaunchctlRow> {
    text.split('\n')
        .filter_map(|line| {
            let c = re!(r"^(-|[0-9]+)\t(-|-?[0-9]+)\t(\S.*)$").captures(line)?;
            Some(LaunchctlRow { pid: c[1].parse().ok(), status: c[2].parse().ok(), label: js_trim(&c[3]).to_string() })
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserAgent {
    pub label: String,
    pub program: Option<String>,
    pub keep_alive: bool,
}

/// A plist converted to JSON; `None` without a label.
pub fn agent_from_plist(json: &Value) -> Option<UserAgent> {
    let label = json.get("Label")?.as_str()?.to_string();
    let program = json.get("Program").and_then(Value::as_str).or_else(|| json.get("ProgramArguments")?.as_array()?.first()?.as_str()).map(str::to_string);
    let keep_alive = matches!(json.get("KeepAlive"), Some(Value::Bool(true) | Value::Object(_) | Value::Array(_)));
    Some(UserAgent { label, program, keep_alive })
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicesFindings {
    pub crash_loop: Vec<String>,
    pub missing: Vec<String>,
    pub loaded: usize,
}

/// `ps -o pid=,etime=`: seconds up per pid; `etime` is `[[dd-]hh:]mm:ss`.
fn parse_ps_uptimes(text: &str) -> HashMap<i64, u64> {
    text.split('\n')
        .filter_map(|line| {
            let c = re!(r"^\s*([0-9]+)\s+(?:(?:([0-9]+)-)?([0-9]+):)?([0-9]+):([0-9]+)\s*$").captures(line)?;
            let part = |i: usize| c.get(i).and_then(|m| m.as_str().parse::<u64>().ok()).unwrap_or(0);
            Some((c[1].parse().ok()?, ((part(2) * 24 + part(3)) * 60 + part(4)) * 60 + part(5)))
        })
        .collect()
}

pub fn services_findings(rows: &[LaunchctlRow], agents: &[UserAgent], exists: impl Fn(&str) -> bool) -> ServicesFindings {
    let by_label: HashMap<&str, &LaunchctlRow> = rows.iter().map(|r| (r.label.as_str(), r)).collect();
    let mut out = ServicesFindings::default();
    for agent in agents {
        let Some(row) = by_label.get(agent.label.as_str()) else { continue };
        out.loaded += 1;
        if agent.program.as_deref().is_some_and(|p| p.starts_with('/') && !exists(p)) {
            out.missing.push(agent.label.clone());
            continue;
        }
        if agent.keep_alive && row.status.is_some_and(|s| s != 0 && s != SIGTERM_STATUS) {
            out.crash_loop.push(agent.label.clone());
        }
    }
    out
}

pub fn services_check(f: &ServicesFindings) -> SecurityCheck {
    for (list, what, code) in [(&f.missing, "Servizi senza eseguibile", "services.missing"), (&f.crash_loop, "Servizi che ripartono e falliscono", "services.crashLoop")] {
        if !list.is_empty() {
            let names = list.join(", ");
            return coded("services", CheckStatus::Warn, clip(&format!("{what}: {names}")), vec![msg(code, json!({ "n": list.len(), "names": names }))]);
        }
    }
    coded("services", CheckStatus::Ok, format!("{} servizi utente regolari", f.loaded), vec![msg("services.ok", json!({ "n": f.loaded }))])
}

/// `posix.join` for the shapes used here.
fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    re!(r"/{2,}").replace_all(&joined, "/").into_owned()
}

/// Drops the suspects whose current run has settled. An age that cannot be read leaves the last exit in charge.
async fn forget_settled(r: &Round, rows: &[LaunchctlRow], suspects: &mut Vec<String>) {
    let pid_of = |label: &str| rows.iter().find(|row| row.label == label).and_then(|row| row.pid);
    let pids = suspects.iter().filter_map(|l| pid_of(l)).map(|p| p.to_string()).collect::<Vec<_>>().join(",");
    if pids.is_empty() {
        return;
    }
    let ps = r.run(&["ps", "-o", "pid=,etime=", "-p", &pids]).await;
    if succeeded(&ps) {
        let uptimes = parse_ps_uptimes(&ps.stdout);
        suspects.retain(|l| pid_of(l).and_then(|p| uptimes.get(&p)).is_none_or(|up| *up < SETTLED_UPTIME_S));
    }
}

async fn services(r: &Round) -> Option<SecurityCheck> {
    if r.env.platform != "darwin" {
        return None;
    }
    let dir = join(&[&r.env.home_dir, "Library", "LaunchAgents"]);
    let files: Vec<String> = r.env.io.list_dir(dir.clone()).await?.into_iter().filter(|f| f.ends_with(".plist")).take(MAX_AGENTS).collect();
    if files.is_empty() {
        return None;
    }
    let list = r.run(&["launchctl", "list"]).await;
    if !succeeded(&list) {
        return Some(unknown("services", "Servizi", why_no_answer(&list)));
    }
    let mut agents = Vec::new();
    for file in files {
        let answer = r.run(&["plutil", "-convert", "json", "-o", "-", &join(&[&dir, &file])]).await;
        if succeeded(&answer) {
            agents.extend(serde_json::from_str::<Value>(&answer.stdout).ok().and_then(|v| agent_from_plist(&v)));
        }
    }
    let mut present: HashMap<String, bool> = HashMap::new();
    for program in agents.iter().filter_map(|a| a.program.as_ref()).filter(|p| p.starts_with('/')) {
        if !present.contains_key(program) {
            let found = r.env.io.mtime_ms(program.clone()).await.is_some();
            present.insert(program.clone(), found);
        }
    }
    let rows = parse_launchctl_list(&list.stdout);
    let mut findings = services_findings(&rows, &agents, |p| present.get(p).copied().unwrap_or(true));
    forget_settled(r, &rows, &mut findings.crash_loop).await;
    Some(services_check(&findings))
}

/// Epoch seconds, epoch milliseconds or a date.
pub fn parse_backup_time(line: &str, calendar: &dyn Calendar) -> Option<i64> {
    let t = js_trim(line);
    if re!(r"^[0-9]{10}(\.[0-9]+)?$").is_match(t) {
        return t.parse::<f64>().ok().map(|n| (n * 1000.0).floor() as i64);
    }
    if re!(r"^[0-9]{13}$").is_match(t) {
        return t.parse().ok();
    }
    jsdate::parse(t, calendar)
}

pub fn backup_verdict(r: &RunResult, max_age_hours: u32, now_ms: i64, calendar: &dyn Calendar) -> SecurityCheck {
    if r.timed_out {
        return coded("backup", CheckStatus::Warn, "Controllo del backup senza risposta in tempo", vec![crate::api::machine::CheckMsg { code: "backup.timeout".into(), params: None }]);
    }
    if r.missing || r.code != Some(0) {
        let (text, param) = r.code.map_or(("?".to_string(), Value::from("?")), |c| (c.to_string(), Value::from(c)));
        return coded("backup", CheckStatus::Warn, clip(&format!("Controllo del backup fallito (uscita {text})")), vec![msg("backup.failed", json!({ "code": param }))]);
    }
    if max_age_hours == 0 {
        return coded("backup", CheckStatus::Ok, "Backup verificato", vec![crate::api::machine::CheckMsg { code: "backup.ok".into(), params: None }]);
    }
    let last = r.stdout.split('\n').map(js_trim).rfind(|l| !l.is_empty()).unwrap_or("");
    let Some(at) = parse_backup_time(last, calendar) else {
        return unknown("backup", "Backup", "risposta non riconosciuta");
    };
    let hours = now_ms.saturating_sub(at).div_euclid(3_600_000).max(0);
    let status = if now_ms.saturating_sub(at) > i64::from(max_age_hours) * 3_600_000 { CheckStatus::Warn } else { CheckStatus::Ok };
    coded("backup", status, format!("Ultimo backup di {hours} ore fa"), vec![msg("backup.age", json!({ "hours": hours }))])
}

async fn backup(r: &Round) -> Option<SecurityCheck> {
    let settings = r.env.machine_health.as_ref().filter(|s| !s.backup_check_command.is_empty())?;
    let shell: &[&str] = if r.env.platform == "win32" { &["cmd.exe", "/d", "/s", "/c"] } else { &["/bin/sh", "-c"] };
    let argv = shell.iter().map(|s| s.to_string()).chain([settings.backup_check_command.clone()]).collect();
    let answer = r.run_within(argv, Some(BACKUP_TIMEOUT)).await;
    Some(backup_verdict(&answer, settings.backup_max_age_hours, r.now(), r.env.calendar.as_ref()))
}

/// In a fixed order.
pub(crate) async fn optional_checks(r: &Round) -> Vec<SecurityCheck> {
    let (a, b, c) = tokio::join!(pressure(r), services(r), backup(r));
    [a, b, c].into_iter().flatten().collect()
}
