//! What a hosting provider knows about a machine (`machine-providers.ts`): cost,
//! location, power state. The API token lives in a 0600 file under
//! `data/providers/` of the state folder, never in the database or an answer.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js;
use url::Url;

use super::calendar::parse_instant;
use crate::nodes::transport::{FetchRequest, Transport};

pub const HETZNER_API_ENV: &str = "TOPICS_HETZNER_API_URL";
const HETZNER_API: &str = "https://api.hetzner.cloud/v1";
/// `(id, label)` of every adapter.
pub const ADAPTERS: &[(&str, &str)] = &[("hetzner", "Hetzner Cloud")];
const CACHE_MS: i64 = 5 * 60_000;
const LIST_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderServer {
    pub adapter: &'static str,
    pub name: String,
    pub ipv4: Option<String>,
    /// `running`, `off` or `other`.
    pub status: &'static str,
    /// `ProviderFacts`.
    pub facts: Value,
}

type Listing = Result<Vec<ProviderServer>, String>;

fn token_shape(token: &str) -> bool {
    (16..=512).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn token_path(state_dir: &Path, id: &str) -> PathBuf {
    let file = state_dir.join("data").join("providers").join(format!("{id}.token"));
    // Where the first version wrote it: moved on first use, then gone.
    let legacy = state_dir.join("providers").join(format!("{id}.token"));
    if !file.exists() && legacy.exists() && private_dirs(&file).is_ok() && std::fs::rename(&legacy, &file).is_ok() {
        let _ = restrict(&file, 0o600);
        let _ = std::fs::remove_dir(state_dir.join("providers"));
    }
    file
}

#[cfg(unix)]
fn restrict(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn restrict(_: &Path, _: u32) -> std::io::Result<()> {
    Ok(())
}

fn private_dirs(file: &Path) -> std::io::Result<()> {
    let Some(dir) = file.parent() else { return Ok(()) };
    std::fs::create_dir_all(dir)?;
    restrict(dir, 0o700)
}

pub fn read_token(state_dir: &Path, id: &str) -> Option<String> {
    let text = std::fs::read_to_string(token_path(state_dir, id)).ok()?;
    Some(text.trim().to_string()).filter(|t| token_shape(t))
}

/// `Ok(false)` when it does not look like a token; `None` clears it.
pub fn write_token(state_dir: &Path, id: &str, token: Option<&str>) -> std::io::Result<bool> {
    let file = token_path(state_dir, id);
    let Some(token) = token else {
        match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => return Ok(true),
        }
    };
    let token = token.trim();
    if !token_shape(token) {
        return Ok(false);
    }
    private_dirs(&file)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&file)?, token.as_bytes())?;
    restrict(&file, 0o600)?;
    Ok(true)
}

fn money(amount: f64) -> Value {
    json!({ "amount": (amount * 100.0).round() / 100.0, "currency": "EUR" })
}

/// Hourly billing capped at the monthly price, counted from the later of
/// creation and the 1st of the month (UTC).
pub fn spent_this_month(created: i64, now: i64, hourly: f64, monthly: f64) -> f64 {
    let month = js::iso_time(now);
    let start = month.get(..7).and_then(|m| parse_instant(&format!("{m}-01T00:00:00Z"))).unwrap_or(now);
    let hours = ((now - created.max(start)) as f64 / 3_600_000.0).max(0.0);
    monthly.min(hours * hourly)
}

