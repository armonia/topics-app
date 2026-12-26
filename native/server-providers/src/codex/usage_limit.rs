//! `codex/usage-limit.ts`: the reset instant out of the CLI's own sentence.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::ports::CodexHost;
use crate::core::stop_reason::pattern;

static MARKER: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)you.ve hit your usage limit"));
static TRY_AGAIN_AT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i)try again at[\s\x{FEFF}]+([A-Za-z]+)[\s\x{FEFF}]+([0-9]{1,2})(?:st|nd|rd|th)?,?[\s\x{FEFF}]+([0-9]{4})(?:,?[\s\x{FEFF}]+([0-9]{1,2}):([0-9]{2})[\s\x{FEFF}]*([AP]M))?")
});
const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimit {
    pub until_ms: i64,
    pub reason: &'static str,
}

/// `None` when the message is not the usage wall or its date is not in the
/// future. The CLI prints the reset in the local time of this machine.
pub fn parse_usage_limit(host: &dyn CodexHost, message: &str, now_ms: i64) -> Option<UsageLimit> {
    if !MARKER.is_match(message) {
        return None;
    }
    let found = TRY_AGAIN_AT.captures(message)?;
    let group = |i: usize| found.get(i).map(|m| m.as_str());
    let month_name = group(1)?.to_ascii_lowercase();
    let month = MONTHS.iter().position(|m| Some(*m) == month_name.get(..3))? as u32 + 1;
    let number = |i: usize| group(i).and_then(|v| v.parse::<u32>().ok());
    let hour = match number(4) {
        Some(h) => h % 12 + if group(6)?.eq_ignore_ascii_case("pm") { 12 } else { 0 },
        None => 0,
    };
    let until_ms = host.local_wall_to_ms(i64::from(number(3)?), month, number(2)?, hour, number(5).unwrap_or(0))?;
    (until_ms > now_ms).then_some(UsageLimit { until_ms, reason: "Codex plan usage limit reached" })
}
