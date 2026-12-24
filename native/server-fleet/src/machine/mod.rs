//! See `api::machine`.

// `re!` compiles each pattern once, loops included.
#![allow(clippy::regex_creation_in_loops)]

pub mod agent_title;
pub mod alerts;
pub mod calendar;
pub mod capabilities;
pub mod cpu;
pub mod exposure;
pub mod firewall;
pub mod health;
pub mod health_probes;
pub mod host;
pub mod inputs;
pub mod jsdate;
pub mod local;
pub mod metrics;
pub mod parse;
pub mod providers;
pub mod security;
pub mod settings;
pub mod ssh;
pub mod stop_notice;
pub mod store;

/// `String.prototype.trim`: Unicode white space and the byte order mark.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// A regex literal compiled once. The patterns are constants of this crate.
macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        #[allow(clippy::expect_used)]
        RE.get_or_init(|| regex::Regex::new($pattern).expect("constant pattern"))
    }};
}
pub(crate) use re;
