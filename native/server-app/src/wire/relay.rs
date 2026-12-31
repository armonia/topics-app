//! `native/server-relay` in the server without Bun: the client that dials out to
//! the relay (`server/boot/relay.ts`) and the phone test tool.
//!
//! Off unless `TOPICS_RELAY_URL` is set and the licence grants remote access.
//! No route of its own: `/api/auth/relay` and the share links belong to the auth
//! router, whose owner asks [`RelayService`] in the registry.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, PoisonError, RwLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use topics_server_core::{dirs, Ctx};
use topics_server_relay::client::{ClientOptions, RelayClient};
use topics_server_relay::config::{read_relay_config, read_relay_secret, Dirs};
use topics_server_relay::service::{PhoneTool, RelayService};
use topics_server_shared::server::person_signature::installation_invite_url;
use topics_server_system_around::api::{allowed, LicenseRequest, LicenseService, LicenseSwitch};

use crate::App;

mod store;

/// A licence installed or expired while the server runs is seen within this.
const RECONCILE_EVERY: Duration = Duration::from_secs(60);

/// What `start` needs and `install` read.
struct Boot {
    dirs: Dirs,
    env: HashMap<String, String>,
    license: Arc<LicenseService>,
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn process_env() -> HashMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

/// `resolveSecretsDir`.
fn secrets_dir(state: &std::path::Path, env: &HashMap<String, String>) -> PathBuf {
    let env = env.clone().into_iter().collect();
    PathBuf::from(topics_server_shared::api::resolve_secrets_dir(&state.to_string_lossy(), &env, ""))
}

fn warn(line: &str) {
    eprintln!("{line}");
}

fn granted(license: &LicenseService) -> bool {
    allowed(&license.state(now_ms()), LicenseRequest::RemoteAccess)["ok"] == true
}

pub fn install(app: &Arc<App>) {
    let base = std::env::var_os("APP_DATA_DIR").filter(|v| !v.is_empty()).map_or_else(|| app.ctx.home.join(".topics"), PathBuf::from);
    app.services.put::<PhoneTool>(Arc::new(PhoneTool::new(base, &app.root)));

    let env = process_env();
    let state = dirs::state_dir(&app.root);
    let folders = Dirs { secrets: secrets_dir(&state, &env), state: state.clone() };
    let config = match read_relay_config(env.get("TOPICS_RELAY_URL").map(String::as_str), &folders, &warn) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("[relay] no identity for this installation: {error}");
            return;
        }
    };
    // The licence is read from its file at each question, so an instance of our own sees what another installs.
    let license = Arc::new(LicenseService::new(state, env.clone(), config.installation_id.clone()));
    let asked = license.clone();
    let service = Arc::new(RelayService::new(config, move || granted(&asked)));
    *PHONE_LINK.write().unwrap_or_else(PoisonError::into_inner) = Arc::downgrade(&service);
    app.services.put::<RelayService>(service);
    app.services.put::<Boot>(Arc::new(Boot { dirs: folders, env, license }));
}

/// Where a phone opens this installation; nothing while there is no relay.
static PHONE_LINK: RwLock<Weak<RelayService>> = RwLock::new(Weak::new());

