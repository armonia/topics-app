//! `shared/usage-amount.ts` as the card ceiling writes it: in Italian, and for
//! work nobody pays per call (a share of an account's week, or tokens). The same
//! words as `server-dispatcher`'s `spend_cap::words`.

use topics_server_core::js;

/// `toLocaleString("it-IT")` with `min..=max` decimals.
fn it_number(n: f64, min: usize, max: usize) -> String {
    let exact = n.abs().to_string();
    let (int, fraction) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut digits: Vec<u8> = int.bytes().chain(fraction.bytes().chain(std::iter::repeat(b'0')).take(max)).collect();
    // `toLocaleString` rounds the shortest decimal form of the double, ties away from zero.
    if fraction.as_bytes().get(max).is_some_and(|d| *d >= b'5') {
        let at = digits.len() - digits.iter().rev().take_while(|d| **d == b'9').count();
        digits[at..].fill(b'0');
        match at.checked_sub(1) {
            Some(last) => digits[last] += 1,
            None => digits.insert(0, b'1'),
        }
    }
    let point = digits.len() - max;
    let mut out = String::from(if n < 0.0 { "-" } else { "" });
    for (i, d) in digits[..point].iter().enumerate() {
        // Italian groups from five digits up.
        if i > 0 && point > 4 && (point - i) % 3 == 0 {
            out.push('.');
        }
        out.push(char::from(*d));
    }
    let keep = digits[point..].iter().rposition(|d| *d != b'0').map_or(0, |last| last + 1).max(min);
    if keep > 0 {
        out.push(',');
        out.extend(digits[point..point + keep].iter().map(|d| char::from(*d)));
    }
    out
}

fn math_round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `quotaShare`.
fn quota_share(pct: f64) -> String {
    if pct < 0.01 {
        return format!("<{}%", it_number(0.01, 2, 2));
    }
    let digits = if math_round(pct * 100.0) >= 100.0 { 1 } else { 2 };
    format!("\u{2248}{}%", it_number(pct, digits, digits))
}

/// `shortTokens`.
fn short_tokens(n: f64) -> String {
    let rounded = math_round(n);
    if rounded >= 999_500.0 {
        format!("{} M", it_number(n / 1e6, 0, 1))
    } else if rounded >= 10_000.0 {
        format!("{} k", js::number(math_round(n / 1e3)))
    } else if rounded >= 1_000.0 {
        format!("{} k", it_number(n / 1e3, 0, 1))
    } else {
        js::number(rounded)
    }
}

fn positive(n: Option<f64>) -> Option<f64> {
    n.filter(|n| n.is_finite() && *n > 0.0)
}

/// `usageWords` of a list price and the tokens behind it.
fn usage_words(list_cents: Option<f64>, points_per_usd: Option<f64>, tokens: Option<f64>) -> Option<String> {
    let pct = positive(list_cents).zip(positive(points_per_usd)).map(|(cents, rate)| cents / 100.0 * rate);
    match pct.filter(|p| p.is_finite()) {
        Some(pct) => Some(format!("{} sett.", quota_share(pct))),
        None => positive(tokens).map(|t| format!("{} token", short_tokens(t))),
    }
}

/// `spendWords`: a spend and the cap it hit in one unit; without a rate the
/// cap is the tokens those cents would have bought at this spend's own mix.
pub fn spend_words(spent_cents: f64, cap_cents: f64, tokens: Option<f64>, points_per_usd: Option<f64>) -> (Option<String>, Option<String>) {
    let spent = usage_words(Some(spent_cents), points_per_usd, tokens);
    if positive(points_per_usd).is_some() {
        return (spent, usage_words(Some(cap_cents), points_per_usd, None));
    }
    let bought = positive(tokens).zip(positive(Some(spent_cents))).map(|(t, cents)| t * cap_cents / cents);
    (spent, usage_words(None, None, bought).map(|cap| format!("\u{2248}{cap}")))
}
