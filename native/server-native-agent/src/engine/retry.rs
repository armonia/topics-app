//! `retry.ts`: which failure of an API call deserves another attempt, how long
//! to wait, and the loop that acts on it.

use std::sync::Arc;
use std::time::Duration;

use topics_server_core::js;

use super::text::trim;
use crate::api::AbortSignal;

#[derive(Clone)]
pub struct RetryPolicy {
    /// Attempts in total, the first one included.
    pub max_attempts: u32,
    /// Wait after the first failure; doubles on each following one.
    pub base_ms: u64,
    pub cap_ms: u64,
    /// Multiplier in [0.75, 1], so sessions that failed together do not return together.
    pub jitter: Arc<dyn Fn() -> f64 + Send + Sync>,
}

impl Default for RetryPolicy {
    /// About 11 minutes of attempts at most: long enough to outlive a short incident.
    fn default() -> Self {
        let jitter = || {
            let mut bytes = [0u8; 4];
            // Without randomness the middle of the range is as good as any.
            let random = if getrandom::fill(&mut bytes).is_ok() {
                f64::from(u32::from_le_bytes(bytes)) / 4_294_967_296.0
            } else {
                0.5
            };
            0.75 + random * 0.25
        };
        Self { max_attempts: 28, base_ms: 500, cap_ms: 30_000, jitter: Arc::new(jitter) }
    }
}

/// A `retry-after` asking for more than this is not honoured further.
const RETRY_AFTER_CAP_MS: i64 = 60_000;
/// How many header timeouts one round tolerates before it gives up.
pub const MAX_HEADERS_TIMEOUTS: u32 = 3;

/// What a round can fail with; each variant is one error class of the TypeScript.
#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    /// `ApiHttpError`: a status that is not 2xx. `body` is the API's own answer.
    Http { message: String, status: u16, retry_after_ms: Option<i64>, body: String },
    /// `ApiStreamError`: 200, then an `error` event. `emitted`: something was already shown.
    Stream { message: String, error_type: String, emitted: bool },
    /// `ApiTransportError`, and `ApiHeadersTimeoutError` when `headers_timeout`.
    Transport { message: String, emitted: bool, headers_timeout: bool },
    /// The wait for a retry was cut by a Stop (`AbortError`).
    Aborted(String),
    /// A plain `Error`.
    Other(String),
}

impl ApiError {
    pub fn message(&self) -> &str {
        match self {
            Self::Http { message, .. } | Self::Stream { message, .. } | Self::Transport { message, .. } => message,
            Self::Aborted(message) | Self::Other(message) => message,
        }
    }

