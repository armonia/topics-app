//! The client's settings, with the timings of `ai-bridge-client.ts` and the
//! environment overrides its tests use.

use std::path::PathBuf;
use std::time::Duration;

use crate::bridge::daemon_argv::Launch;
use crate::bridge::platform;
use crate::ports::bridge::BridgeHost;

#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub socket_path: String,
    pub store_dir: PathBuf,
    pub launch: Launch,
    /// `augmentPath()`, handed to the daemon.
    pub daemon_path: String,
    pub ack: Duration,
    pub spawn_ack: Duration,
    pub attach_ack: Duration,
    pub watchdog_every: Duration,
    pub pong_timeout: Duration,
    pub max_ack: Duration,
    pub spawn_late_ack: Duration,
    pub stall_tick: Duration,
    pub stall_forgiveness: Duration,
}

/// `Number(process.env[name]) || fallback`.
fn env_ms(name: &str, fallback: u64) -> Duration {
    let n = std::env::var(name).ok().and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(0.0);
    Duration::from_millis(if n > 0.0 { n as u64 } else { fallback })
}

/// `computeSocketPath`: one per data instance, so a test server never touches
/// the live daemon.
pub fn socket_path(cwd: &str, data_dir: Option<&str>) -> String {
    if let Some(explicit) = std::env::var("TOPICS_AI_BRIDGE_SOCKET").ok().filter(|s| !s.is_empty()) {
        return explicit;
    }
    let basis = match data_dir.filter(|d| !d.is_empty()) {
        Some(dir) => format!("{cwd}\0{dir}"),
        None => cwd.to_owned(),
    };
    platform::ai_bridge_socket_path(&platform::hash8(basis.as_bytes()))
}

impl ClientConfig {
    pub fn new(socket_path: String, store_dir: PathBuf, launch: Launch) -> Self {
        Self {
            socket_path,
            store_dir,
            launch,
            daemon_path: std::env::var("PATH").unwrap_or_default(),
            ack: env_ms("TOPICS_AI_BRIDGE_ACK_MS", 5_000),
            spawn_ack: env_ms("TOPICS_AI_BRIDGE_SPAWN_ACK_MS", 20_000),
            attach_ack: env_ms("TOPICS_AI_BRIDGE_ATTACH_ACK_MS", 15_000),
            watchdog_every: env_ms("TOPICS_AI_BRIDGE_WATCHDOG_MS", 15_000),
            pong_timeout: env_ms("TOPICS_AI_BRIDGE_PONG_MS", 45_000),
            max_ack: env_ms("TOPICS_AI_BRIDGE_MAX_ACK_MS", 90_000),
            spawn_late_ack: env_ms("TOPICS_AI_BRIDGE_SPAWN_LATE_MS", 120_000),
            stall_tick: env_ms("TOPICS_AI_BRIDGE_STALL_TICK_MS", 1_000),
            stall_forgiveness: env_ms("TOPICS_AI_BRIDGE_STALL_FORGIVE_MS", 2_000),
        }
    }

    /// As the server builds it: its own socket and state folder, itself as the daemon.
    pub fn for_server(host: &dyn BridgeHost, launch: Launch) -> Self {
        let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
        let socket = socket_path(&cwd, host.env_data_dir().as_deref());
        let mut config = Self::new(socket, host.state_dir().join("ai-bridge"), launch);
        config.daemon_path = host.augment_path();
        host.register_fleet_socket(&config.socket_path);
        config
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    const NAMES: [&str; 9] = [
        "TOPICS_AI_BRIDGE_ACK_MS",
        "TOPICS_AI_BRIDGE_SPAWN_ACK_MS",
        "TOPICS_AI_BRIDGE_ATTACH_ACK_MS",
        "TOPICS_AI_BRIDGE_WATCHDOG_MS",
        "TOPICS_AI_BRIDGE_PONG_MS",
        "TOPICS_AI_BRIDGE_MAX_ACK_MS",
        "TOPICS_AI_BRIDGE_SPAWN_LATE_MS",
        "TOPICS_AI_BRIDGE_STALL_TICK_MS",
        "TOPICS_AI_BRIDGE_STALL_FORGIVE_MS",
    ];

    /// In a process of its own: the other tests build clients from the same environment.
    #[test]
    fn every_wait_of_the_bridge_is_read_from_its_variable() {
        if std::env::var_os("BRIDGE_ENV_CHILD").is_none() {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child.args(["every_wait_of_the_bridge_is_read_from_its_variable", "--nocapture"]).env("BRIDGE_ENV_CHILD", "1");
            for (at, name) in NAMES.iter().enumerate() {
                child.env(name, (at + 1).to_string());
            }
            let done = child.output().unwrap();
            let said = String::from_utf8_lossy(&done.stdout);
            assert!(done.status.success() && said.contains("1 passed"), "{said}");
            return;
        }
        let c = ClientConfig::new("/s".into(), "/d".into(), Launch { cmd: "d".into(), args: Vec::new() });
        let read = [c.ack, c.spawn_ack, c.attach_ack, c.watchdog_every, c.pong_timeout, c.max_ack, c.spawn_late_ack, c.stall_tick, c.stall_forgiveness];
        assert_eq!(read.map(|d| d.as_millis()), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
}
