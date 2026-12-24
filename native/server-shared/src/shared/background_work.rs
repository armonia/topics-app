//! `shared/background-work.ts`: what a chat is still waiting on.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskSummary {
    #[serde(rename = "type")]
    pub kind: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wakes: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundWorkDetail {
    pub tasks: Vec<BackgroundTaskSummary>,
    pub last_signal_at: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ListenAddress {
    pub host: String,
    pub port: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceEnd {
    pub at: f64,
    pub exit_code: Option<f64>,
    pub stopped: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunningServiceSummary {
    pub process_id: String,
    pub description: String,
    pub command: String,
    pub listen: Vec<ListenAddress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended: Option<ServiceEnd>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopicServices {
    pub topic_id: String,
    pub session_key: String,
    pub services: Vec<RunningServiceSummary>,
}

const ANY_HOST: [&str; 4] = ["*", "0.0.0.0", "[::]", "::"];

fn port_text(port: f64) -> String {
    topics_server_core::js::number(port)
}

pub fn listen_label(a: &ListenAddress) -> String {
    format!("{}:{}", if a.host == "*" { "0.0.0.0" } else { &a.host }, port_text(a.port))
}

/// Whether other devices can open a server listening on `a`.
pub fn reachable_from_network(a: &ListenAddress) -> bool {
    let host = a.host.strip_prefix('[').unwrap_or(&a.host);
    let host = host.strip_suffix(']').unwrap_or(host);
    let loopback_v4 = host.strip_prefix("::ffff:").unwrap_or(host).starts_with("127.");
    let link_local = {
        let b = host.as_bytes();
        b.len() > 4
            && b[0].eq_ignore_ascii_case(&b'f')
            && b[1].eq_ignore_ascii_case(&b'e')
            && matches!(b[2].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b')
            && b[3].is_ascii_hexdigit()
            && b[4] == b':'
    };
    !(host == "::1" || host == "localhost" || loopback_v4 || link_local)
}

pub const BIND_LOOPBACK_NOTE: &str = "Bind a server to 127.0.0.1, not 0.0.0.0, unless the person wants other devices to reach it: `--host 127.0.0.1`, and through npm `npm run dev -- --host 127.0.0.1` (without the `--` npm keeps the flag).";

pub fn run_script_bind_note(how: &str) -> String {
    format!("run_script passes no flags: when a script's server listens on every interface (`vite --host`), start it {how} instead, as `npm run <script> -- --host 127.0.0.1`.")
}

pub fn listen_url(a: &ListenAddress) -> String {
    let host = if ANY_HOST.contains(&a.host.as_str()) { "127.0.0.1" } else { &a.host };
    format!("http://{host}:{}/", port_text(a.port))
}
