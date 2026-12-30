//! How a view's values read (`shared/views-format.ts`). A price, whose words
//! depend on the currency, is `server-shared`'s; the rest is here.

use topics_server_shared::shared::views_format;

use super::html::Language;
use crate::js;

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

pub fn price(amount: f64, currency: &str, language: Language) -> String {
    let locale = match language {
        Language::En => "en",
        Language::It => "it",
    };
    views_format::format_price(amount, currency, locale)
}

/// Minutes as people read them: 45 min, 3 h, 3 h 19.
pub fn minutes(n: f64) -> String {
    let m = topics_server_js::round(n);
    if m < 60.0 {
        return format!("{} min", js::number(m));
    }
    let h = js::number((m / 60.0).floor());
    let r = m % 60.0;
    if r == 0.0 { format!("{h} h") } else { format!("{h} h {r:02.0}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_price_in_any_currency_is_drawn() {
        assert_eq!(price(1500.0, "krw", Language::En), "\u{20a9}1,500");
        assert_eq!(price(2.5, "eur", Language::It), "2,50\u{a0}\u{20ac}");
        assert_eq!(price(3.0, "xyz", Language::En), "XYZ\u{a0}3");
        assert_eq!(price(3.0, "??", Language::En), "3 ??");
    }
}