    /// The `name` of the error in the TypeScript.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Http { .. } => "ApiHttpError",
            Self::Stream { .. } => "ApiStreamError",
            Self::Transport { headers_timeout: true, .. } => "ApiHeadersTimeoutError",
            Self::Transport { .. } => "ApiTransportError",
            Self::Aborted(_) => "AbortError",
            Self::Other(_) => "Error",
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for ApiError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RetryVerdict {
    Retry { reason: String, retry_after_ms: Option<i64> },
    Reauth { reason: String },
    GiveUp,
}

/// 408, 409, 429 and every 5xx: what the official SDK retries.
pub fn is_transient_status(status: u16) -> bool {
    matches!(status, 408 | 409 | 429) || status >= 500
}

/// `credit_exhausted` is `isCreditExhausted` of the shared rules.
pub fn classify_failure(error: &ApiError, credit_exhausted: &dyn Fn(u16, &str) -> bool) -> RetryVerdict {
    let retry = |reason: String, retry_after_ms| RetryVerdict::Retry { reason, retry_after_ms };
    match error {
        ApiError::Http { message, status, retry_after_ms, body } => {
            if *status == 401 {
                RetryVerdict::Reauth { reason: "API 401".into() }
            } else if credit_exhausted(*status, if body.is_empty() { message } else { body }) {
                retry("API 400 credit exhausted".into(), *retry_after_ms)
            } else if is_transient_status(*status) {
                retry(format!("API {status}"), *retry_after_ms)
            } else {
                RetryVerdict::GiveUp
            }
        }
        // A second round after shown content would append a second copy of it.
        ApiError::Stream { error_type, emitted: false, .. } => match error_type.as_str() {
            "authentication_error" => RetryVerdict::Reauth { reason: "stream authentication_error".into() },
            "overloaded_error" | "api_error" | "rate_limit_error" | "timeout_error" => {
                retry(format!("stream {error_type}"), None)
            }
            _ => RetryVerdict::GiveUp,
        },
        ApiError::Transport { emitted: false, .. } => retry("network".into(), None),
        _ => RetryVerdict::GiveUp,
    }
}

fn number_of(s: &str) -> Option<i64> {
    (!s.is_empty() && s.len() < 10 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
}

/// Days from 1970-01-01 to a civil date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// The HTTP dates of a `retry-after` (IMF-fixdate, RFC 850) and ISO 8601 in
/// UTC. `Date.parse` takes more shapes than these; no server sends them.
fn parse_date(s: &str) -> Option<i64> {
    let at = |y, mo: i64, d: i64, h: i64, mi: i64, sec: i64, ms: i64| {
        let valid = (1..=12).contains(&mo) && (1..=31).contains(&d) && h < 24 && mi < 60 && sec < 60;
        valid.then(|| days_from_civil(y, mo, d) * 86_400_000 + (h * 3600 + mi * 60 + sec) * 1000 + ms)
    };
    let clock = |t: &str| {
        let mut parts = t.split(':');
        Some((number_of(parts.next()?)?, number_of(parts.next()?)?, number_of(parts.next().unwrap_or("0"))?))
    };
    if let Some((date, time)) = s.split_once('T').filter(|_| s.starts_with(|c: char| c.is_ascii_digit())) {
        let mut date = date.split('-');
        let (y, mo, d) = (number_of(date.next()?)?, number_of(date.next()?)?, number_of(date.next()?)?);
        let time = time.strip_suffix('Z')?;
        let (time, fraction) = time.split_once('.').unwrap_or((time, "0"));
        let millis = number_of(&format!("{:0<3}", fraction.get(..fraction.len().min(3))?))?;
        let (h, mi, sec) = clock(time)?;
        return at(y, mo, d, h, mi, sec, millis);
    }
    let words: Vec<&str> = s.split_once(", ")?.1.split([' ', '-']).collect();
    let [day, month, year, time, "GMT"] = words.as_slice() else { return None };
    const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let month = MONTHS.iter().position(|m| month.eq_ignore_ascii_case(m))? as i64 + 1;
    let year = match (year.len(), number_of(year)?) {
        (2, y) if y < 50 => 2000 + y,
        (2, y) => 1900 + y,
        (_, y) => y,
    };
    let (h, mi, sec) = clock(time)?;
    at(year, month, number_of(day)?, h, mi, sec, 0)
}

/// `retry-after` as seconds or as a date, capped.
pub fn parse_retry_after(header: Option<&str>, now_ms: i64) -> Option<i64> {
    let s = trim(header.filter(|h| !h.is_empty())?);
    let digits = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    let seconds = match s.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(s),
    };
    if seconds {
        let ms = (s.parse::<f64>().ok()? * 1000.0 + 0.5).floor();
        return Some(ms.min(RETRY_AFTER_CAP_MS as f64) as i64);
    }
    Some((parse_date(s)? - now_ms).clamp(0, RETRY_AFTER_CAP_MS))
}

/// The wait after `attempt` (1-based); `retry-after` is a floor.
pub fn backoff_ms(attempt: u32, policy: &RetryPolicy, retry_after_ms: Option<i64>) -> i64 {
    let doubled = policy.base_ms as f64 * 2f64.powi(attempt.saturating_sub(1).min(1000) as i32);
    let jittered = (doubled.min(policy.cap_ms as f64) * (policy.jitter)() + 0.5).floor() as i64;
    retry_after_ms.map_or(jittered, |asked| jittered.max(asked))
}

fn abort_error(signal: &AbortSignal) -> ApiError {
    let reason = signal.cause().and_then(|c| serde_json::to_value(c).ok()?.as_str().map(str::to_owned));
    ApiError::Aborted(reason.unwrap_or_else(|| "aborted while waiting to retry".into()))
}

/// A wait that a Stop interrupts.
pub async fn sleep_unless_aborted(ms: i64, signal: Option<&AbortSignal>) -> Result<(), ApiError> {
    let wait = tokio::time::sleep(Duration::from_millis(ms.max(0) as u64));
    let Some(signal) = signal else {
        wait.await;
        return Ok(());
    };
    tokio::select! {
        biased;
        _ = signal.cancelled() => Err(abort_error(signal)),
        _ = wait => Ok(()),
    }
}

/// What reaches the chat when the attempts run out.
pub fn exhausted_message(original: &str, attempts: u32, elapsed_ms: i64) -> String {
    let retries = attempts.saturating_sub(1);
    let times = if retries == 1 { "time" } else { "times" };
    format!("{original} (retried {retries} {times} over {}s without success)", (elapsed_ms + 500) / 1000)
}

/// The argument of `onRetry`.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryNotice {
    pub attempt: u32,
    pub max_attempts: u32,
    pub delay_ms: i64,
    pub reason: String,
}

/// One attempt of a round; the token is the only thing that changes between them.
#[async_trait::async_trait]
pub trait Round: Send {
    type Output: Send;
    async fn run(&mut self, token: &str) -> Result<Self::Output, ApiError>;
}

