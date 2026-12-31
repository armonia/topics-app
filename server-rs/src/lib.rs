//! The Rust server of Topics. Today it is the front door: it owns the public
//! listeners, serves the app bundle and forwards everything else to Bun.
//!
//! A slice that ports something adds its routes in `slices.rs`; whatever no
//! slice claims keeps going to Bun.

pub mod assets;
pub mod boot;
pub mod channel;
pub mod config;
mod daemon;
pub mod external_proxy;
mod files_slice;
mod metering_slice;
mod tasks_api_slice;
pub mod gate;
pub mod listen;
pub mod memory;
#[path = "../../native/turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod program;
pub mod proxy;
pub mod sign_of_life;
pub mod slices;
#[path = "../../native/turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod solo;
mod solo_static;
mod solo_files;
mod solo_hub;
pub mod upstream;
pub mod watchdog;

use std::sync::Arc;

use config::Config;

/// What every handler can reach.
pub struct App {
    pub config: Config,
    pub proxy: proxy::Proxy,
    pub assets: assets::Assets,
    /// The access gate, when it is switched on; `None` leaves it to Bun.
    pub gate: Option<gate::Gate>,
    /// The switched-on slices and what they are handed; `None` when there are none.
    pub slices: Option<slices::Enabled>,
    /// The whole server, when it runs without Bun.
    pub solo: Option<Arc<topics_server_app::App>>,
}

pub type Error = Box<dyn std::error::Error + Send + Sync>;

pub async fn run() -> Result<(), Error> {
    // This program carries two of them, and `rustls` picks neither by itself.
    if rustls::crypto::ring::default_provider().install_default().is_err() {
        eprintln!("[front] the process already had a TLS provider");
    }
    let config = Config::from_env()?;
    if solo::enabled() {
        return boot::run(config).await;
    }
    // Bind before anything else: a taken port must fail before Bun is started.
    let listeners = listen::bind(&config).await?;
    let upstream = upstream::connect(&config).await?;
    // One answer of Bun for both: it names the database whether the gate is on or not.
    let info = upstream.gate_info().await;
    let slices = slices::switch_on(slices::all(), &config, info.as_ref(), upstream.port, &upstream.secret);
    let app = Arc::new(App {
        slices,
        proxy: proxy::Proxy::new(upstream.port, upstream.secret.clone()),
        assets: assets::Assets::new(config.public_dir.clone(), listeners.port),
        gate: info.and_then(|info| gate::Gate::from_info(&info)),
        solo: None,
        config,
    });
    listen::serve(listeners, app, upstream).await
}
