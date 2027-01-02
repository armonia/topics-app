//! Retry policy of a round (port of `server/providers/native/retry.ts`): which
//! failure deserves another attempt and how long to wait. Pure decisions, no
//! network, so every branch is a unit test; the loop that acts on the verdict
//! lives in `turn.rs`.
//!
//! A 401 is renewed once through `auth::recover_after_401`: a different token on
//! disk first, else the OAuth refresh under the file lock. A `Wait` on a 429 or
//! on a spent credit is not taken at face value: the loop first reads the plan's
//! windows (`usage.rs`) and moves to the next account (`auth::switch_account`).

use std::time::Duration;

/// Attempts in total, the first included (~10 minutes of waiting).
pub const MAX_ATTEMPTS: u32 = 28;
const BASE_MS: u64 = 500;
/// The longest backoff; a 429 whose end is further away is a spent window, not a wait.
pub const CAP_MS: u64 = 30_000;
/// The reasons the loop asks the plan about, before waiting.
pub const REASON_429: &str = "API 429";
pub const REASON_CREDIT: &str = "API 400 credit exhausted";
pub const REASON_NETWORK: &str = "network";
/// Connections dropped in a row, halfway through an answer, before the turn gives up.
pub const MAX_DROPS: u32 = 3;
/// A `retry-after` asking for more than this is asking us to give up instead.
const RETRY_AFTER_CAP_MS: u64 = 60_000;
/// Header timeouts a round tolerates before it gives up, over the whole round.
pub const MAX_HEADERS_TIMEOUTS: u32 = 3;
/// The wait for response headers, apart from the person's Stop.
pub const HEADERS_TIMEOUT: Duration = Duration::from_secs(90);

/// How a round failed, with what the retry decision reads.
#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    Http { status: u16, retry_after_ms: Option<u64>, body: String, message: String },
    /// The API answered 200 and put an `error` event in the stream.
    Stream { error_type: String, emitted: bool, message: String },
    /// No status, and nothing of the answer yet: the connection failed or dropped. One that
    /// drops later is a round cut short (`sse::Round::dropped`), not a failure.
    Transport { headers_timeout: bool, message: String },
    /// Nothing another attempt could change: the account engine gave up, or every account is spent.
    Final { message: String },
}

