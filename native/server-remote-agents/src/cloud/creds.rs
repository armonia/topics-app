//! Credentials of the sessions API (`claude-cloud/creds.ts`): the OAuth token of
//! the Claude Code login (Keychain), of a vdm account, or of a dedicated login
//! folder. Re-read on every call because the token rotates; never printed.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use sha2::{Digest, Sha256};
use topics_server_core::js;
use topics_server_native_agent::access::usage_window::{parse_usage, EXHAUSTED_AT, USAGE_URL_DEFAULT};

use crate::host::{Command, Host};
use crate::util::lock;

const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
/// The sessions API wants both: an inference-only token gets 403.
const SESSION_SCOPES: [&str; 2] = ["user:profile", "user:sessions:claude_code"];
const RENEW_MARGIN_MS: i64 = 10 * 60_000;
const USAGE_TTL: Duration = Duration::from_secs(60);
const DEFAULT_API: &str = "https://api.anthropic.com";

/// Where the APIs answer. Only tests and the e2e route move them.
pub struct Endpoints {
    api: Mutex<String>,
    pub profile: String,
    pub usage: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self { api: Mutex::new(DEFAULT_API.into()), profile: format!("{DEFAULT_API}/api/oauth/profile"), usage: USAGE_URL_DEFAULT.into() }
    }
}

impl Endpoints {
    pub fn api(&self) -> String {
        lock(&self.api).clone()
    }

    /// `setCloudApiBase`. With the base moved, the real token is never read.
    pub fn set_api(&self, base: Option<&str>) {
        let base = base.map(|b| b.strip_suffix('/').unwrap_or(b)).filter(|b| !b.is_empty()).unwrap_or(DEFAULT_API);
        *lock(&self.api) = base.into();
    }

    pub fn is_real(&self, base: &str) -> bool {
        base == DEFAULT_API
    }
}

#[derive(Clone)]
pub struct Login {
    pub access_token: String,
    pub org_uuid: String,
    pub account_id: Option<String>,
}

impl Login {
    /// What a fake API receives in place of the real token.
    pub fn fake() -> Self {
        Self { access_token: "e2e-fake".into(), org_uuid: "e2e-fake".into(), account_id: Some("e2e-fake".into()) }
    }
}

#[derive(Debug, Clone)]
struct DirLogin {
    dir: String,
    access_token: String,
    scopes: Vec<String>,
    expires_at: Option<i64>,
}

impl DirLogin {
    fn can_open_sessions(&self) -> bool {
        has_session_scopes(&self.scopes)
    }
}

/// `(quota left 0..1, end of the weekly wall)`.
type Quota = (f64, Option<f64>);

pub struct Credentials {
    pub endpoints: Arc<Endpoints>,
    env: Arc<HashMap<String, String>>,
    host: Arc<dyn Host>,
    /// The configured vdm account.
    account: Option<String>,
    logged: Mutex<HashSet<String>>,
    orgs: Mutex<HashMap<String, String>>,
    usage: Mutex<HashMap<String, (Instant, Option<Quota>)>>,
    http: reqwest::Client,
}