/// `setPhoneLinkSource`: the installation's door on the relay, never the bare relay
/// address (PERSON-SIG-12).
pub(crate) fn phone_link() -> Option<String> {
    let service = PHONE_LINK.read().unwrap_or_else(PoisonError::into_inner).upgrade()?;
    installation_invite_url(service.base_url(), Some(service.relay_id()))
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(app: &Arc<App>) {
    let (Some(service), Some(boot)) = (app.services.find::<RelayService>(), app.services.find::<Boot>()) else { return };
    if service.configured_url().is_none() || quiet_skip(&boot.env, "relay client") {
        return;
    }
    let client = match client(app, &service, &boot) {
        Ok(client) => Arc::new(client),
        Err(error) => {
            eprintln!("[relay] client not started: {error}");
            return;
        }
    };
    service.attach(client.clone());
    tokio::spawn(async move {
        // `creaInterruttoreLicenza`: acts on transitions only, a second `start` would open a second socket.
        let mut switch = LicenseSwitch::default();
        let mut beat = tokio::time::interval(RECONCILE_EVERY);
        loop {
            beat.tick().await;
            let mut stop = false;
            switch.reconcile(
                service.configured_url().is_some(),
                || boot.license.state(now_ms()),
                LicenseRequest::RemoteAccess,
                || {
                    if let Err(error) = client.start() {
                        eprintln!("[relay] {error}");
                    }
                },
                || stop = true,
            );
            if stop {
                client.stop().await;
            }
        }
    });
}

fn client(app: &Arc<App>, service: &RelayService, boot: &Boot) -> Result<RelayClient, String> {
    let secret = read_relay_secret(&boot.dirs, &warn).map_err(|e| e.to_string())?;
    let base_url = service.configured_url().map(str::to_owned);
    let mut options = ClientOptions::new(base_url, service.relay_id().to_owned(), secret);
    // What arrives from the relay is replayed on the tunnel listener only. Without
    // one it is refused: on the main port every request is the owner's.
    options.proxy.tunnel_port = tunnel_port(boot.env.get("TOPICS_TUNNEL_PORT"));
    options.proxy.tunnel_tls = serves_tls(app, &boot.env);
    options.log = Arc::new(|line: &str| println!("{line}"));
    let shares = Arc::new(store::Shares::new(app.ctx.db.clone()));
    RelayClient::new(options, shares).map_err(|e| e.to_string())
}

/// `parsePort` of `server/lib/tunnel.ts`, as the front reads it when it binds.
fn tunnel_port(raw: Option<&String>) -> Option<u32> {
    raw?.parse::<u16>().ok().filter(|p| *p != 0).map(u32::from)
}

/// Whether the listeners speak TLS (`useTls` of `server/boot/http.ts`).
fn serves_tls(app: &App, env: &HashMap<String, String>) -> bool {
    let set = |name: &str| env.get(name).filter(|v| !v.is_empty());
    if set("NO_TLS").is_some() {
        return false;
    }
    let dir = set("TOPICS_TLS_DIR").map_or_else(|| app.root.join("certs"), PathBuf::from);
    dir.join("fullchain.pem").is_file() && dir.join("key.pem").is_file()
}

/// `quietSkip` of `scripts/lib/db/quiet-mode.ts`: a copy of the server never dials out.
fn quiet_skip(env: &HashMap<String, String>, what: &str) -> bool {
    let quiet = env.get("TOPICS_QUIET").is_some_and(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"));
    if !quiet {
        return false;
    }
    let keeps = env.get("TOPICS_QUIET_KEEP").is_some_and(|raw| raw.split(',').map(str::trim).any(|f| !f.is_empty() && what.contains(&f.to_lowercase())));
    if keeps {
        return false;
    }
    println!("[quiet] {what}: off (TOPICS_QUIET=1)");
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
    }

    #[test]
    fn quiet_mode_keeps_the_client_off_unless_it_is_named() {
        assert!(!quiet_skip(&env(&[]), "relay client"));
        assert!(quiet_skip(&env(&[("TOPICS_QUIET", " True ")]), "relay client"));
        assert!(!quiet_skip(&env(&[("TOPICS_QUIET", "1"), ("TOPICS_QUIET_KEEP", "Relay")]), "relay client"));
    }

    #[test]
    fn only_a_whole_port_number_is_a_tunnel_port() {
        assert_eq!(tunnel_port(Some(&"3444".to_owned())), Some(3444));
        assert_eq!(tunnel_port(Some(&"0".to_owned())), None);
        assert_eq!(tunnel_port(Some(&"70000".to_owned())), None);
        assert_eq!(tunnel_port(None), None);
    }

    /// The link a refusal sends to a phone is the installation's own door, and it goes
    /// with the licence (PERSON-SIG-12).
    #[test]
    fn a_refusal_links_the_installations_door_only_while_the_relay_may_be_used() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use topics_server_relay::config::RelayConfig;
        let allowed = Arc::new(AtomicBool::new(true));
        let config = RelayConfig { base_url: Some("https://relay.example".into()), installation_id: "private".into(), relay_id: "meeting".into() };
        let asked = allowed.clone();
        let service = Arc::new(RelayService::new(config, move || asked.load(Ordering::SeqCst)));
        *PHONE_LINK.write().unwrap() = Arc::downgrade(&service);
        let refusal = || crate::wire::chat_around::person::Person::only_body("this");
        assert_eq!(refusal()["link"], "https://relay.example/i/meeting");
        assert!(refusal()["error"].as_str().unwrap().contains("open https://relay.example/i/meeting and") && !refusal().to_string().contains("private"));
        allowed.store(false, Ordering::SeqCst);
        assert_eq!(refusal().get("link"), None);
        allowed.store(true, Ordering::SeqCst);
        drop(service);
        assert_eq!(refusal().get("link"), None);
        assert_eq!(installation_invite_url(Some("https://relay.example/"), Some("a b")).as_deref(), Some("https://relay.example/i/a%20b"));
        assert_eq!((installation_invite_url(None, Some("a")), installation_invite_url(Some("https://relay.example"), None)), (None, None));
    }
}