#[async_trait::async_trait]
pub trait RetryHooks: Send + Sync {
    /// Called once on a 401: a fresh token, or `None` when only /login helps.
    async fn renew_token(&self, stale: &str) -> Result<Option<String>, ApiError>;
    fn on_retry(&self, _notice: RetryNotice) {}
    /// Asked on a 429: the reset time (ms epoch) when the plan's window is spent.
    async fn on_saturated(&self, _token: &str, _retry_after_ms: Option<i64>) -> Option<i64> {
        None
    }
    /// The account is spent: the next one's token, `None` when there is none.
    /// An error ends the round.
    async fn on_account_exhausted(&self, _stale: &str, _until_ms: Option<i64>) -> Result<Option<String>, ApiError> {
        Ok(None)
    }
    /// `isCreditExhausted`.
    fn is_credit_exhausted(&self, status: u16, body: &str) -> bool;
}

/// One round, tried again when the failure is the API's and not ours. `token`
/// is left with the one the next call must use.
pub async fn retry_round<R: Round>(
    round: &mut R,
    token: &mut String,
    policy: &RetryPolicy,
    signal: Option<&AbortSignal>,
    hooks: &dyn RetryHooks,
) -> Result<R::Output, ApiError> {
    let started_at = js::now_ms();
    let mut renewed_once = false;
    let mut headers_timeouts = 0;
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        let error = match round.run(token).await {
            Ok(output) => return Ok(output),
            Err(error) => error,
        };
        if signal.is_some_and(AbortSignal::aborted) {
            return Err(error);
        }
        let verdict = classify_failure(&error, &|status, body| hooks.is_credit_exhausted(status, body));
        if matches!(error, ApiError::Transport { headers_timeout: true, .. }) {
            headers_timeouts += 1;
        }
        if headers_timeouts >= MAX_HEADERS_TIMEOUTS {
            return Err(ApiError::Other(exhausted_message(error.message(), attempt, js::now_ms() - started_at)));
        }
        let notice = |delay_ms, reason: &str| RetryNotice {
            attempt,
            max_attempts: policy.max_attempts,
            delay_ms,
            reason: reason.to_string(),
        };
        let next = attempt + 1;
        let max = policy.max_attempts;

        if let RetryVerdict::Reauth { reason } = &verdict {
            if renewed_once {
                return Err(error);
            }
            renewed_once = true;
            let Some(fresh) = hooks.renew_token(token).await?.filter(|t| !t.is_empty()) else {
                return Err(ApiError::Other(format!(
                    "{error}. The token could not be renewed either: run `claude` → /login once, then retry."
                )));
            };
            *token = fresh;
            eprintln!("[native] {reason}: token renewed, retrying at once (attempt {next}/{max})");
            hooks.on_retry(notice(0, reason));
            continue;
        }

        let (reason, retry_after_ms) = match verdict {
            RetryVerdict::Retry { reason, retry_after_ms } if attempt < max => (reason, retry_after_ms),
            _ => {
                if attempt == 1 {
                    return Err(error);
                }
                let detail = exhausted_message(error.message(), attempt, js::now_ms() - started_at);
                // The status survives: the recovery above the loop keys on it.
                return Err(match error {
                    ApiError::Http { status, retry_after_ms, body, .. } => {
                        ApiError::Http { message: detail, status, retry_after_ms, body }
                    }
                    _ => ApiError::Other(detail),
                });
            }
        };

        // A spent account is not transient: the next one takes the request at once.
        let mut spent_until = None;
        let mut saturation_read = false;
        let mut spent = reason == "API 400 credit exhausted";
        let far = |until: i64| until - js::now_ms() > policy.cap_ms as i64;
        if reason == "API 429" {
            spent_until = hooks.on_saturated(token, retry_after_ms).await;
            saturation_read = true;
            spent = spent_until.is_some_and(far);
        }
        if spent {
            if let Some(fresh) = hooks.on_account_exhausted(token, spent_until).await?.filter(|t| !t.is_empty()) {
                *token = fresh;
                eprintln!("[native] {reason}: account spent, switching to the next one (attempt {next}/{max})");
                hooks.on_retry(notice(0, &reason));
                continue;
            }
        }

        // A spent usage window ends on a clock, not after a backoff: give up
        // with the hour, so whoever resumes the turn waits for it.
        if reason == "API 429" {
            let until = if saturation_read { spent_until } else { hooks.on_saturated(token, retry_after_ms).await };
            if let Some(until) = until.filter(|&u| far(u)) {
                return Err(ApiError::Http {
                    message: format!("API 429: usage window exhausted, resets at {}", js::iso_time(until)),
                    status: 429,
                    retry_after_ms: Some(until - js::now_ms()),
                    body: String::new(),
                });
            }
        }

        let delay_ms = backoff_ms(attempt, policy, retry_after_ms);
        eprintln!("[native] {reason}: retrying in {delay_ms}ms (attempt {next}/{max})");
        hooks.on_retry(notice(delay_ms, &reason));
        sleep_unless_aborted(delay_ms, signal).await?;
    }
}