fn has_session_scopes(scopes: &[String]) -> bool {
    SESSION_SCOPES.iter().all(|s| scopes.iter().any(|x| x == s))
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect()
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

/// An account name is a file name, never a path.
fn account_file(dir: &Path, account: &str) -> Result<PathBuf, String> {
    if account.is_empty() || account.contains(['/', '\\']) || account.contains("..") {
        return Err(format!("account {account} non valido"));
    }
    Ok(dir.join(format!("{account}.json")))
}

/// Dedicated login folders, colon separated.
pub fn config_dirs(env: &HashMap<String, String>) -> Vec<String> {
    env.get("TOPICS_CLAUDE_CLOUD_CONFIG_DIRS").map(String::as_str).unwrap_or("").split(':').map(str::trim).filter(|d| !d.is_empty()).map(str::to_string).collect()
}

/// Where the macOS CLI keeps the login of a `CLAUDE_CONFIG_DIR`.
fn dir_keychain_service(dir: &str) -> String {
    let hash = Sha256::digest(dir.as_bytes());
    let hex: String = hash.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{KEYCHAIN_SERVICE}-{hex}")
}

fn parse_dir_login(dir: &str, text: &str) -> Option<DirLogin> {
    let json: Value = serde_json::from_str(text).ok()?;
    let oauth = &json["claudeAiOauth"];
    Some(DirLogin {
        dir: dir.into(),
        access_token: oauth["accessToken"].as_str().filter(|t| !t.is_empty())?.into(),
        scopes: strings(&oauth["scopes"]),
        expires_at: oauth["expiresAt"].as_f64().map(|v| v as i64),
    })
}

fn keychain_on(env: &HashMap<String, String>) -> bool {
    env.get("TOPICS_CREDENTIALS_KEYCHAIN").is_none_or(|v| v != "0")
}

impl Credentials {
    pub fn new(account: Option<String>, endpoints: Arc<Endpoints>, env: Arc<HashMap<String, String>>, host: Arc<dyn Host>) -> Self {
        Self {
            endpoints,
            env,
            host,
            account: account.filter(|a| !a.is_empty()),
            logged: Mutex::default(),
            orgs: Mutex::default(),
            usage: Mutex::default(),
            http: reqwest::Client::new(),
        }
    }

    fn home(&self) -> Result<PathBuf, String> {
        self.env.get("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).ok_or_else(|| "HOME assente".into())
    }

    fn accounts_dir(&self) -> Result<PathBuf, String> {
        Ok(self.home()?.join(".claude/account-switcher/accounts"))
    }

    async fn keychain(&self, service: &str) -> Option<String> {
        let argv = ["security", "find-generic-password", "-s", service, "-w"].map(str::to_string).to_vec();
        let out = self.host.run(Command { argv, timeout: Duration::from_secs(10), ..Default::default() }).await;
        (out.code == Some(0)).then_some(out.stdout)
    }

    async fn keychain_token(&self) -> Result<String, String> {
        if !keychain_on(&self.env) {
            return Err("Portachiavi spento per questo processo (TOPICS_CREDENTIALS_KEYCHAIN=0)".into());
        }
        let text = self.keychain(KEYCHAIN_SERVICE).await.ok_or("voce «Claude Code-credentials» assente nel Portachiavi")?;
        let json: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        json["claudeAiOauth"]["accessToken"].as_str().map(str::to_string).ok_or_else(|| "voce del Portachiavi senza token".into())
    }

    fn account_token(&self, account: &str) -> Result<String, String> {
        let json = read_json(&account_file(&self.accounts_dir()?, account)?)?;
        json["claudeAiOauth"]["accessToken"].as_str().map(str::to_string).ok_or_else(|| format!("account {account} senza token"))
    }

    /// The configured account if it can open sessions, else the first that can, else the Keychain login.
    fn resolve_account(&self) -> Option<String> {
        let wanted = self.account.as_deref()?;
        let dir = self.accounts_dir().ok()?;
        let usable = |account: &str| {
            account_file(&dir, account).and_then(|p| read_json(&p)).is_ok_and(|j| {
                let scopes = if j["claudeAiOauth"]["scopes"].is_null() { &j["scopes"] } else { &j["claudeAiOauth"]["scopes"] };
                has_session_scopes(&strings(scopes))
            })
        };
        if usable(wanted) {
            return Some(wanted.into());
        }
        let mut others: Vec<String> = std::fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .filter_map(|e| Some(e.ok()?.file_name().to_str()?.strip_suffix(".json")?.to_string()))
            .collect();
        others.sort();
        let other = others.into_iter().find(|a| a != wanted && usable(a));
        let message = format!(
            "[claude-cloud] account {wanted} senza scope {}: uso {}",
            SESSION_SCOPES.join("+"),
            other.as_deref().unwrap_or("il login del Portachiavi")
        );
        if lock(&self.logged).insert(message.clone()) {
            eprintln!("{message}");
        }
        other
    }

    /// `.credentials.json` of the folder (Linux), else its Keychain item (macOS).
    async fn read_dir_login(&self, dir: &str) -> Option<DirLogin> {
        let text = match std::fs::read_to_string(Path::new(dir).join(".credentials.json")) {
            Ok(text) => text,
            Err(_) if cfg!(target_os = "macos") && keychain_on(&self.env) => self.keychain(&dir_keychain_service(dir)).await?,
            Err(_) => return None,
        };
        parse_dir_login(dir, &text)
    }

    /// Asks the CLI to renew a token past or near its end; Topics never renews it.
    async fn renewed_dir_login(&self, dir: &str) -> Option<DirLogin> {
        let login = self.read_dir_login(dir).await?;
        if login.expires_at.is_none_or(|at| at - js::now_ms() > RENEW_MARGIN_MS) {
            return Some(login);
        }
        let command = Command {
            argv: ["claude", "auth", "status"].map(str::to_string).to_vec(),
            env: vec![("CLAUDE_CONFIG_DIR".into(), dir.into())],
            timeout: Duration::from_secs(30),
            ..Default::default()
        };
        self.host.run(command).await;
        self.read_dir_login(dir).await
    }

    async fn dir_quota(&self, token: &str, dir: &str) -> Option<Quota> {
        if let Some((at, quota)) = lock(&self.usage).get(dir) {
            if at.elapsed() < USAGE_TTL {
                return *quota;
            }
        }
        let quota = self.fetch_quota(token).await;
        lock(&self.usage).insert(dir.into(), (Instant::now(), quota));
        quota
    }

    async fn fetch_quota(&self, token: &str) -> Option<Quota> {
        let response = self
            .http
            .get(&self.endpoints.usage)
            .header("Authorization", format!("Bearer {token}"))
            .header("anthropic-beta", "oauth-2025-04-20")
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            eprintln!("[usage] the usage endpoint answered {}: the plan usage is unreadable", response.status().as_u16());
            return None;
        }
        let usage = parse_usage(&serde_json::from_str(&response.text().await.ok()?).ok()?);
        let used = [usage.five_hour, usage.seven_day].iter().flatten().fold(0.0_f64, |m, w| m.max(w.utilization));
        let wall = usage.seven_day.filter(|w| w.utilization >= EXHAUSTED_AT).map(|w| w.resets_at_ms.unwrap_or(js::now_ms() as f64 + 3_600_000.0));
        Some(((1.0 - used / 100.0).max(0.0), wall))
    }

    /// Among all folders: those that can open sessions and are not at the weekly wall, most quota first.
    async fn choose_dir_login(&self, dirs: &[String]) -> Option<DirLogin> {
        let now = js::now_ms() as f64;
        let mut best: Option<(f64, DirLogin)> = None;
        for dir in dirs {
            let Some(login) = self.renewed_dir_login(dir).await.filter(DirLogin::can_open_sessions) else { continue };
            let quota = self.dir_quota(&login.access_token, dir).await;
            if quota.and_then(|q| q.1).is_some_and(|wall| wall > now) {
                continue;
            }
            // An unreadable quota ranks after any read one; ties keep the listed order.
            let left = quota.map_or(-1.0, |q| q.0);
            if best.as_ref().is_none_or(|(b, _)| left > *b) {
                best = Some((left, login));
            }
        }
        best.map(|(_, login)| login)
    }

    async fn org_for(&self, account: Option<&str>, token: &str) -> Result<String, String> {
        // The Keychain login is read fresh every time, and so is its org.
        let Some(account) = account else {
            let json = read_json(&self.home()?.join(".claude.json"))?;
            return json["oauthAccount"]["organizationUuid"].as_str().map(str::to_string).ok_or_else(|| "~/.claude.json senza organizzazione".into());
        };
        if let Some(org) = lock(&self.orgs).get(account) {
            return Ok(org.clone());
        }
        let response = self
            .http
            .get(&self.endpoints.profile)
            .header("Authorization", format!("Bearer {token}"))
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "oauth-2025-04-20")
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            return Err(format!("profilo {account}: {}", response.status().as_u16()));
        }
        let body: Value = serde_json::from_str(&response.text().await.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let org = body["organization"]["uuid"].as_str().ok_or_else(|| format!("profilo {account}: senza organizzazione"))?.to_string();
        lock(&self.orgs).insert(account.into(), org.clone());
        Ok(org)
    }

    async fn login(&self, token: String, org_key: Option<&str>, account_id: String) -> Result<Login, String> {
        let org_uuid = self.org_for(org_key, &token).await?;
        Ok(Login { access_token: token, org_uuid, account_id: Some(account_id) })
    }

    /// `credentialsFor(account)(pin)`. `pin`: the account a session was launched on.
    pub async fn get(&self, pin: Option<&str>) -> Result<Login, String> {
        if !self.endpoints.is_real(&self.endpoints.api()) {
            return Ok(Login::fake());
        }
        let dirs = config_dirs(&self.env);
        if !dirs.is_empty() {
            let login = match pin {
                Some(pin) => self
                    .renewed_dir_login(pin)
                    .await
                    .filter(|l| dirs.iter().any(|d| d == pin) && l.can_open_sessions())
                    .ok_or_else(|| format!("la cartella di login {pin} della sessione non è più leggibile"))?,
                None => self.choose_dir_login(&dirs).await.ok_or(
                    "nessuna cartella di login dedicata può aprire sessioni cloud (senza scope, al muro settimanale o non rinnovabile)",
                )?,
            };
            return self.login(login.access_token, Some(&login.dir), login.dir.clone()).await;
        }
        if let Some(pin) = pin.filter(|p| *p != "keychain") {
            let token = self.account_token(pin)?;
            return self.login(token, Some(pin), pin.into()).await;
        }
        let chosen = self.resolve_account();
        let token = match &chosen {
            Some(account) => self.account_token(account)?,
            None => self.keychain_token().await?,
        };
        self.login(token, chosen.as_deref(), chosen.clone().unwrap_or_else(|| "keychain".into())).await
    }
}