/// The `servers` of a Hetzner answer.
pub fn hetzner_servers(body: &Value, now: i64) -> Vec<ProviderServer> {
    let text = |v: &Value| v.as_str().map(str::to_string);
    let list = body["servers"].as_array().cloned().unwrap_or_default();
    list.iter()
        .map(|s| {
            let location = [&s["location"], &s["datacenter"]["location"]].into_iter().find(|l| l.is_object()).cloned().unwrap_or(Value::Null);
            let place = text(&location["name"]);
            let prices = s["server_type"]["prices"].as_array().cloned().unwrap_or_default();
            let price = prices.iter().find(|p| place.is_some() && text(&p["location"]) == place).or(prices.first());
            let gross = |k: &str| price.and_then(|p| p[k]["gross"].as_str()).and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| n.is_finite());
            let (monthly, hourly) = (gross("price_monthly"), gross("price_hourly"));
            let created = s["created"].as_str().and_then(parse_instant);
            let city = text(&location["city"]).map(|city| match text(&location["country"]) {
                Some(country) if !country.is_empty() => format!("{city}, {country}"),
                _ => city,
            });
            let status = match s["status"].as_str() {
                Some("running") => "running",
                Some("off") => "off",
                _ => "other",
            };
            ProviderServer {
                adapter: "hetzner",
                name: text(&s["name"]).unwrap_or_default(),
                ipv4: text(&s["public_net"]["ipv4"]["ip"]),
                status,
                facts: json!({
                    "provider": "hetzner",
                    "providerLabel": "Hetzner Cloud",
                    "monthly": monthly.map(money),
                    "spentThisMonth": match (monthly, hourly, created) {
                        (Some(m), Some(h), Some(c)) => money(spent_this_month(c, now, h, m)),
                        _ => Value::Null,
                    },
                    "location": city.or(place),
                    "serverType": text(&s["server_type"]["name"]),
                    "createdAt": created,
                    "serverId": s["id"].as_i64().map(|id| id.to_string()),
                }),
            }
        })
        .collect()
}

fn loopback(host: &str) -> bool {
    matches!(host, "localhost" | "::1" | "[::1]") || host.starts_with("127.")
}

/// What a machine row and its node say about where it is.
#[derive(Debug, Default)]
pub struct Whereabouts<'a> {
    pub name: &'a str,
    pub hostname: &'a str,
    pub base_url: Option<&'a str>,
    pub reported_hostname: Option<&'a str>,
    pub reported_ips: &'a [String],
}

/// What the machine says about itself comes first; a loopback address (an ssh
/// tunnel) is never evidence.
pub fn match_server<'a>(servers: &'a [ProviderServer], machine: &Whereabouts<'_>) -> Option<&'a ProviderServer> {
    let norm = |n: &str| n.trim().to_lowercase();
    let said = machine.reported_hostname.map(norm).unwrap_or_default();
    let reported = servers.iter().find(|s| {
        s.ipv4.as_ref().is_some_and(|ip| machine.reported_ips.contains(ip)) || (!said.is_empty() && said == s.name.to_lowercase())
    });
    if reported.is_some() {
        return reported;
    }
    let host = machine
        .base_url
        .and_then(|u| Url::parse(u).ok())
        .and_then(|u| u.host_str().map(str::to_string))
        .filter(|h| !loopback(h))
        .unwrap_or_default();
    let names: Vec<String> = [machine.name, machine.hostname].into_iter().map(norm).filter(|n| !n.is_empty()).collect();
    servers.iter().find(|s| names.contains(&s.name.to_lowercase()) || (!host.is_empty() && s.ipv4.as_deref() == Some(host.as_str())))
}

struct Cached {
    at: i64,
    listing: Listing,
    refreshing: bool,
}

/// The servers of every configured adapter, cached; a slow provider API never
/// holds a reader once a listing exists.
pub struct Providers<T> {
    state_dir: PathBuf,
    transport: T,
    api: String,
    cache: Mutex<HashMap<String, Cached>>,
}

