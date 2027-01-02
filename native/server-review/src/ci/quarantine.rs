//! The state of the CI quarantine (`shared/ci-quarantine.ts`): what its readers
//! in the server need. What enters and leaves it is decided by the scripts of CI.

use serde::Deserialize;
use serde_json::Value;

use super::js;

pub const RELEASE_AFTER_GREENS: i64 = 5;
pub const MAX_ENTRIES: usize = 10;
pub const MAX_AGE_DAYS: i64 = 14;
/// How long a queue red may stand without its repair before somebody is told.
pub const MAX_HOLD_HOURS: i64 = 6;
const HOUR_MS: i64 = 3_600_000;
pub(super) const DAY_MS: i64 = 86_400_000;

/// One quarantined file, or `gate:<name>`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Entry {
    pub id: String,
    /// `flaky` or `intermittent`.
    pub cause: Option<String>,
    /// ISO date it entered.
    pub since: String,
    pub sha: Option<String>,
    pub run: Option<String>,
    pub log: Option<String>,
    /// Who repairs it.
    pub owner: Option<String>,
}

/// The entries of a state; one that cannot be read is empty, which is the strict gate.
pub fn quarantine_entries(text: Option<&str>) -> Vec<Entry> {
    let raw = text.and_then(|t| serde_json::from_str::<Value>(t).ok()).unwrap_or_default();
    let known = |e: &&Value| e["id"].is_string() && e["since"].is_string();
    let field = |e: &Value, name: &str| e[name].as_str().map(str::to_string);
    raw["entries"]
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter(known)
                .map(|e| Entry {
                    id: field(e, "id").unwrap_or_default(),
                    cause: field(e, "cause"),
                    since: field(e, "since").unwrap_or_default(),
                    sha: field(e, "sha"),
                    run: field(e, "run"),
                    log: field(e, "log"),
                    owner: field(e, "owner"),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A test red in the merge queue on independent pull requests. Not an [`Entry`]: nothing retries or spares it.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct QueueRed {
    pub id: String,
    pub since: String,
    pub url: Option<String>,
    pub log: Option<String>,
    pub prs: Option<Vec<u64>>,
    pub runners: Option<Vec<String>>,
    /// `github-hosted`, `self-hosted` or `pc`, when every red seen ran on one kind.
    pub only_on: Option<String>,
}

pub fn queue_reds(text: Option<&str>) -> Vec<QueueRed> {
    let raw = text.and_then(|t| serde_json::from_str::<Value>(t).ok()).unwrap_or_default();
    let known = |q: &&Value| q["id"].is_string() && q["since"].is_string();
    let reds = raw["queue"].as_array().map(Vec::as_slice).unwrap_or_default();
    reds.iter().filter(known).filter_map(|q| serde_json::from_value(q.clone()).ok()).collect()
}

/// The red came back after `after` (the close of its repair card): two groups that share no pull request
/// and no commit, neither reaching the test, showed it again.
pub fn queue_red_returned(text: Option<&str>, test: &str, after: &str) -> bool {
    let raw = text.and_then(|t| serde_json::from_str::<Value>(t).ok()).unwrap_or_default();
    let Some(after) = js::date_parse(after) else { return false };
    fn items(v: &Value) -> &[Value] {
        v.as_array().map_or(&[], Vec::as_slice)
    }
    let clean: Vec<&Value> = items(&raw["queueRuns"])
        .iter()
        .filter(|r| r["at"].as_str().and_then(js::date_parse).is_some_and(|at| at > after))
        .filter(|r| !items(&r["reached"]).iter().any(|t| t == test) && items(&r["reds"]).iter().any(|x| x["test"] == test))
        .collect();
    let share = |a: &Value, b: &Value, field: &str| items(&a[field]).iter().any(|x| items(&b[field]).contains(x));
    clean.iter().enumerate().any(|(i, r)| clean[..i].iter().any(|o| !share(o, r, "members") && !share(o, r, "commits")))
}

/// The queue reds standing longer than the hold cap, with the words a person reads. Not part of
/// [`quarantine_alarms`]: that one turns the main gate red, and a red main would stop the very repair.
pub fn queue_alarms(reds: &[QueueRed], now: i64) -> Vec<(&QueueRed, String)> {
    reds.iter()
        .filter_map(|q| {
            let hours = (now - js::date_parse(&q.since)?).div_euclid(HOUR_MS);
            (hours >= MAX_HOLD_HOURS).then(|| (q, format!("{} è rosso nella merge queue da {hours} ore (tetto {MAX_HOLD_HOURS}) e la cura non è su main", q.id))) // allow-italian: alarm text of a board card
        })
        .collect()
}

/// The cap, in words for a person. Empty: the quarantine is healthy.
pub fn quarantine_alarms(entries: &[Entry], now: i64) -> Vec<String> {
    let mut out = Vec::new();
    if entries.len() > MAX_ENTRIES {
        out.push(format!("{} file in quarantena (tetto {MAX_ENTRIES}): la CI sta nascondendo troppi rossi", entries.len()));
    }
    for e in entries {
        let Some(since) = js::date_parse(&e.since) else { continue };
        let days = (now - since).div_euclid(DAY_MS);
        if days > MAX_AGE_DAYS {
            out.push(format!("{} è in quarantena da {days} giorni (tetto {MAX_AGE_DAYS}): va riparato o tolto", e.id));
        }
    }
    out
}
