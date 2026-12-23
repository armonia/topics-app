//! The account engine behind a loopback base URL (port of its half of
//! `base-url.ts`): with every account capped it parks a request before any
//! header and logs `cap-hold` with the end of the wait; when that runs out it
//! logs `cap-exhausted` and answers 429 in the same tick. Its dashboard says
//! which of the two a silent or refused request met. An engine that cannot be
//! read within 3 s decides nothing.

use serde_json::Value;
use std::time::Duration;

const DASHBOARD_URL: &str = "http://127.0.0.1:3335";
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);
/// A hold logged this long before our request was sent still counts: the log is not instant.
const CLOCK_SLACK_MS: u64 = 2_000;
/// How fresh a `cap-exhausted` must be to be the verdict behind the 429 we just got.
const EXHAUSTED_FRESH_MS: u64 = 5_000;

/// Where the engine reports, or none when the base URL is not on this machine.
pub fn dashboard(base_url: &str) -> Option<String> {
    let url = reqwest::Url::parse(base_url).ok()?;
    if !matches!(url.host_str()?, "127.0.0.1" | "localhost" | "[::1]") {
        return None;
    }
    let named = std::env::var("TOPICS_SWITCHBOARD_URL").unwrap_or_default();
    if named.is_empty() && std::env::var("TOPICS_E2E").as_deref() == Ok("1") {
        return None;
    }
    let base = if named.trim().is_empty() { DASHBOARD_URL } else { named.trim() };
    Some(base.trim_end_matches('/').to_string())
}

/// The engine's recent events (`engineEvents`); none when it cannot be read.
async fn events(client: &reqwest::Client, dashboard: Option<&str>) -> Vec<Value> {
    let Some(base) = dashboard else { return Vec::new() };
    let read = async {
        let res = client.get(format!("{base}/api/proxy-status")).timeout(STATUS_TIMEOUT).send().await.ok()?.error_for_status().ok()?;
        serde_json::from_slice::<Value>(&res.bytes().await.ok()?).ok()
    };
    read.await.and_then(|mut v| v["recentEvents"].as_array_mut().map(std::mem::take)).unwrap_or_default()
}

fn at(event: &Value, kind: &str) -> Option<u64> {
    if event["type"] != kind { None } else { event["ts"].as_f64().map(|t| t as u64) }
}

/// `engineHoldUntil`: the end of the latest hold logged since `since`, 0 when there is none.
/// The event names no request, so the caller asks once.
pub async fn hold_until(client: &reqwest::Client, dashboard: Option<&str>, since: u64) -> u64 {
    let events = events(client, dashboard).await;
    let ends = events.iter().filter(|e| at(e, "cap-hold").is_some_and(|ts| ts + CLOCK_SLACK_MS >= since));
    ends.filter_map(|e| e["until"].as_f64()).fold(0, |latest, until| latest.max(until as u64))
}

/// `engineJustGaveUp`: did the 429 that arrived at `answered` come from a hold that ran out?
pub async fn just_gave_up(client: &reqwest::Client, dashboard: Option<&str>, since: u64, answered: u64) -> bool {
    let from = since.max(answered.saturating_sub(EXHAUSTED_FRESH_MS)).saturating_sub(CLOCK_SLACK_MS);
    let to = answered + CLOCK_SLACK_MS / 2;
    events(client, dashboard).await.iter().any(|e| at(e, "cap-exhausted").is_some_and(|ts| (from..=to).contains(&ts)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_base_url_on_this_machine_has_an_engine() {
        assert!(dashboard("https://api.anthropic.com").is_none());
        assert!(dashboard("not a url").is_none());
    }
}