impl<T: Transport + 'static> Providers<T> {
    pub fn new(state_dir: PathBuf, transport: T) -> Self {
        let api = std::env::var(HETZNER_API_ENV).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| HETZNER_API.into());
        Self { state_dir, transport, api: api.trim_end_matches('/').to_string(), cache: Mutex::default() }
    }

    fn cache(&self) -> MutexGuard<'_, HashMap<String, Cached>> {
        self.cache.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn configured(&self, id: &str) -> bool {
        read_token(&self.state_dir, id).is_some()
    }

    async fn load(&self, token: &str) -> Listing {
        let request = FetchRequest {
            method: "GET",
            url: format!("{}/servers?per_page=50", self.api),
            headers: vec![("Authorization".into(), format!("Bearer {token}")), ("Accept".into(), "application/json".into())],
            body: None,
            timeout: LIST_TIMEOUT,
        };
        let answer = self.transport.fetch(request).await.map_err(|_| "failed".to_string())?;
        if matches!(answer.status, 401 | 403) {
            return Err("token_rejected".into());
        }
        if !(200..300).contains(&answer.status) {
            return Err(format!("http_{}", answer.status));
        }
        let body: Value = serde_json::from_slice(&answer.body?).map_err(|_| "failed".to_string())?;
        Ok(hetzner_servers(&body, js::now_ms()))
    }

    async fn refresh(self: Arc<Self>, key: String, token: String) -> Listing {
        let listing = self.load(&token).await;
        self.cache().insert(key, Cached { at: js::now_ms(), listing: listing.clone(), refreshing: false });
        listing
    }

    async fn listing(self: &Arc<Self>, id: &str, token: String) -> Listing {
        // The token is part of the key: a new one is never answered with the old account's servers.
        let key = format!("{id}\0{token}");
        {
            let mut cache = self.cache();
            if let Some(found) = cache.get_mut(&key) {
                if js::now_ms() - found.at >= CACHE_MS && !found.refreshing {
                    found.refreshing = true;
                    tokio::spawn(self.clone().refresh(key.clone(), token));
                }
                return found.listing.clone();
            }
        }
        self.clone().refresh(key, token).await
    }

    /// The servers, and why an adapter could not be read.
    pub async fn servers(self: &Arc<Self>) -> (Vec<ProviderServer>, BTreeMap<&'static str, String>) {
        let mut servers = Vec::new();
        let mut errors = BTreeMap::new();
        for (id, _) in ADAPTERS {
            let Some(token) = read_token(&self.state_dir, id) else { continue };
            match self.listing(id, token).await {
                Ok(found) => servers.extend(found),
                Err(why) => {
                    errors.insert(*id, why);
                }
            }
        }
        (servers, errors)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer() -> Value {
        json!({ "servers": [{
            "id": 7, "name": "node-one", "status": "off", "created": "2026-01-01T00:00:00+00:00",
            "public_net": { "ipv4": { "ip": "203.0.113.7" } }, "location": { "name": "x1", "city": "Town", "country": "ZZ" },
            "server_type": { "name": "s", "prices": [{ "location": "x1", "price_hourly": { "gross": "0.01" }, "price_monthly": { "gross": "5.00" } }] },
        }] })
    }

    #[test]
    fn a_listing_gives_the_facts_and_a_tunnel_address_matches_nothing() {
        let now = parse_instant("2026-02-03T00:00:00Z").unwrap_or(0);
        let servers = hetzner_servers(&answer(), now);
        assert_eq!(servers[0].facts["location"], "Town, ZZ");
        assert_eq!(servers[0].facts["spentThisMonth"]["amount"], 0.48);
        let tunnel = Whereabouts { name: "other", hostname: "h", base_url: Some("http://127.0.0.1:9"), ..Default::default() };
        assert!(match_server(&servers, &tunnel).is_none());
        let direct = Whereabouts { base_url: Some("https://203.0.113.7:3333"), ..tunnel };
        assert!(match_server(&servers, &direct).is_some());
    }

    #[test]
    fn a_token_is_kept_private_and_a_wrong_one_is_refused() {
        let dir = std::env::temp_dir().join(format!("fleet-providers-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!write_token(&dir, "hetzner", Some("short")).unwrap_or(true));
        assert!(write_token(&dir, "hetzner", Some(" abcdefghijklmnop \n")).unwrap_or(false));
        assert_eq!(read_token(&dir, "hetzner").as_deref(), Some("abcdefghijklmnop"));
        assert!(write_token(&dir, "hetzner", None).unwrap_or(false));
        assert_eq!(read_token(&dir, "hetzner"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
