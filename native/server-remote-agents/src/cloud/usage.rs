//! The plan's usage windows of one login, from the endpoint the CLI's `/usage`
//! reads (`fetchUsage` of `providers/native/usage-window.ts`, as the cloud calls
//! it: a refused token is not renewed here).

use std::time::Duration;

use serde_json::Value;

use super::http::{Http, HttpRequest};
use super::{js, Log};

pub const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
/// A window is spent when the next request would not fit.
pub const EXHAUSTED_AT: f64 = 99.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct UsageWindow {
    pub utilization: f64,
    pub resets_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Usage {
    pub five_hour: Option<UsageWindow>,
    pub seven_day: Option<UsageWindow>,
}

/// Anything unreadable is `None`.
pub fn parse_usage(json: &Value) -> Usage {
    let window = |key: &str| {
        let w = json.get(key)?;
        Some(UsageWindow {
            utilization: w.get("utilization")?.as_f64()?,
            resets_at_ms: w.get("resets_at").and_then(Value::as_str).and_then(js::parse_iso),
        })
    };
    Usage { five_hour: window("five_hour"), seven_day: window("seven_day") }
}

/// Never fails loudly: a usage endpoint that is down must not decide anything.
pub async fn fetch_usage(http: &dyn Http, url: &str, token: &str, log: &Log) -> Option<Usage> {
    let res = http
        .send(HttpRequest {
            method: "GET",
            url: url.to_owned(),
            headers: vec![("Authorization", format!("Bearer {token}")), ("anthropic-beta", "oauth-2025-04-20".into())],
            body: None,
            timeout: Duration::from_secs(10),
        })
        .await
        .ok()?;
    if res.status == 401 {
        log("[usage] the OAuth token is expired and could not be renewed: the plan usage is unreadable until a new /login");
        return None;
    }
    if !res.ok() {
        log(&format!("[usage] the usage endpoint answered {}: the plan usage is unreadable", res.status));
        return None;
    }
    serde_json::from_str(&res.body).ok().map(|json| parse_usage(&json))
}