/// `cloudCredentialsPresent()`: the boot's yes or no. Blocking, five seconds at
/// most. `TOPICS_CLAUDE_CLOUD=0` switches the cloud off.
pub fn credentials_present(env: &HashMap<String, String>) -> bool {
    if env.get("TOPICS_CLAUDE_CLOUD").is_some_and(|v| v == "0") {
        return false;
    }
    let dirs = config_dirs(env);
    if !dirs.is_empty() {
        return dirs.iter().any(|dir| {
            let text = std::fs::read_to_string(Path::new(dir).join(".credentials.json")).ok().or_else(|| {
                (cfg!(target_os = "macos") && keychain_on(env))
                    .then(|| security(&["find-generic-password", "-s", &dir_keychain_service(dir), "-w"]))
                    .flatten()
            });
            text.and_then(|t| parse_dir_login(dir, &t)).is_some_and(|l| l.can_open_sessions())
        });
    }
    if !cfg!(target_os = "macos") || !keychain_on(env) {
        return false;
    }
    // A locked Keychain is seen without `security`, which would open the password dialog.
    if keychain_unlocked() == Some(false) {
        return false;
    }
    security(&["find-generic-password", "-s", KEYCHAIN_SERVICE]).is_some()
}

/// `security <args>`: its output when it exits 0 within five seconds.
fn security(args: &[&str]) -> Option<String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = std::process::Command::new("security").args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                child.stdout.take()?.read_to_string(&mut out).ok()?;
                return status.success().then_some(out);
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Asked to the Security framework, which answers without any dialog. `None`: could not tell.
#[cfg(target_os = "macos")]
fn keychain_unlocked() -> Option<bool> {
    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainCopyDefault(keychain: *mut *const std::ffi::c_void) -> i32;
        fn SecKeychainGetStatus(keychain: *const std::ffi::c_void, status: *mut u32) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(object: *const std::ffi::c_void);
    }
    let mut keychain = std::ptr::null();
    // SAFETY: both calls get valid out pointers; the reference is released once.
    unsafe {
        if SecKeychainCopyDefault(&mut keychain) != 0 || keychain.is_null() {
            return None;
        }
        let mut status = 0u32;
        let asked = SecKeychainGetStatus(keychain, &mut status);
        CFRelease(keychain);
        (asked == 0).then_some(status & 1 == 1)
    }
}

