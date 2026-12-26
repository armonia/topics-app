//! The quota verdict of the Claude cloud (`cloud-quota.ts`) and its weekly-limit
//! sentence (`cloud-weekly-limit.ts`).

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use chrono::{Datelike, TimeZone, Utc};
use regex::Regex;
use serde_json::Value;

use super::js;

// ── cloud-quota ──

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudQuota {
    Ok,
    Over,
    Unknown,
}

impl CloudQuota {
    pub fn as_str(self) -> &'static str {
        match self {
            CloudQuota::Ok => "ok",
            CloudQuota::Over => "over",
            CloudQuota::Unknown => "unknown",
        }
    }
}

pub const CLOUD_QUOTA_REFRESH_MS: f64 = 60_000.0;
pub const CLOUD_QUOTA_MAX_AGE_MS: f64 = 5.0 * 60_000.0;

/// The verdict's JSON (`{ok:true}` or `{ok:false}`); anything else is unknown.
pub fn parse_cloud_quota(stdout: &str) -> CloudQuota {
    match js::parse_json(stdout).as_ref().map(|v| &v["ok"]) {
        Some(Value::Bool(true)) => CloudQuota::Ok,
        Some(Value::Bool(false)) => CloudQuota::Over,
        _ => CloudQuota::Unknown,
    }
}

/// Runs `<bin> --cloud-quota` for at most 15 seconds; `None` when it failed.
fn run_placement(bin: &Path) -> Option<String> {
    let mut child = std::process::Command::new(bin)
        .arg("--cloud-quota")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut pipe = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        // `execFile` keeps at most 1 MB of output.
        pipe.by_ref().take(1 << 20).read_to_end(&mut out).map(|_| out)
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if started.elapsed() < Duration::from_secs(15) => std::thread::sleep(Duration::from_millis(20)),
            _ => break None,
        }
    };
    let Some(status) = status else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let out = reader.join().ok()?.ok()?;
    status.success().then(|| String::from_utf8_lossy(&out).into_owned())
}

#[derive(Default)]
struct QuotaState {
    last: Option<(f64, CloudQuota)>,
    asked_at: Option<f64>,
    pending: bool,
}

/// Answers from the cache at once and refreshes it on a thread of its own.
pub struct CloudQuotaReader {
    bin: PathBuf,
    state: Arc<Mutex<QuotaState>>,
}

impl CloudQuotaReader {
    pub fn new(bin: PathBuf) -> Self {
        Self { bin, state: Arc::default() }
    }

    /// `TOPICS_PLACEMENT_BIN` (the caller reads it), otherwise the hub's tool.
    pub fn default_bin(overridden: Option<&str>, home: &Path) -> PathBuf {
        overridden.map_or_else(
            || [".claude", "jarvis", "tools", "usage-hub", "bin", "placement"].iter().fold(home.to_path_buf(), |p, s| p.join(s)),
            PathBuf::from,
        )
    }

    pub fn read(&self) -> CloudQuota {
        let now = js::now_ms();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.pending && state.asked_at.is_none_or(|at| now - at >= CLOUD_QUOTA_REFRESH_MS) {
            state.pending = true;
            state.asked_at = Some(now);
            let (bin, shared) = (self.bin.clone(), self.state.clone());
            std::thread::spawn(move || {
                let value = run_placement(&bin).map_or(CloudQuota::Unknown, |out| parse_cloud_quota(&out));
                let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                state.pending = false;
                state.last = Some((js::now_ms(), value));
            });
        }
        match state.last {
            Some((at, value)) if now - at <= CLOUD_QUOTA_MAX_AGE_MS => value,
            _ => CloudQuota::Unknown,
        }
    }
}

// ── cloud-weekly-limit ──

/// The key of this wall in the provider-hold memo.
pub const CLOUD_HOLD_KEY: &str = "claude-cloud";
pub const CLOUD_WEEKLY_LIMIT_FALLBACK_MS: f64 = 60.0 * 60_000.0;

static MARKER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)you.ve hit your (?:weekly|monthly spend) limit").ok());
static RESETS_AT: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)resets\s+([A-Za-z]+)\s+([0-9]{1,2})(?:st|nd|rd|th)?(?:,?\s+([0-9]{4}))?(?:,?\s+(?:at\s+)?([0-9]{1,2})(?::([0-9]{2}))?\s*([ap]m))?\s*(?:\(([^)]*)\))?",
    )
    .ok()
});

/// `(until_ms, reason)` when the message is the weekly-limit wall.
pub fn parse_cloud_weekly_limit(message: &str, now_ms: f64) -> Option<(f64, &'static str)> {
    if !MARKER.as_ref()?.is_match(message) {
        return None;
    }
    let reason = "Claude cloud weekly limit reached";
    let fallback = Some((now_ms + CLOUD_WEEKLY_LIMIT_FALLBACK_MS, reason));
    let Some(m) = RESETS_AT.as_ref()?.captures(message) else { return fallback };
    let name: String = m[1].chars().take(3).collect::<String>().to_ascii_lowercase();
    let month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].iter().position(|n| *n == name);
    let zone = m.get(7).map(|z| z.as_str()).filter(|z| !z.is_empty());
    let Some(month) = month else { return fallback };
    if zone.is_some_and(|z| !z.trim().eq_ignore_ascii_case("utc")) {
        return fallback;
    }
    let number_at = |i: usize| m.get(i).and_then(|g| g.as_str().parse::<i64>().ok());
    let day = number_at(2).unwrap_or(0);
    let hour = number_at(4).map_or(0, |h| h % 12 + if m.get(6).is_some_and(|g| g.as_str().eq_ignore_ascii_case("pm")) { 12 } else { 0 });
    let minute = number_at(5).unwrap_or(0);
    let at = |year: i64| js::utc_ms(year, month as u32, day, hour, minute);
    let this_year = Utc.timestamp_millis_opt(now_ms as i64).single().map_or(1970, |t| i64::from(t.year()));
    let year = number_at(3);
    let mut until = at(year.unwrap_or(this_year));
    if year.is_none() && until.is_some_and(|u| u <= now_ms) {
        until = at(this_year + 1);
    }
    match until {
        Some(until) if until > now_ms => Some((until, reason)),
        _ => fallback,
    }
}
