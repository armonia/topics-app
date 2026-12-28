//! `lib/provider-hold.ts` for the whole server: the one memo of "is the provider
//! worth calling right now", its mirror on disk, the frames the windows read and
//! the recheck that lets a plan hold end on its own (`boot/hold-recheck.ts`).
//!
//! Not here: the nudge of the resume sweep when a hold is lifted (the chat
//! wiring has no door for it).

use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::dirs;
use topics_server_metering::money::history::{usage_history_file, ReadingsCache};
use topics_server_native_agent::access::{base_url, Access, Env};
use topics_server_shared::ports::{AnthropicBaseUrl, FiveHourReading, QuotaReadings, SystemClock};
use topics_server_shared::server::device_time_zone::device_time_zone;
use topics_server_shared::server::provider_hold::{ProviderHoldDeps, ProviderHolds};
use topics_server_system_around::integrations::provider_hold::provider_hold_frame;

use crate::App;

/// `HOLD_RECHECK_MS`.
const RECHECK: Duration = Duration::from_secs(90);
/// How soon a hold just set is asked to the account engine.
const ENGINE_CHECK_AFTER: Duration = Duration::from_secs(5);

struct Readings {
    app: Weak<App>,
    history: PathBuf,
}

impl QuotaReadings for Readings {
    /// No label: the sampler of the metering area keeps the one of the active login to itself.
    fn current_five_hour(&self, now_ms: f64, rotating: bool) -> Option<FiveHourReading> {
        let cache = self.app.upgrade()?.services.find::<ReadingsCache>()?;
        let found = cache.current_five_hour(now_ms, &self.history, None, rotating)?;
        Some(FiveHourReading { utilization: found.utilization, resets_at_ms: Some(found.resets_at_ms), observed_at_ms: found.observed_at_ms })
    }
}

struct BaseUrl;

impl AnthropicBaseUrl for BaseUrl {
    fn anthropic_base_url(&self) -> String {
        base_url::base_url(&Env::process())
    }
}

pub(super) fn install(app: &Arc<App>) {
    let db = app.ctx.db.clone();
    let zone = Arc::new(move || {
        let settings = db.read_blocking(|c| Ok(topics_server_shared::api::get_app_settings(c))).unwrap_or_default();
        device_time_zone(&settings, &topics_server_shared::api::process_env())
    });
    let history = usage_history_file(std::env::var("TOPICS_USAGE_HISTORY_DIR").ok().filter(|v| !v.is_empty()).as_deref(), &app.ctx.home);
    let readings = Arc::new(Readings { app: Arc::downgrade(app), history });
    let deps = ProviderHoldDeps { zone, quota: readings, base_url: Arc::new(BaseUrl) };
    app.services.put(Arc::new(ProviderHolds::new(Arc::new(SystemClock), deps)));
}

pub(super) fn start(app: &Arc<App>) {
    let Some(holds) = app.services.find::<ProviderHolds>() else { return };
    let recheck = !super::quiet_skip("provider hold recheck (usage endpoint)");

    let events = app.ctx.events.clone();
    let (weak, runtime) = (Arc::downgrade(app), tokio::runtime::Handle::current());
    holds.on_provider_hold(move |hold| {
        let value = hold.and_then(|h| serde_json::to_value(h).ok());
        events.publish(provider_hold_frame(value.as_ref()));
        // A hold read off one spent account is asked to the engine at once.
        if recheck && hold.is_some_and(|h| h.window != "api-down") {
            let weak = weak.clone();
            runtime.spawn(async move {
                tokio::time::sleep(ENGINE_CHECK_AFTER).await;
                if let Some(app) = weak.upgrade() {
                    release_if_engine_free(&app).await;
                }
            });
        }
    });
    let events = app.ctx.events.clone();
    holds.on_plan_usage(move |usage| {
        let frame = match usage {
            Some(u) => json!({ "type": "provider:usage", "fiveHour": u.five_hour, "sevenDay": u.seven_day, "observedAtMs": u.observed_at_ms }),
            None => json!({ "type": "provider:usage", "fiveHour": Value::Null, "sevenDay": Value::Null, "observedAtMs": topics_server_core::js::now_ms() }),
        };
        events.publish(frame);
    });

    // What a previous process left and has not ended.
    if let Some(restored) = holds.configure_provider_hold_store(&dirs::state_dir(&app.root).join("provider-hold.json"), holds.now()) {
        println!("[provider-hold] restored from disk: {}, until {}", restored.reason, holds.hold_until_label(restored.until_ms, holds.now()));
    }

    if recheck {
        let weak = Arc::downgrade(app);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(RECHECK).await;
                let Some(app) = weak.upgrade() else { return };
                self::recheck(&app).await;
            }
        });
    }
}

fn held(app: &App) -> bool {
    app.services.find::<ProviderHolds>().is_some_and(|h| h.provider_hold(h.now(), None).is_some())
}

