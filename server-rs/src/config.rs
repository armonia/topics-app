//! Everything comes from the environment, under the names Bun already reads.

use std::path::PathBuf;

use crate::Error;

pub struct Config {
    /// The public port and bind host, as Bun would have taken them.
    pub port: u16,
    pub host: String,
    pub tunnel_port: Option<u16>,
    pub tunnel_http_port: Option<u16>,
    /// Certificate and key, when the public listeners speak TLS.
    pub tls: Option<(PathBuf, PathBuf)>,
    pub public_dir: PathBuf,
    /// The checkout Bun is started from.
    pub root: PathBuf,
    /// Set when Bun started us: it is already listening there.
    pub upstream_port: Option<u16>,
    pub secret: Option<String>,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn port(name: &str) -> Option<u16> {
    var(name)?.parse().ok().filter(|p| *p != 0)
}

impl Config {
    pub fn from_env() -> Result<Self, Error> {
        let root = match var("TOPICS_FRONT_ROOT") {
            Some(path) => PathBuf::from(path),
            None => std::env::current_dir()?,
        };
        let public_port = match var("BUN_PORT").or_else(|| var("PORT")) {
            Some(value) => value.parse().map_err(|_| format!("PORT is not a port: {value}"))?,
            None => 3333,
        };
        let tls = if var("NO_TLS").is_some() {
            None
        } else {
            let cert = var("TOPICS_FRONT_TLS_CERT").map(PathBuf::from).unwrap_or_else(|| root.join("certs/fullchain.pem"));
            let key = var("TOPICS_FRONT_TLS_KEY").map(PathBuf::from).unwrap_or_else(|| root.join("certs/key.pem"));
            (cert.is_file() && key.is_file()).then_some((cert, key))
        };
        Ok(Self {
            port: public_port,
            host: var("SERVER_HOST").unwrap_or_else(|| "::".into()),
            tunnel_port: port("TOPICS_TUNNEL_PORT"),
            tunnel_http_port: port("TOPICS_TUNNEL_HTTP_PORT"),
            tls,
            public_dir: var("TOPICS_PUBLIC_DIR").map(PathBuf::from).unwrap_or_else(|| root.join("public")),
            upstream_port: port("TOPICS_FRONT_UPSTREAM_PORT"),
            secret: var("TOPICS_FRONT_SECRET"),
            root,
        })
    }
}
