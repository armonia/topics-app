//! `shared/test-time-slack.ts`: how much wider a test's time window is on a
//! loaded machine.

use crate::ports::js_text;

pub const TIME_SLACK_ENV: &str = "TOPICS_TEST_TIME_SLACK";
pub const MAX_TIME_SLACK: f64 = 4.0;
const SLACK_PER_PRESSURE: f64 = 2.0;

fn clamp(n: f64) -> f64 {
    if !n.is_finite() {
        return 1.0;
    }
    // `Math.round`: halves go up.
    (n.clamp(1.0, MAX_TIME_SLACK) * 10.0 + 0.5).floor() / 10.0
}

/// `Number(text)` for a trimmed text; `None` for NaN and the infinities.
fn number_of(text: &str) -> Option<f64> {
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = text.strip_prefix(prefix).or_else(|| text.strip_prefix(&prefix.to_uppercase())) {
            if digits.is_empty() {
                return None;
            }
            return digits
                .chars()
                .try_fold(0.0, |n, c| Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?)))
                .filter(|n: &f64| n.is_finite());
        }
    }
    if !text.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) {
        return None;
    }
    text.parse::<f64>().ok().filter(|n| n.is_finite())
}

/// The forced value of the env, `None` when there is none to honour.
pub fn parse_forced_slack(raw: Option<&str>) -> Option<f64> {
    let n = number_of(js_text::trim(raw?))?;
    (n > 0.0).then(|| clamp(n))
}

/// The factor for a machine at `load` with `cores` cores; `forced` wins.
pub fn time_slack(load: f64, cores: f64, forced: Option<&str>) -> f64 {
    if let Some(forced) = parse_forced_slack(forced) {
        return forced;
    }
    // `Math.max` keeps a NaN, `f64::max` would drop it.
    let cores = if cores.is_nan() { f64::NAN } else { cores.max(1.0) };
    let load = if load.is_nan() { f64::NAN } else { load.max(0.0) };
    if !load.is_finite() {
        return 1.0;
    }
    clamp(load / cores * SLACK_PER_PRESSURE)
}

/// `n.toFixed(1)`: the exact decimal value, halves up.
fn to_fixed_1(n: f64) -> String {
    if !n.is_finite() || n.abs() >= 1e21 {
        return topics_server_core::js::number(n);
    }
    let exact = format!("{:.80}", n.abs());
    let Some((whole, fraction)) = exact.split_once('.') else { return exact };
    let mut digits: Vec<u8> = whole.bytes().chain(fraction.bytes().take(1)).collect();
    if fraction.as_bytes().get(1).is_some_and(|d| *d >= b'5') {
        let mut at = digits.len();
        loop {
            if at == 0 {
                digits.insert(0, b'1');
                break;
            }
            at -= 1;
            if digits[at] == b'9' {
                digits[at] = b'0';
            } else {
                digits[at] += 1;
                break;
            }
        }
    }
    let last = digits.pop().unwrap_or(b'0');
    let sign = if n < 0.0 { "-" } else { "" };
    format!("{sign}{}.{}", String::from_utf8_lossy(&digits), char::from(last))
}

/// The one line a runner prints for a whole run.
pub fn time_slack_note(slack: f64, load: f64, cores: f64) -> String {
    let cores = if cores.is_nan() { f64::NAN } else { cores.max(1.0) };
    let cores = if cores.is_nan() { "NaN".into() } else { topics_server_core::js::number(cores) };
    format!("time slack x{}, load {}/{cores}", to_fixed_1(slack), to_fixed_1(load))
}
