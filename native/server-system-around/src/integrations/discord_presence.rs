//! `server/services/discord-presence.ts`: the state machine behind the status.
//!
//! No thread of its own: whoever wires it calls [`Presence::tick`] every
//! [`Presence::refresh`]. A dropped wire is noticed at the next tick, where the
//! original notices it on the socket event.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};

use super::discord_activity::{build_activity, PresenceSnapshot};
use super::discord_ipc::{activity_ack, handshake, Connection, Connector};
use super::jsx;

pub const DEFAULT_LARGE_IMAGE_ENV: &str = "DISCORD_PRESENCE_IMAGE";
pub const CLIENT_ID_ENV: &str = "DISCORD_CLIENT_ID";

#[derive(Debug, Clone)]
pub struct PresenceSettings {
    pub enabled: bool,
    pub level: String,
    pub language: String,
}

pub trait PresenceSource: Send {
    fn snapshot(&self) -> PresenceSnapshot;
    fn settings(&self) -> PresenceSettings;
    fn now_ms(&self) -> i64;
}

/// The Discord application and picture come from the configuration: the
/// original carries an application id and an image address in the source.
#[derive(Debug, Clone)]
pub struct PresenceConfig {
    pub client_id: String,
    pub large_image: Option<String>,
    pub candidates: Option<Vec<PathBuf>>,
    pub refresh: Duration,
    pub handshake_timeout: Duration,
}

impl PresenceConfig {
    pub fn from_env(env: &jsx::Env, default_client_id: &str, default_image: &str) -> Self {
        let read = |k: &str| env.get(k).map(|v| jsx::trim(v).to_string());
        PresenceConfig {
            // `??`: an empty variable is kept, as in the original.
            client_id: read(CLIENT_ID_ENV).unwrap_or_else(|| default_client_id.to_string()),
            large_image: Some(read(DEFAULT_LARGE_IMAGE_ENV).filter(|v| !v.is_empty()).unwrap_or_else(|| default_image.to_string())),
            candidates: None,
            refresh: Duration::from_millis(15_000),
            handshake_timeout: Duration::from_millis(4_000),
        }
    }
}

fn retry_ms(code: &str) -> i64 {
    match code {
        "no_socket" => 30_000,
        "handshake_refused" => 300_000,
        _ => 60_000,
    }
}

pub struct Presence<S: PresenceSource> {
    source: S,
    config: PresenceConfig,
    connect: Connector,
    socket: Option<Connection>,
    connection: &'static str,
    last_error: Option<String>,
    last_published_at: Option<i64>,
    published: Option<Value>,
    published_key: String,
    application_name: Option<String>,
    next_attempt_at: i64,
    nonce: u64,
}

impl<S: PresenceSource> Presence<S> {
    pub fn new(source: S, config: PresenceConfig, connect: Connector) -> Self {
        Presence {
            source,
            config,
            connect,
            socket: None,
            connection: "off",
            last_error: None,
            last_published_at: None,
            published: None,
            published_key: String::new(),
            application_name: None,
            next_attempt_at: 0,
            nonce: 0,
        }
    }

    pub fn refresh(&self) -> Duration {
        self.config.refresh
    }

    pub fn source(&self) -> &S {
        &self.source
    }

    fn drop_socket(&mut self) {
        if self.socket.take().is_some() {
            self.published_key.clear();
            self.published = None;
            self.application_name = None;
        }
    }

    fn listen(&mut self, wait: Duration) {
        let Some(socket) = &mut self.socket else { return };
        let drained = socket.drain(wait);
        for frame in &drained.frames {
            if let Some((Some(name), _)) = activity_ack(frame) {
                if !name.is_empty() {
                    self.application_name = Some(name);
                }
            }
        }
        if let Some(why) = drained.closed {
            self.drop_socket();
            self.connection = "connecting";
            self.last_error = Some(format!("filo caduto ({})", jsx::head16(&why, 120)));
        }
    }

    fn ensure_connected(&mut self) -> bool {
        if self.socket.is_some() {
            return true;
        }
        if self.source.now_ms() < self.next_attempt_at {
            return false;
        }
        self.connection = "connecting";
        let candidates = match &self.config.candidates {
            Some(list) => list.clone(),
            None => super::discord_ipc::existing_candidates(&std::env::vars().collect()),
        };
        match handshake(&self.config.client_id, &candidates, &self.connect, self.config.handshake_timeout) {
            Ok(socket) => {
                self.socket = Some(socket);
                self.connection = "connected";
                self.last_error = None;
                self.next_attempt_at = 0;
                true
            }
            Err(error) => {
                self.connection = if error.code == "no_socket" { "no_discord" } else { "error" };
                self.next_attempt_at = self.source.now_ms() + retry_ms(error.code);
                self.last_error = Some(error.message);
                false
            }
        }
    }

    fn write(&mut self, activity: Option<Value>) {
        let Some(socket) = &mut self.socket else { return };
        let key = activity.as_ref().map(topics_server_core::js::stringify).unwrap_or_else(|| "__clear__".into());
        if key == self.published_key {
            return;
        }
        let now = self.source.now_ms();
        let nonce = format!("topics-{now}-{}", self.nonce);
        self.nonce += 1;
        match socket.send_activity(std::process::id(), activity.as_ref().unwrap_or(&Value::Null), &nonce) {
            Ok(()) => {
                self.published_key = key;
                self.published = activity;
                self.last_published_at = Some(now);
                self.listen(Duration::from_millis(50));
            }
            Err(error) => {
                self.last_error = Some(format!("scrittura fallita: {error}"));
                self.drop_socket();
                self.connection = "error";
            }
        }
    }

    pub fn tick(&mut self) {
        self.listen(Duration::from_millis(1));
        let settings = self.source.settings();
        if !settings.enabled {
            if self.socket.is_some() {
                self.write(None);
                self.drop_socket();
            }
            self.connection = "off";
            self.last_error = None;
            self.published = None;
            return;
        }
        if !self.ensure_connected() {
            return;
        }
        let activity = self.preview(Some(&settings.level));
        self.write(activity);
    }

    pub fn stop(&mut self) {
        if self.socket.is_some() {
            self.write(None);
            self.drop_socket();
        }
        self.connection = "off";
    }

    pub fn status(&self) -> Value {
        let settings = self.source.settings();
        json!({
            "enabled": settings.enabled,
            "level": settings.level,
            "connection": self.connection,
            "user": self.socket.as_ref().map(|s| s.user.clone()).unwrap_or(Value::Null),
            "lastError": self.last_error,
            "lastPublishedAt": self.last_published_at,
            "applicationName": self.application_name,
            "activity": self.published,
        })
    }

    pub fn preview(&self, level: Option<&str>) -> Option<Value> {
        let settings = self.source.settings();
        build_activity(&self.source.snapshot(), level.unwrap_or(&settings.level), &settings.language, self.config.large_image.as_deref())
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_application_and_the_picture_come_from_the_variables() {
        let env = |pairs: &[(&str, &str)]| -> jsx::Env { pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect() };
        let set = PresenceConfig::from_env(&env(&[("DISCORD_CLIENT_ID", " 42 "), ("DISCORD_PRESENCE_IMAGE", "https://i/x.png")]), "own", "picture");
        assert_eq!((set.client_id.as_str(), set.large_image.as_deref()), ("42", Some("https://i/x.png")));
        let unset = PresenceConfig::from_env(&env(&[]), "own", "picture");
        assert_eq!((unset.client_id.as_str(), unset.large_image.as_deref()), ("own", Some("picture")));
    }
}
