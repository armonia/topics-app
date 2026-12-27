//! `server/services/topics-check-daily.ts`: once a day the three voices are
//! recomputed over 24 hours and one model call reads what counts cannot. This
//! crate is the writer of `topics_check_daily`. The ten-minute timer is the
//! caller's: see [`CHECK_EVERY_MS`].

use std::collections::HashSet;
use std::sync::OnceLock;

use indexmap::IndexMap;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{params, Connection};

use super::topics_check::*;
use super::topics_check_cures::{Opened, PerfCard};
use super::topics_check_perf::*;
use super::util::{js_head, parse_date, round1, row, rows, text};
use crate::ports::DailyHost;

const DAY_MS: i64 = 24 * 3_600_000;
const BASELINE_DAYS: i64 = 7;
const MAX_ITEMS: usize = 20;
const MAX_ERROR_ROWS: i64 = 5000;
pub const DEFAULT_DAILY_HOUR: u32 = 7;
const MODEL_TIMEOUT_MS: i64 = 120_000;
const STALE_MARGIN_MS: i64 = 60_000;
pub const CHECK_EVERY_MS: i64 = 10 * 60_000;
pub const FIRST_CHECK_DELAY_MS: i64 = 60_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailySettings {
    pub hour: u32,
    pub model: String,
    pub perf_logs: Vec<String>,
    pub ci_repo: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfRef {
    pub key: String,
    pub card_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyVerdict {
    pub day: String,
    pub at: i64,
    /// `green`, `red` or `unread`.
    pub color: String,
    pub reason: Option<String>,
    pub line: String,
    pub card_id: Option<String>,
    /// `capped` or `failed`.
    pub card_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perf: Option<Vec<PerfRef>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Listed<T> {
    pub items: Vec<T>,
    pub more: usize,
}

fn listed<T>(mut all: Vec<T>) -> Listed<T> {
    let more = all.len().saturating_sub(MAX_ITEMS);
    all.truncate(MAX_ITEMS);
    Listed { items: all, more }
}

pub fn parse_daily_settings(raw: Option<&str>) -> DailySettings {
    let o: Value = raw.filter(|r| !r.is_empty()).and_then(|r| serde_json::from_str(r).ok()).unwrap_or(Value::Null);
    let hour = o.get("dailyHour").and_then(Value::as_f64).filter(|h| h.fract() == 0.0 && (0.0..=23.0).contains(h));
    DailySettings {
        hour: hour.map_or(DEFAULT_DAILY_HOUR, |h| h as u32),
        model: text(&o, "dailyModel").map(|m| m.trim().to_string()).unwrap_or_default(),
        perf_logs: o.get("perfLogs").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter(|p| !p.trim().is_empty()).map(str::to_string).collect(),
        ci_repo: text(&o, "ciRepo").map(|m| m.trim().to_string()).unwrap_or_default(),
    }
}

/// The setting wins, else the provider's cheap tier, else its own default.
pub fn model_for(provider: &str, setting: &str) -> Option<String> {
    if !setting.is_empty() {
        return Some(setting.to_string());
    }
    (provider == "claude-code").then(|| "claude-haiku-4-5".to_string())
}

struct Normalizers {
    steps: Vec<(Regex, &'static str)>,
}

fn normalizers() -> Option<&'static Normalizers> {
    static CELL: OnceLock<Option<Normalizers>> = OnceLock::new();
    CELL.get_or_init(|| {
        let table: [(&str, &str); 8] = [
            (r#"[A-Za-z]:\\[^\s"'`]+|(?:/[A-Za-z0-9_.@~-]+){2,}"#, "<path>"),
            (r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{12,}", "#"),
            (r"(?i)(?-u:\b)[0-9a-f]{12,}(?-u:\b)", "#"),
            // A quoted run keeps its quotes: one alternative per quote, no back reference.
            (r#"(")[^"\n]*?"|(')[^'\n]*?'|(`)[^`\n]*?`"#, "${1}${1}${2}${2}${3}${3}"),
            (r":[0-9]{2,5}(?-u:\b)", ":#"),
            (r"(?i)(?-u:\b)[0-9]+(?:\.[0-9]+)?\s?(?:ms|s|sec|min|h|[kmg]?i?b)(?-u:\b)", "#"),
            (r"[0-9]{4,}", "#"),
            (r"\s+", " "),
        ];
        let steps = table.iter().map(|(p, r)| Regex::new(p).map(|re| (re, *r))).collect::<Result<Vec<_>, _>>().ok()?;
        Some(Normalizers { steps })
    })
    .as_ref()
}

/// Text without what changes from one occurrence to the next.
fn normalize(line: &str) -> String {
    let mut out = line.to_string();
    for (pattern, replacement) in normalizers().map(|n| n.steps.as_slice()).unwrap_or(&[]) {
        out = pattern.replace_all(&out, *replacement).into_owned();
    }
    out.trim().to_string()
}

/// One error line as a signature.
pub fn error_signature(category: &str, title: &str, detail: Option<&str>) -> String {
    let head = js_head(&normalize(title), 80).to_string();
    let rest = detail.filter(|d| !d.is_empty()).map(|d| format!(" | {}", js_head(&normalize(d), 120))).unwrap_or_default();
    format!("{category}: {head}{rest}")
}

#[derive(Debug, Clone, Serialize)]
pub struct Signature {
    pub signature: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewErrors {
    pub items: Vec<Signature>,
    pub more: usize,
    pub baseline_days: i64,
}

/// The signatures of the last 24 hours that are not in the 7 days before.
pub fn new_error_signatures(db: &Connection, now: i64) -> Result<NewErrors, String> {
    let found = rows(
        db,
        "SELECT category, title, detail, timestamp FROM activity_log WHERE level = 'error' AND timestamp >= ? ORDER BY timestamp DESC LIMIT ?",
        params![iso_time(now - (BASELINE_DAYS + 1) * DAY_MS), MAX_ERROR_ROWS],
    )?;
    let day_start = now - DAY_MS;
    let mut before = HashSet::new();
    let mut today: IndexMap<String, usize> = IndexMap::new();
    for r in &found {
        let signature = error_signature(text(r, "category").unwrap_or_default(), text(r, "title").unwrap_or_default(), text(r, "detail"));
        if text(r, "timestamp").and_then(parse_date).is_some_and(|t| t >= day_start) {
            *today.entry(signature).or_default() += 1;
        } else {
            before.insert(signature);
        }
    }
    let oldest = row(db, "SELECT MIN(timestamp) AS t FROM activity_log", [])?.and_then(|r| text(&r, "t").and_then(parse_date));
    let baseline_days = oldest.map_or(0, |o| (day_start - o).div_euclid(DAY_MS).clamp(0, BASELINE_DAYS));
    let mut fresh: Vec<Signature> = today.into_iter().filter(|(s, _)| !before.contains(s)).map(|(signature, count)| Signature { signature, count }).collect();
    fresh.sort_by(|a, b| b.count.cmp(&a.count));
    let l = listed(fresh);
    Ok(NewErrors { items: l.items, more: l.more, baseline_days })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub name: String,
    pub last_status: String,
    pub last_reason: Option<String>,
}

/// Enabled scheduled jobs no declared proof covers.
pub fn jobs_without_proof(db: &Connection, proof_names: &[String]) -> Result<Listed<Job>, String> {
    let found = rows(
        db,
        "SELECT j.name AS name, COALESCE((SELECT r.status FROM scheduled_job_runs r WHERE r.job_id = j.id ORDER BY r.created_at DESC LIMIT 1), 'never ran') AS lastStatus, (SELECT r.reason FROM scheduled_job_runs r WHERE r.job_id = j.id ORDER BY r.created_at DESC LIMIT 1) AS lastReason FROM scheduled_jobs j WHERE j.enabled = 1 AND j.shadow = 0 AND j.deleted_at IS NULL ORDER BY j.name",
        [],
    )?;
    let jobs = found
        .iter()
        .map(|r| Job {
            name: text(r, "name").unwrap_or_default().into(),
            last_status: text(r, "lastStatus").unwrap_or_default().into(),
            last_reason: text(r, "lastReason").map(str::to_string),
        })
        .filter(|j| !proof_names.contains(&j.name))
        .collect();
    Ok(listed(jobs))
}

#[derive(Debug, Clone, Serialize)]
pub struct StuckItem {
    pub id: String,
    pub hours: f64,
    pub cause: String,
}

pub fn stuck_with_cause(last: Option<&Sample>) -> Listed<StuckItem> {
    listed(last.map_or(&[][..], |s| &s.stuck).iter().map(|c| StuckItem { id: c.id.clone(), hours: round1(c.hours), cause: cause_text(&c.cause).into() }).collect())
}

pub struct PromptInput<'a> {
    pub voices: &'a [Voice],
    pub errors: &'a NewErrors,
    pub jobs: &'a Listed<Job>,
    pub stuck: &'a Listed<StuckItem>,
    pub language: Option<&'a str>,
    pub perf: &'a [String],
}

fn section(title: &str, lines: Vec<String>, more: usize) -> String {
    let body = if lines.is_empty() { "(none)".to_string() } else { lines.join("\n") };
    let tail = if more > 0 { format!("\n...and {more} more") } else { String::new() };
    format!("## {title}\n{body}{tail}")
}

pub fn build_prompt(input: &PromptInput) -> String {
    let language = match input.language.filter(|l| !l.is_empty()) {
        Some(code) => format!("the language with code \"{code}\""),
        None => "English".into(),
    };
    let mut parts = vec![
        "You read the daily health report of a task-board server. Decide if something needs an investigation today.".to_string(),
        format!("Answer with ONE line only: GREEN or RED (in English), then a colon and a sentence of at most 25 words written in {language}."),
        "RED only for a pattern that costs work (a new error that repeats, a job that fails, cards stuck for one cause); noise is GREEN.".to_string(),
        String::new(),
        section(
            "Voices over 24 hours",
            input
                .voices
                .iter()
                .map(|v| {
                    let cause = v.cause.as_deref().filter(|c| !c.is_empty()).map(|c| format!(" ({c})")).unwrap_or_default();
                    format!("{}: {}, {}{cause}", v.id, if v.red { "red" } else { "green" }, v.detail)
                })
                .collect(),
            0,
        ),
        section("Error signatures never seen in the 7 days before", input.errors.items.iter().map(|e| format!("{}x {}", e.count, e.signature)).collect(), input.errors.more),
    ];
    if input.errors.baseline_days < BASELINE_DAYS {
        parts.push(format!("Note: the log holds only {} full day(s) before the last 24 hours, so \"never seen\" is relative to that.", input.errors.baseline_days));
    }
    parts.push(section(
        "Scheduled jobs without a proof, last outcome",
        input
            .jobs
            .items
            .iter()
            .map(|j| {
                let why = j.last_reason.as_deref().filter(|r| !r.is_empty()).map(|r| format!(" ({r})")).unwrap_or_default();
                format!("{}: {}{why}", j.name, j.last_status)
            })
            .collect(),
        input.jobs.more,
    ));
    if !input.perf.is_empty() {
        parts.push(format!("## Performance voices already opened as cure cards\n{}", input.perf.join("\n")));
    }
    parts.push(section(
        "Stuck cards, with the cause written by the 5-minute round",
        input.stuck.items.iter().map(|c| format!("{}: {} h, {}", c.id, super::util::num(c.hours), c.cause)).collect(),
        input.stuck.more,
    ));
    parts.join("\n")
}

/// `GREEN: ...` or `RED: ...`; anything else is not a verdict.
pub fn parse_verdict(answer: &str) -> Option<(&'static str, String)> {
    let first = answer.split('\n').map(str::trim).find(|l| !l.is_empty())?;
    let color = ["green", "red"].into_iter().find(|c| first.get(..c.len()).is_some_and(|h| h.eq_ignore_ascii_case(c)))?;
    let rest = &first[color.len()..];
    if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    let rest = rest.trim_start();
    let rest = rest.strip_prefix([':', '-']).unwrap_or(rest).trim();
    Some((color, js_head(rest, 240).to_string()))
}

fn verdict_json(v: &DailyVerdict) -> Result<String, String> {
    serde_json::to_value(v).map(|v| stringify(&v)).map_err(|e| e.to_string())
}

fn parse_row(json: &str) -> Result<DailyVerdict, String> {
    serde_json::from_str(json).map_err(|e| e.to_string())
}

pub fn read_latest_verdict(db: &Connection) -> Result<Option<DailyVerdict>, String> {
    row(db, "SELECT verdict_json FROM topics_check_daily ORDER BY day DESC LIMIT 1", [])?.map(|r| parse_row(text(&r, "verdict_json").unwrap_or_default())).transpose()
}

fn unread(day: &str, now: i64) -> DailyVerdict {
    DailyVerdict { day: day.into(), at: now, color: "unread".into(), reason: None, line: String::new(), card_id: None, card_note: None, perf: None }
}

/// Claims today's reading before anything slow runs.
fn claim(db: &Connection, day: &str, now: i64, stale_after: i64) -> Result<bool, String> {
    let said = |e: topics_server_core::rusqlite::Error| e.to_string();
    let claimed = |reason: &str| verdict_json(&DailyVerdict { reason: Some(reason.into()), ..unread(day, now) });
    if db.execute("INSERT OR IGNORE INTO topics_check_daily (day, verdict_json) VALUES (?, ?)", params![day, claimed("reading")?]).map_err(said)? > 0 {
        return Ok(true);
    }
    let Some(old) = row(db, "SELECT verdict_json FROM topics_check_daily WHERE day = ?", params![day])? else { return Ok(false) };
    let stored = text(&old, "verdict_json").unwrap_or_default();
    let v = parse_row(stored)?;
    let lost = v.color == "unread" && matches!(v.reason.as_deref(), Some("reading" | "interrupted")) && now - v.at > stale_after;
    if !lost {
        return Ok(false);
    }
    let taken = db.execute("UPDATE topics_check_daily SET verdict_json = ? WHERE day = ? AND verdict_json = ?", params![claimed("interrupted")?, day, stored]).map_err(said)?;
    Ok(taken > 0)
}

/// Opens the investigation and cure cards: see `topics_check_cures`.
pub trait DailyCards {
    fn open_daily(&self, inv: &InvestigationSettings, title: &str, body: &str) -> Result<Opened, String>;
    fn open_perf(&self, inv: &InvestigationSettings, finding: &PerfCard) -> Result<Opened, String>;
}

/// One daily round. `None` before the hour or when the day has its reading.
/// Blocking: the proofs, the logs and the model call happen in it.
pub fn run_daily<H: DailyHost + Sync>(db: &Connection, host: &H, cards: Option<&dyn DailyCards>) -> Result<Option<DailyVerdict>, String> {
    let now = host.now();
    let raw = host.topics_check_setting();
    let daily = parse_daily_settings(raw.as_deref());
    let check = parse_settings(raw.as_deref());
    let language = host.output_language();
    let (hour, day) = host.zoned_hour_day(now);
    if hour < daily.hour {
        return Ok(None);
    }
    let proof_timeout = (check.thresholds.check_timeout_sec * 1000.0) as i64;
    if !claim(db, &day, now, proof_timeout + MODEL_TIMEOUT_MS + STALE_MARGIN_MS)? {
        return Ok(None);
    }
    let mut verdict = unread(&day, now);
    // The performance voices come first and never depend on the model.
    let mut findings: Vec<PerfFinding> = Vec::new();
    let mut perf: Vec<PerfRef> = Vec::new();
    if let Some(cards) = cards {
        let input = read_perf_input(&host.topics_home(), &daily.perf_logs, now);
        findings = perf_findings(&input, &PERF_THRESHOLDS);
        if !daily.ci_repo.is_empty() {
            findings.extend(ci_abstentions(&daily.ci_repo, &|path| host.github_get(path)));
        }
        for f in &findings {
            let card = cards.open_perf(&check.investigation, &PerfCard { key: &f.key, title: &f.title, body: &f.body });
            perf.push(PerfRef { key: f.key.clone(), card_id: card.ok().and_then(|c| c.card_id) });
        }
    }
    if !perf.is_empty() {
        verdict.perf = Some(perf);
    }
    let mut prompt = String::new();
    let mut asked = || -> Result<Option<(&'static str, String)>, String> {
        let samples = read_samples(db, now - DAY_MS - SAMPLE_INTERVAL_MS)?;
        let proofs = run_proofs(&check.checks, check.thresholds.check_timeout_sec, host, "daily");
        let last_at = samples.iter().fold(0, |a, s| a.max(s.at));
        let last_index = samples.iter().position(|s| s.at == last_at);
        let last = last_index.and_then(|i| samples.get(i)).cloned();
        let mut with_proofs: Vec<Sample> = samples.iter().enumerate().filter(|(i, _)| Some(*i) != last_index).map(|(_, s)| s.clone()).collect();
        let mut merged = last.clone().unwrap_or(Sample { at: now, ..Default::default() });
        let mut checks = merged.checks.take().unwrap_or_default();
        checks.extend(proofs);
        merged.checks = Some(checks);
        with_proofs.push(merged);
        let mut over_a_day = check.clone();
        over_a_day.thresholds.seats_window_hours = 24.0;
        let day_voices = voices(&with_proofs, &over_a_day);
        let names: Vec<String> = check.checks.iter().map(|c| c.name.clone()).collect();
        let titles: Vec<String> = findings.iter().map(|f| f.title.clone()).collect();
        prompt = build_prompt(&PromptInput {
            voices: &day_voices,
            errors: &new_error_signatures(db, now)?,
            jobs: &jobs_without_proof(db, &names)?,
            stuck: &stuck_with_cause(last.as_ref()),
            language: language.as_deref(),
            perf: &titles,
        });
        let provider = host.provider().ok_or("no model connected")?;
        let model = model_for(&provider, &daily.model);
        Ok(parse_verdict(&host.complete(&prompt, model.as_deref(), MODEL_TIMEOUT_MS)?))
    };
    match asked() {
        Ok(Some((color, line))) => {
            verdict.color = color.into();
            verdict.line = line;
        }
        Ok(None) => verdict.reason = Some("unreadable".into()),
        Err(error) => {
            verdict.reason = Some("unreachable".into());
            verdict.line = js_head(&error, 240).to_string();
        }
    }
    if verdict.color == "red" {
        if let Some(cards) = cards {
            let title = js_head(&format!("Topics check: {}", verdict.line), 120).to_string();
            match cards.open_daily(&check.investigation, &title, &prompt) {
                Ok(opened) => {
                    verdict.card_id = opened.card_id;
                    if opened.outcome == "capped" {
                        verdict.card_note = Some("capped".into());
                    }
                }
                Err(_) => verdict.card_note = Some("failed".into()),
            }
        }
    }
    db.execute("UPDATE topics_check_daily SET verdict_json = ? WHERE day = ?", params![verdict_json(&verdict)?, day]).map_err(|e| e.to_string())?;
    Ok(Some(verdict))
}
