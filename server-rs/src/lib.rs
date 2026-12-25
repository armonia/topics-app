//! The Rust server of Topics. Today it is the front door: it owns the public
//! listeners, serves the app bundle and forwards everything else to Bun.
//!
//! A slice that ports something adds its routes in `slices.rs`; whatever no
//! slice claims keeps going to Bun.

pub mod assets;
pub mod channel;
pub mod config;
pub mod gate;
pub mod listen;
pub mod proxy;
pub mod slices;
pub mod upstream;

use std::sync::Arc;

use config::Config;

/// What every handler can reach.
pub struct App {
    pub config: Config,
    pub proxy: proxy::Proxy,
    pub assets: assets::Assets,
    /// The access gate, when it is switched on; `None` leaves it to Bun.
    pub gate: Option<gate::Gate>,
}

pub type Error = Box<dyn std::error::Error + Send + Sync>;

pub async fn run() -> Result<(), Error> {
    let config = Config::from_env()?;
    // Bind before anything else: a taken port must fail before Bun is started.
    let listeners = listen::bind(&config).await?;
    let upstream = upstream::connect(&config).await?;
    let app = Arc::new(App {
        proxy: proxy::Proxy::new(upstream.port, upstream.secret.clone()),
        assets: assets::Assets::new(config.public_dir.clone(), listeners.port),
        gate: upstream.gate_info().await.and_then(|info| gate::Gate::from_info(&info)),
        config,
    });
    listen::serve(listeners, app, upstream).await
}
