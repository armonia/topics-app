//! `shared/views-format.ts`: how a view's values read.
//!
//! `Intl.NumberFormat` is reproduced for the two languages the server writes,
//! `it` and `en` (`server/views/view-html.ts`): a locale starting with `it` is
//! Italian, any other is English. The currency symbols and digits below are
//! those of Bun's ICU, checked over every three-letter code by the parity test.

use serde_json::Value;
use topics_server_core::js;

use crate::shared::views_util::get;

const NBSP: char = '\u{a0}';

/// Code, symbol in English, symbol in Italian (empty: the code itself).
const SYMBOLS: &[(&str, &str, &str)] = &[
    ("AUD", "A$", "A$"),
    ("BRL", "R$", ""),
    ("CAD", "CA$", "CA$"),
    ("CNY", "CN¥", "CN¥"),
    ("EUR", "€", "€"),
    ("GBP", "£", "£"),
    ("HKD", "HK$", ""),
    ("ILS", "₪", "₪"),
    ("INR", "₹", ""),
    ("JPY", "¥", ""),
    ("KRW", "₩", ""),
    ("MXN", "MX$", ""),
    ("NZD", "NZ$", "NZ$"),
    ("PHP", "₱", "₱"),
    ("THB", "", "฿"),
    ("TWD", "NT$", ""),
    ("USD", "$", ""),
    ("VND", "₫", ""),
    ("XAF", "FCFA", "FCFA"),
    ("XCD", "EC$", "EC$"),
    ("XCG", "Cg.", "Cf"),
    ("XOF", "F\u{202f}CFA", "F\u{202f}CFA"),
    ("XPF", "CFPF", "CFPF"),
    ("XXX", "¤", "¤"),
];

fn digits_of(code: &str) -> usize {
    match code {
        "CLF" => 4,
        "BHD" | "IQD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        "BIF" | "BYR" | "CLP" | "DJF" | "GNF" | "ISK" | "JPY" | "KMF" | "KRW" | "PYG" | "RWF" | "UGX" | "UYI" | "VND" | "VUV" | "XAF" | "XOF"
        | "XPF" => 0,
        _ => 2,
    }
}

/// The magnitude of `value` with between `min` and `max` decimals, rounded half
/// up on its shortest decimal writing (what ICU does), grouped for the locale.
fn decimal(value: f64, min: usize, max: usize, italian: bool) -> String {
    let written = format!("{:e}", value.abs());
    let (mantissa, exponent) = written.split_once('e').unwrap_or((&written, "0"));
    let mut digits: Vec<u8> = mantissa.bytes().filter(u8::is_ascii_digit).map(|b| b - b'0').collect();
    // Position of the decimal point inside `digits`.
    let mut point = exponent.parse::<i64>().unwrap_or(0) + 1;
    if point < 0 {
        let zeros = point.unsigned_abs() as usize;
        digits.splice(0..0, std::iter::repeat_n(0, zeros));
        point = 0;
    }
    let mut point = point as usize;
    let keep = point + max;
    if digits.len() > keep {
        let up = digits[keep] >= 5;
        digits.truncate(keep);
        if up {
            let mut i = digits.len();
            loop {
                if i == 0 {
                    digits.insert(0, 1);
                    point += 1;
                    break;
                }
                i -= 1;
                if digits[i] == 9 {
                    digits[i] = 0;
                } else {
                    digits[i] += 1;
                    break;
                }
            }
        }
    }
    if digits.len() < point {
        digits.resize(point, 0);
    }
    let mut fraction: Vec<u8> = digits.split_off(point);
    while fraction.len() > min && fraction.last() == Some(&0) {
        fraction.pop();
    }
    fraction.resize(fraction.len().max(min), 0);
    if digits.is_empty() {
        digits.push(0);
    }
    let (group, mark) = if italian { ('.', ',') } else { (',', '.') };
    // Italian groups only from five integer digits on.
    let grouped = digits.len() >= if italian { 5 } else { 4 };
    let mut out = String::new();
    for (i, d) in digits.iter().enumerate() {
        if grouped && i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(group);
        }
        out.push(char::from(b'0' + d));
    }
    if !fraction.is_empty() {
        out.push(mark);
        out.extend(fraction.iter().map(|d| char::from(b'0' + d)));
    }
    out
}

pub fn format_price(amount: f64, currency: &str, locale: &str) -> String {
    if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_alphabetic()) {
        // Not a well-formed currency code: still a price, the code goes after it.
        return format!("{} {currency}", js::number(amount));
    }
    let code = currency.to_ascii_uppercase();
    let italian = locale.starts_with("it");
    let symbol = SYMBOLS
        .iter()
        .find(|s| s.0 == code)
        .map(|s| if italian { s.2 } else { s.1 })
        .filter(|s| !s.is_empty())
        .unwrap_or(&code);
    let max = if amount.fract() == 0.0 { 0 } else { 2 };
    let number = decimal(amount, digits_of(&code).min(max), max, italian);
    let sign = if amount.is_sign_negative() { "-" } else { "" };
    // The one currency Italian writes before the number.
    if italian && code != "ITL" {
        return format!("{sign}{number}{NBSP}{symbol}");
    }
    if italian {
        return format!("{sign}{symbol}{NBSP}{number}");
    }
    let spaced = symbol.ends_with(|c: char| c.is_alphabetic() || c == '.');
    let space = if spaced { NBSP.to_string() } else { String::new() };
    format!("{sign}{symbol}{space}{number}")
}

/// A price with what it covers: "9,25 € a bordo".
pub fn format_price_note(price: &Value, locale: &str) -> String {
    let amount = get(price, "amount").and_then(Value::as_f64).unwrap_or(f64::NAN);
    let currency = get(price, "currency").and_then(Value::as_str).unwrap_or_default();
    let p = format_price(amount, currency, locale);
    match get(price, "note").and_then(Value::as_str).filter(|n| !n.is_empty()) {
        Some(note) => format!("{p} {note}"),
        None => p,
    }
}

/// Minutes as people read them: 45 min, 3 h, 3 h 19.
pub fn format_minutes(min: f64) -> String {
    let m = topics_server_js::round(min);
    if m < 60.0 {
        return format!("{} min", js::number(m));
    }
    let h = (m / 60.0).floor();
    let r = m % 60.0;
    if r != 0.0 {
        format!("{} h {:0>2}", js::number(h), js::number(r))
    } else {
        format!("{} h", js::number(h))
    }
}

/// The text of a table cell, or `None` when the value is missing.
pub fn cell_text(v: &Value, column: &Value, locale: &str) -> Option<String> {
    let unit = get(column, "unit").and_then(Value::as_str);
    let format = get(column, "format").and_then(Value::as_str);
    if let Value::Number(n) = v {
        let n = n.as_f64()?;
        return Some(match format {
            Some("duration") => format_minutes(n),
            Some("price") => format_price(n, unit.unwrap_or("EUR"), locale),
            _ => {
                let sign = if n.is_sign_negative() { "-" } else { "" };
                let number = format!("{sign}{}", decimal(n, 0, 3, locale.starts_with("it")));
                match unit.filter(|u| !u.is_empty()) {
                    Some(unit) => format!("{number} {unit}"),
                    None => number,
                }
            }
        });
    }
    let v = v.as_str()?;
    Some(match unit.filter(|u| !u.is_empty() && format != Some("price")) {
        Some(unit) => format!("{v} {unit}"),
        None => v.to_string(),
    })
}
