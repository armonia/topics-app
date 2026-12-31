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

pub(crate) use topics_server_js::js_trim;

/// A regex literal compiled once. The patterns are constants of this crate.
macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        #[allow(clippy::expect_used)]
        RE.get_or_init(|| regex::Regex::new($pattern).expect("constant pattern"))
    }};
}
pub(crate) use re;
