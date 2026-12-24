//! How a view's values read (`shared/views-format.ts`). The words of
//! `Intl.NumberFormat` for the two languages of a view, checked against Bun for
//! the currencies listed; another currency is left to Bun.

use super::html::Language;
use super::NotOurs;
use crate::js;

const NBSP: char = '\u{a0}';

/// Code, the sign in English, the sign in Italian.
const CURRENCIES: &[(&str, &str, &str)] = &[
    ("EUR", "€", "€"),
    ("USD", "$", "USD"),
    ("GBP", "£", "£"),
    ("CHF", "CHF", "CHF"),
    ("JPY", "¥", "JPY"),
    ("SEK", "SEK", "SEK"),
    ("NOK", "NOK", "NOK"),
    ("DKK", "DKK", "DKK"),
    ("PLN", "PLN", "PLN"),
    ("CZK", "CZK", "CZK"),
    ("CNY", "CN¥", "CN¥"),
    ("CAD", "CA$", "CA$"),
    ("AUD", "A$", "A$"),
    ("INR", "₹", "INR"),
    ("BRL", "R$", "BRL"),
    ("HKD", "HK$", "HKD"),
];

/// The magnitude of `n` with between `min` and `max` decimals, halves away from
/// zero on the shortest digits of the number, grouped as the language groups.
fn decimal(n: f64, min: usize, max: usize, language: Language) -> String {
    let shortest = format!("{}", n.abs());
    let (whole, fraction) = shortest.split_once('.').unwrap_or((&shortest, ""));
    let mut digits: Vec<u8> = whole.bytes().chain(fraction.bytes().chain(std::iter::repeat(b'0')).take(max)).collect();
    if fraction.as_bytes().get(max).is_some_and(|d| *d >= b'5') {
        let mut i = digits.len();
        loop {
            if i == 0 {
                digits.insert(0, b'1');
                break;
            }
            i -= 1;
            if digits[i] == b'9' {
                digits[i] = b'0';
            } else {
                digits[i] += 1;
                break;
            }
        }
    }
    let (whole, fraction) = digits.split_at(digits.len() - max);
    let kept = fraction.iter().rposition(|d| *d != b'0').map_or(0, |i| i + 1).max(min);
    // Italian groups from five figures, English from four.
    let (group, point, from) = match language {
        Language::En => (',', '.', 4),
        Language::It => ('.', ',', 5),
    };
    let mut out = String::new();
    for (i, d) in whole.iter().enumerate() {
        if i > 0 && whole.len() >= from && (whole.len() - i) % 3 == 0 {
            out.push(group);
        }
        out.push(*d as char);
    }
    if kept > 0 {
        out.push(point);
        out.extend(fraction[..kept].iter().map(|d| *d as char));
    }
    out
}

fn sign(n: f64) -> &'static str {
    if n.is_sign_negative() { "-" } else { "" }
}

/// A number cell: at most three decimals.
pub fn number(n: f64, language: Language) -> String {
    format!("{}{}", sign(n), decimal(n, 0, 3, language))
}

pub fn price(amount: f64, currency: &str, language: Language) -> Result<String, NotOurs> {
    if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_alphabetic()) {
        // Not a code at all: the figure and what was written.
        return Ok(format!("{} {currency}", js::number(amount)));
    }
    let code = currency.to_ascii_uppercase();
    let (_, english, italian) = CURRENCIES.iter().find(|c| c.0 == code).ok_or(NotOurs)?;
    let (min, max) = if amount.fract() == 0.0 {
        (0, 0)
    } else {
        (if code == "JPY" { 0 } else { 2 }, 2)
    };
    let figure = decimal(amount, min, max, language);
    Ok(match language {
        Language::En => {
            let space = if english.chars().all(|c| c.is_ascii_alphabetic()) { NBSP.to_string() } else { String::new() };
            format!("{}{english}{space}{figure}", sign(amount))
        }
        Language::It => format!("{}{figure}{NBSP}{italian}", sign(amount)),
    })
}

/// Minutes as people read them: 45 min, 3 h, 3 h 19.
pub fn minutes(n: f64) -> String {
    let m = (n + 0.5).floor();
    if m < 60.0 {
        return format!("{} min", js::number(m));
    }
    let h = js::number((m / 60.0).floor());
    let r = m % 60.0;
    if r == 0.0 { format!("{h} h") } else { format!("{h} h {r:02.0}") }
}