impl Failure {
    pub fn message(&self) -> &str {
        match self {
            Failure::Http { message, .. } | Failure::Stream { message, .. } | Failure::Transport { message, .. } | Failure::Final { message } => message,
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    Retry { reason: String, retry_after_ms: Option<u64> },
    Reauth,
    GiveUp,
}

fn is_transient_status(status: u16) -> bool {
    matches!(status, 408 | 409 | 429) || status >= 500
}

/// `isCreditExhausted`: a 400 whose body names the credit balance.
fn credit_exhausted(status: u16, body: &str) -> bool {
    let b = body.to_lowercase();
    status == 400 && (b.contains("credit balance is too low") || contains_purchase_credits(&b) || contains_plans_billing(&b))
}

fn contains_purchase_credits(b: &str) -> bool {
    b.contains("purchase credits") || b.contains("purchase more credits")
}

fn contains_plans_billing(b: &str) -> bool {
    b.contains("plans & billing") || b.contains("plans and billing")
}

pub fn classify(f: &Failure) -> Verdict {
    match f {
        Failure::Final { .. } => Verdict::GiveUp,
        Failure::Http { status, retry_after_ms, body, message } => {
            if *status == 401 {
                return Verdict::Reauth;
            }
            let text = if body.is_empty() { message } else { body };
            if credit_exhausted(*status, text) {
                return Verdict::Retry { reason: REASON_CREDIT.into(), retry_after_ms: *retry_after_ms };
            }
            if is_transient_status(*status) {
                return Verdict::Retry { reason: format!("API {status}"), retry_after_ms: *retry_after_ms };
            }
            Verdict::GiveUp
        }
        Failure::Stream { error_type, emitted, .. } => {
            // Once content reached the handler a second round would append a second copy.
            if *emitted {
                return Verdict::GiveUp;
            }
            match error_type.as_str() {
                "authentication_error" => Verdict::Reauth,
                "overloaded_error" | "api_error" | "rate_limit_error" | "timeout_error" => {
                    Verdict::Retry { reason: format!("stream {error_type}"), retry_after_ms: None }
                }
                _ => Verdict::GiveUp,
            }
        }
        Failure::Transport { .. } => Verdict::Retry { reason: REASON_NETWORK.into(), retry_after_ms: None },
    }
}

/// `parseRetryAfter`: seconds or an HTTP date, both capped.
pub fn parse_retry_after(header: Option<&str>, now: u64) -> Option<u64> {
    let s = header?.trim();
    let ms = match s.parse::<f64>().ok().filter(|n| n.is_finite() && *n >= 0.0) {
        Some(secs) => (secs * 1000.0).round() as u64,
        None => http_date_ms(s)?.saturating_sub(now),
    };
    Some(ms.min(RETRY_AFTER_CAP_MS))
}

/// An HTTP date in the one form servers may send (`Tue, 22 Dec 2026 07:00:00 GMT`), in epoch milliseconds.
fn http_date_ms(s: &str) -> Option<u64> {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let fields: Vec<&str> = s.split_once(", ")?.1.split(' ').collect();
    let [day, month, year, time, "GMT"] = fields[..] else { return None };
    let month = MONTHS.iter().position(|m| *m == month)? + 1;
    crate::usage::instant_ms(&format!("{year}-{month:02}-{day:0>2}T{time}Z"))
}

/// Wait after `attempt` (1-based, the one that just failed); `jitter` in [0.75, 1].
/// `retry-after` is a floor.
pub fn backoff_ms(attempt: u32, retry_after_ms: Option<u64>, jitter: f64) -> u64 {
    let exp = CAP_MS.min(BASE_MS.saturating_mul(1u64 << (attempt.saturating_sub(1)).min(20)));
    let jittered = (exp as f64 * jitter).round() as u64;
    retry_after_ms.map_or(jittered, |r| jittered.max(r))
}

pub fn exhausted_message(original: &str, attempts: u32, elapsed_ms: u64) -> String {
    let retries = attempts.saturating_sub(1);
    let plural = if retries == 1 { "time" } else { "times" };
    format!("{original} (retried {retries} {plural} over {}s without success)", (elapsed_ms as f64 / 1000.0).round() as u64)
}

/// What the loop does next after a failed attempt.
#[derive(Debug, PartialEq)]
pub enum Action {
    /// Read the credential again and try at once; gives up if nothing new is there.
    Reauth { attempt: u32, reason: String },
    /// Wait `delay_ms`, announce it, try again.
    Wait { attempt: u32, delay_ms: u64, reason: String },
    /// The round is over, with this message (and the HTTP status when it had one).
    Fail { message: String },
}

/// The state of one round's attempts (`retryRound`).
#[derive(Default)]
pub struct Attempts {
    attempt: u32,
    renewed_once: bool,
    headers_timeouts: u32,
}

impl Attempts {
    pub fn new() -> Self {
        Attempts { attempt: 0, ..Default::default() }
    }

    pub fn on_failure(&mut self, f: &Failure, elapsed_ms: u64, jitter: f64) -> Action {
        self.attempt += 1;
        let attempt = self.attempt;
        let message = f.message().to_string();
        if matches!(f, Failure::Transport { headers_timeout: true, .. }) {
            self.headers_timeouts += 1;
        }
        if self.headers_timeouts >= MAX_HEADERS_TIMEOUTS {
            return Action::Fail { message: exhausted_message(&message, attempt, elapsed_ms) };
        }
        match classify(f) {
            Verdict::Reauth => {
                if self.renewed_once {
                    return Action::Fail { message };
                }
                self.renewed_once = true;
                Action::Reauth { attempt, reason: if matches!(f, Failure::Stream { .. }) { "stream authentication_error".into() } else { "API 401".into() } }
            }
            Verdict::GiveUp => Action::Fail { message: if attempt == 1 { message } else { exhausted_message(&message, attempt, elapsed_ms) } },
            Verdict::Retry { reason, retry_after_ms } => {
                if attempt >= MAX_ATTEMPTS {
                    return Action::Fail { message: if attempt == 1 { message } else { exhausted_message(&message, attempt, elapsed_ms) } };
                }
                Action::Wait { attempt, delay_ms: backoff_ms(attempt, retry_after_ms, jitter), reason }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(status: u16, body: &str) -> Failure {
        Failure::Http { status, retry_after_ms: None, body: body.into(), message: format!("API {status}: {body}") }
    }

    #[test]
    fn transient_statuses_retry_and_request_errors_do_not() {
        for s in [408, 409, 429, 500, 502, 529] {
            assert!(matches!(classify(&http(s, "")), Verdict::Retry { .. }), "{s}");
        }
        for s in [400, 403, 404, 413, 422] {
            assert_eq!(classify(&http(s, "")), Verdict::GiveUp, "{s}");
        }
        assert_eq!(classify(&http(401, "")), Verdict::Reauth);
    }

    #[test]
    fn a_400_for_credit_is_retried_like_a_saturated_429() {
        let v = classify(&http(400, "Your credit balance is too low to access the API"));
        assert_eq!(v, Verdict::Retry { reason: "API 400 credit exhausted".into(), retry_after_ms: None });
    }

    #[test]
    fn stream_errors_retry_only_before_content() {
        let f = |t: &str, emitted| Failure::Stream { error_type: t.into(), emitted, message: "m".into() };
        assert!(matches!(classify(&f("overloaded_error", false)), Verdict::Retry { .. }));
        assert_eq!(classify(&f("overloaded_error", true)), Verdict::GiveUp);
        assert_eq!(classify(&f("authentication_error", false)), Verdict::Reauth);
        assert_eq!(classify(&f("invalid_request_error", false)), Verdict::GiveUp);
    }

    #[test]
    fn a_connection_dropped_before_any_content_is_tried_again() {
        assert!(matches!(classify(&Failure::Transport { headers_timeout: false, message: "m".into() }), Verdict::Retry { .. }));
    }

    #[test]
    fn retry_after_is_seconds_or_a_date_and_capped() {
        let at = |header| parse_retry_after(Some(header), 1_797_951_840_000); // 2026-12-22T15:04:00Z
        assert_eq!(at("2"), Some(2_000));
        assert_eq!(at("1.5"), Some(1_500));
        assert_eq!(at("3600"), Some(60_000));
        assert_eq!(at("Tue, 22 Dec 2026 15:04:05 GMT"), Some(5_000));
        assert_eq!(at("Tue, 22 Dec 2026 15:03:00 GMT"), Some(0));
        assert_eq!(at("Wed, 23 Dec 2026 15:04:05 GMT"), Some(60_000));
        assert_eq!(at("soon"), None);
        assert_eq!(parse_retry_after(None, 0), None);
    }

    #[test]
    fn backoff_doubles_to_the_cap_and_retry_after_is_a_floor() {
        assert_eq!(backoff_ms(1, None, 1.0), 500);
        assert_eq!(backoff_ms(2, None, 1.0), 1_000);
        assert_eq!(backoff_ms(7, None, 1.0), 30_000);
        assert_eq!(backoff_ms(40, None, 1.0), 30_000);
        assert_eq!(backoff_ms(1, None, 0.75), 375);
        assert_eq!(backoff_ms(1, Some(5_000), 1.0), 5_000);
        assert_eq!(backoff_ms(7, Some(1_000), 1.0), 30_000);
    }

    #[test]
    fn the_loop_waits_then_gives_up_with_the_count() {
        let mut a = Attempts::new();
        assert_eq!(a.on_failure(&http(529, ""), 0, 1.0), Action::Wait { attempt: 1, delay_ms: 500, reason: "API 529".into() });
        for _ in 2..MAX_ATTEMPTS {
            assert!(matches!(a.on_failure(&http(529, ""), 0, 1.0), Action::Wait { .. }));
        }
        match a.on_failure(&http(529, "x"), 61_000, 1.0) {
            Action::Fail { message } => assert!(message.ends_with("(retried 27 times over 61s without success)"), "{message}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_first_failure_that_is_final_keeps_its_own_message() {
        let mut a = Attempts::new();
        assert_eq!(a.on_failure(&http(400, "bad"), 0, 1.0), Action::Fail { message: "API 400: bad".into() });
    }

    #[test]
    fn a_401_renews_once_and_the_second_is_real() {
        let mut a = Attempts::new();
        assert!(matches!(a.on_failure(&http(401, ""), 0, 1.0), Action::Reauth { .. }));
        assert!(matches!(a.on_failure(&http(401, ""), 0, 1.0), Action::Fail { .. }));
    }

    #[test]
    fn three_header_timeouts_end_the_round_even_with_other_failures_between() {
        let t = Failure::Transport { headers_timeout: true, message: "no headers".into() };
        let mut a = Attempts::new();
        assert!(matches!(a.on_failure(&t, 0, 1.0), Action::Wait { .. }));
        assert!(matches!(a.on_failure(&http(503, ""), 0, 1.0), Action::Wait { .. }));
        assert!(matches!(a.on_failure(&t, 0, 1.0), Action::Wait { .. }));
        assert!(matches!(a.on_failure(&t, 0, 1.0), Action::Fail { .. }));
    }
}