async fn release_if_engine_free(app: &Arc<App>) {
    let Some(access) = app.services.find::<Access>() else { return };
    if !held(app) {
        return;
    }
    let env = access.env.clone();
    let probe = Arc::new(move || {
        let env = env.clone();
        Box::pin(async move { base_url::engine_has_free_account(&env).await }) as std::pin::Pin<Box<dyn std::future::Future<Output = Option<bool>> + Send>>
    });
    if access.usage.release_hold_if_engine_free(probe, topics_server_core::js::now_ms()).await {
        println!("[provider-hold] lifted: the account engine has an account that can serve");
    }
}

/// The two walls apart: neither may keep the other from being read.
async fn recheck(app: &Arc<App>) {
    recheck_claude(app).await;
    super::plan_limits::recheck_codex(app);
}

/// The account engine first, then the usage endpoint with the current credential.
async fn recheck_claude(app: &Arc<App>) {
    release_if_engine_free(app).await;
    let Some(access) = app.services.find::<Access>() else { return };
    if !held(app) {
        return;
    }
    let Ok(Some(token)) = access.auth.access_token().await else { return };
    if access.usage.release_hold_if_freed(&token, &access.auth, topics_server_core::js::now_ms()).await {
        println!("[provider-hold] lifted: the usage endpoint no longer marks any window spent (current credential)");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_core::{Bun, Caller, Ctx, Db, Events};
    use topics_server_shared::server::provider_hold::HoldRequest;

    #[tokio::test]
    async fn one_memo_for_the_server_and_the_native_engine() {
        let dir = std::env::temp_dir().join(format!("holds-{}", std::process::id()));
        let bun = Bun::new(0, "");
        let ctx = Ctx { db: Db::new(None, []), home: dir.clone(), data_dir: dir.clone(), caller: Caller::unknown(), events: Events::new(bun.clone()), bun };
        let app = Arc::new(App { ctx, root: dir, port: 0, services: Default::default() });
        install(&app);
        let shared = app.services.get::<ProviderHolds>();
        let lookup = shared.clone();
        let native = topics_server_native_agent::host::access::Holds::over(Box::new(move || Some(lookup.clone())));
        let now = topics_server_core::js::now_ms();

        native.set(now + 60_000, "five_hour", "spent", now);
        assert!(shared.provider_hold(now as f64, None).is_some());
        assert_eq!(native.current(now).map(|h| h.until_ms), Some(now + 60_000));
        shared.clear_provider_hold(None);
        assert!(native.current(now).is_none());

        shared.set_provider_hold(HoldRequest { until_ms: (now + 5_000) as f64, window: "api-down", reason: "down", provider: None }, now as f64);
        native.lift_api_down(now);
        assert!(shared.provider_hold(now as f64, None).is_none());
        assert_eq!(native.last_api_answer(), now);
    }

    /// One round of the recheck: a plan hold ends as soon as the account engine
    /// says an account can serve, with no turn to discover it.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_recheck_lifts_a_plan_hold_the_engine_can_serve() {
        use std::io::{Read, Write};
        use topics_server_native_agent::access::{AccessPorts, Env as AccessEnv};
        use topics_server_native_agent::host::access as ports;

        let engine = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", engine.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in engine.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut head = [0; 2048];
                let _ = stream.read(&mut head);
                let body = r#"{"profiles":[{"limited":false}]}"#;
                let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            }
        });
        let dir = std::env::temp_dir().join(format!("holds-recheck-{}", std::process::id()));
        let bun = Bun::new(0, "");
        let ctx = Ctx { db: Db::new(None, []), home: dir.clone(), data_dir: dir.clone(), caller: Caller::unknown(), events: Events::new(bun.clone()), bun };
        let app = Arc::new(App { ctx, root: dir.clone(), port: 0, services: Default::default() });
        install(&app);
        let shared = app.services.get::<ProviderHolds>();
        let lookup = shared.clone();
        let home = dir.to_string_lossy().into_owned();
        let env = AccessEnv::new(
            move |name| match name {
                "HOME" => Some(home.clone()),
                "ANTHROPIC_BASE_URL" | "TOPICS_SWITCHBOARD_URL" => Some(url.clone()),
                _ => None,
            },
            false,
        );
        let access = AccessPorts {
            files: Arc::new(ports::Files),
            security: Arc::new(ports::Security),
            holds: Arc::new(ports::Holds::over(Box::new(move || Some(lookup.clone())))),
            models: Arc::new(ports::Models),
        };
        app.services.put(Arc::new(Access::new(env, access)));

        let now = topics_server_core::js::now_ms();
        shared.set_provider_hold(HoldRequest { until_ms: (now + 3_600_000) as f64, window: "five_hour", reason: "spent", provider: None }, now as f64);
        assert!(held(&app));
        recheck(&app).await;
        assert!(!held(&app), "the engine has a free account");
    }
}

#[cfg(test)]
mod frame_tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_reading_of_the_plan_is_told_to_the_windows() {
        let (app, heard) = crate::wire::nodes::heard_app("plan-usage").await;
        start(&app);
        app.services.get::<ProviderHolds>().record_plan_usage(None, None, 5.0);
        assert_eq!(heard.first("provider:usage").await["observedAtMs"], 5.0);
    }
}
