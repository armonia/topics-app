//! How a view's values read (`shared/views-format.ts`): the words are `server-shared`'s.

use serde_json::{json, Value};
use topics_server_shared::shared::views_format;

use super::html::Language;

fn locale(language: Language) -> &'static str {
    match language {
        Language::En => "en",
        Language::It => "it",
    }
}

/// A number cell: at most three decimals.
pub fn number(n: f64, language: Language) -> String {
    // A finite number always has a text.
    views_format::cell_text(&json!(n), &Value::Null, locale(language)).unwrap_or_default()
}

pub fn price(amount: f64, currency: &str, language: Language) -> String {
    views_format::format_price(amount, currency, locale(language))
}

pub use topics_server_shared::shared::views_format::format_minutes as minutes;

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
