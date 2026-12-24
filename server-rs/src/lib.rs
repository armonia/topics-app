//! The Rust server of Topics. Today it is the front door: it owns the public
//! listeners, serves the app bundle and forwards everything else to Bun.
//!
//! A slice that ports something adds its routes in `slices.rs`; whatever no
//! slice claims keeps going to Bun.

pub mod assets;
pub mod channel;
pub mod config;
mod files_slice;
mod metering_slice;
mod tasks_api_slice;
pub mod gate;
pub mod listen;
pub mod proxy;
pub mod slices;
pub mod solo;
mod solo_files;
mod solo_hub;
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
    /// The switched-on slices and what they are handed; `None` when there are none.
    pub slices: Option<slices::Enabled>,
    /// The whole server, when it runs without Bun.
    pub solo: Option<Arc<topics_server_app::App>>,
}

pub type Error = Box<dyn std::error::Error + Send + Sync>;

pub async fn run() -> Result<(), Error> {
    let config = Config::from_env()?;
    // Bind before anything else: a taken port must fail before Bun is started.
    let listeners = listen::bind(&config).await?;
    if solo::enabled() {
        let database = solo::open_database(&config)?;
        let upstream = upstream::Upstream::none(solo::stand_in().await?)?;
        let info = solo::gate_info(&database);
        let ctx = slices::sole_context(&config, database, upstream.port, &upstream.secret);
        let solo = topics_server_app::App::build(ctx, config.root.clone(), listeners.port);
        let app = Arc::new(App {
            slices: None,
            proxy: proxy::Proxy::new(upstream.port, upstream.secret.clone()),
            assets: assets::Assets::new(config.public_dir.clone(), listeners.port),
            gate: Some(gate::Gate::from_info(&info).ok_or("the access gate cannot run, and nobody else would decide")?),
            solo: Some(solo.clone()),
            config,
        });
        solo.start();
        return listen::serve(listeners, app, upstream).await;
    }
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