#[cfg(not(target_os = "macos"))]
fn keychain_unlocked() -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{BoxFuture, Output};

    struct NoHost;
    impl Host for NoHost {
        fn run(&self, _: Command) -> BoxFuture<'_, Output> {
            Box::pin(async { Output::default() })
        }
        fn newest_claude_id(&self, family: &str) -> String {
            family.into()
        }
    }

    #[test]
    fn the_keychain_service_of_a_folder_has_its_hash() {
        // sha256("abc") starts with ba7816bf.
        assert_eq!(dir_keychain_service("abc"), "Claude Code-credentials-ba7816bf");
    }

    #[tokio::test]
    async fn a_moved_base_never_reads_the_real_token_and_names_cannot_walk() {
        let endpoints = Arc::new(Endpoints::default());
        let env = Arc::new(HashMap::from([("HOME".to_string(), "/nonexistent".to_string())]));
        let creds = Credentials::new(None, endpoints.clone(), env, Arc::new(NoHost));
        endpoints.set_api(Some("http://127.0.0.1:1/"));
        assert_eq!(creds.get(None).await.unwrap().access_token, "e2e-fake");
        assert_eq!(endpoints.api(), "http://127.0.0.1:1");
        endpoints.set_api(None);
        assert!(creds.get(Some("../../x")).await.err().unwrap().contains("non valido"));
        assert!(creds.get(None).await.is_err());
    }
}
