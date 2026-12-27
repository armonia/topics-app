//! The constants of `shared/usage-shapes.ts` (the response shapes are built
//! where they are computed; `shared/person-usage.ts` is in `people`).

pub const QUOTA_LIMIT_UNITS: [&str; 2] = ["pct", "currency"];

/// The steps the menu offers per unit; `None` is "no limit", currency is cents.
pub const QUOTA_LIMIT_CHOICES: [(&str, &[Option<i64>]); 3] = [
    ("pct", &[None, Some(5), Some(10), Some(20), Some(30), Some(40), Some(50), Some(75), Some(100)]),
    ("points", &[None, Some(5), Some(10), Some(15), Some(20), Some(30)]),
    ("currency", &[None, Some(500), Some(1000), Some(2500), Some(5000), Some(10000)]),
];

pub const USAGE_FAMILIES: [&str; 2] = ["personal", "topics"];

pub const QUOTA_SURFACES: [&str; 6] = ["card", "chat", "cardSubagent", "chatSubagent", "single", "outside"];

/// A card or its subagent is automatic; a chat is automatic when the system made
/// it or a channel drives it.
pub fn usage_family(surface: &str, automated_chat: bool) -> &'static str {
    if surface == "card" || surface == "cardSubagent" || automated_chat {
        "topics"
    } else {
        "personal"
    }
}
