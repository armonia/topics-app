//! Credentials for the sessions API: the OAuth token of the account logged into
//! Claude Code (Keychain), of a switcher account, or of a dedicated login folder.
//! Read again on every call because the token rotates; never printed.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use topics_server_core::secret_cache::{file_stamp, keychain_stamp, SecretCache};

use super::accounts::{can_open_sessions, json_names, read_text, scopes, switcher_accounts_dir, AccountQuota, ACCOUNT_QUOTA_THRESHOLD, SESSION_SCOPES};
use super::api::{ApiBase, CloudCredentials, Credentials};
use super::commands::{Command, CommandOutput, Commands};
use super::http::{Http, HttpRequest};
use super::keychain::default_keychain_unlocked;
use super::usage::{fetch_usage, EXHAUSTED_AT};
use super::{js, lock, Clock, Log};

/// The environment of the server, read when it is needed.
#[derive(Clone)]
pub struct CloudEnv {
    pub vars: Arc<dyn Fn(&str) -> Option<String> + Send + Sync>,
    pub home: PathBuf,
    /// The Keychain exists only there.
    pub macos: bool,
}

impl CloudEnv {
    pub fn var(&self, name: &str) -> Option<String> {
        (self.vars)(name)
    }

    pub fn keychain_off(&self) -> bool {
        self.var("TOPICS_CREDENTIALS_KEYCHAIN").as_deref() == Some("0")
    }

    /// Dedicated login folders (`TOPICS_CLAUDE_CLOUD_CONFIG_DIRS`), colon
    /// separated as in Bun: a Windows path with its drive is cut in two.
    pub fn cloud_config_dirs(&self) -> Vec<String> {
        let all = self.var("TOPICS_CLAUDE_CLOUD_CONFIG_DIRS").unwrap_or_default();
        all.split(':').map(js::trim).filter(|d| !d.is_empty()).map(str::to_owned).collect()
    }
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirLogin {
    pub dir: String,
    pub access_token: String,
    pub scopes: Value,
    pub expires_at: Option<f64>,
}

/// The token never reaches a log through `{:?}`.
impl std::fmt::Debug for DirLogin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DirLogin").field("dir", &self.dir).field("scopes", &self.scopes).field("expires_at", &self.expires_at).finish_non_exhaustive()
    }
}

impl DirLogin {
    pub fn can_open_sessions(&self) -> bool {
        can_open_sessions(Some(&self.scopes))
    }

    fn parse(dir: &str, text: &str) -> Option<Self> {
        let login: Value = serde_json::from_str(text).ok()?;
        let oauth = login.get("claudeAiOauth")?;
        let token = oauth.get("accessToken").filter(|t| js::truthy(Some(t)))?;
        Some(Self {
            dir: dir.to_owned(),
            access_token: js::string(Some(token)),
            scopes: oauth.get("scopes").filter(|s| !s.is_null()).cloned().unwrap_or_else(|| Value::Array(Vec::new())),
            expires_at: oauth.get("expiresAt").and_then(Value::as_f64),
        })
    }
}

/// Keychain service where the macOS CLI keeps the login of a `CLAUDE_CONFIG_DIR`:
/// the default name plus the first 8 hex of sha256(dir).
pub fn dir_keychain_service(dir: &str) -> String {
    let digest: String = Sha256::digest(dir.as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("Claude Code-credentials-{digest}")
}

/// A token this close to its end is renewed before use.
pub const RENEW_MARGIN_MS: i64 = 10 * 60_000;
const USAGE_TTL_MS: i64 = 60_000;

/// Fraction of quota left in a folder's account (0..1) and the end of its weekly wall.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DirQuota {
    pub quota_left: f64,
    pub weekly_wall_until_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirChoice {
    pub login: DirLogin,
    pub quota_left: Option<f64>,
}

/// What the logins reach outside: `usage_url` is [`super::usage::USAGE_URL`]
/// unless `OAUTH_USAGE_URL_OVERRIDE` moved it.
pub struct LoginsDeps {
    pub env: CloudEnv,
    pub base: ApiBase,
    pub commands: Arc<dyn Commands>,
    pub http: Arc<dyn Http>,
    pub usage_url: String,
    pub now: Clock,
    pub log: Log,
}

/// The logins of this machine with what Bun kept in module caches: usage per
/// folder (one minute), the organization of each account, warnings already said.
pub struct Logins {
    deps: LoginsDeps,
    logged: Mutex<HashSet<String>>,
    usage: Mutex<HashMap<String, (i64, Option<DirQuota>)>>,
    last_quota_left: Mutex<Option<f64>>,
    orgs: Mutex<HashMap<String, String>>,
    /// Keychain answers until the Keychain changes, account files until they do.
    found: SecretCache<CommandOutput>,
    files: SecretCache<String>,
}

fn parse_json(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|e| format!("JSON Parse error: {e}"))
}

/// `readFileSync(..)` with the words of its error.
fn read_file(path: &Path) -> Result<String, String> {
    read_text(path).map_err(|e| {
        let open = path.display();
        match e.kind() {
            std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, open '{open}'"),
            std::io::ErrorKind::PermissionDenied => format!("EACCES: permission denied, open '{open}'"),
            _ => format!("{e}, open '{open}'"),
        }
    })
}

/// A login with no token is sent as the word «undefined», as Bun does: the API refuses it.
fn token_of(login: &Value) -> Result<String, String> {
    let oauth = login.get("claudeAiOauth").filter(|o| !o.is_null()).ok_or("the login has no claudeAiOauth")?;
    Ok(js::string(oauth.get("accessToken")))
}

impl Logins {
    pub fn new(deps: LoginsDeps) -> Self {
        Self { deps, logged: Mutex::default(), usage: Mutex::default(), last_quota_left: Mutex::default(), orgs: Mutex::default(), found: SecretCache::default(), files: SecretCache::default() }
    }

    pub fn env(&self) -> &CloudEnv {
        &self.deps.env
    }

    pub(crate) fn commands(&self) -> &dyn Commands {
        self.deps.commands.as_ref()
    }

    fn accounts_dir(&self) -> PathBuf {
        switcher_accounts_dir(&self.deps.env.home)
    }

    fn keychain_locked_out(&self) -> bool {
        self.deps.env.macos && !self.deps.env.keychain_off() && default_keychain_unlocked() == Some(false)
    }

    /// After a refusal. While the Keychain is locked nothing can be read again,
    /// so the copy in memory stays.
    pub fn forget_secrets(&self) {
        if self.keychain_locked_out() {
            return;
        }
        self.found.clear();
        self.files.clear();
    }

    /// `security find-generic-password … -w`, run again only when the Keychain
    /// changed; never on a locked one.
    async fn find_secret(&self, service: &str) -> CommandOutput {
        let stamp = keychain_stamp(&self.deps.env.home);
        if let Some(kept) = self.found.get_or_held(service, stamp.as_ref(), || default_keychain_unlocked() == Some(false)) {
            return kept;
        }
        if default_keychain_unlocked() == Some(false) {
            return CommandOutput::default();
        }
        let r = self.commands().run(Command::new(&["security", "find-generic-password", "-s", service, "-w"], Duration::from_secs(10))).await;
        if matches!(r.code, Some(0 | 44)) {
            self.found.set(service, stamp, r.clone());
        }
        r
    }

    /// `read_file` of a login, done again only when it changed.
    fn read_login_file(&self, path: &Path) -> Result<String, String> {
        let (key, stamp) = (path.to_string_lossy().into_owned(), file_stamp(path));
        if let Some(kept) = self.files.get(&key, stamp.as_ref()) {
            return Ok(kept);
        }
        let text = read_file(path)?;
        self.files.set(&key, stamp, text.clone());
        Ok(text)
    }

    async fn keychain_token(&self) -> Result<String, String> {
        if self.deps.env.keychain_off() {
            return Err("Portachiavi spento per questo processo (TOPICS_CREDENTIALS_KEYCHAIN=0)".into());
        }
        let r = self.find_secret("Claude Code-credentials").await;
        if r.code != Some(0) {
            return Err("voce «Claude Code-credentials» assente nel Portachiavi".into());
        }
        token_of(&parse_json(&r.stdout)?)
    }

    fn account_token(&self, account: &str) -> Result<String, String> {
        token_of(&parse_json(&self.read_login_file(&self.accounts_dir().join(format!("{account}.json")))?)?)
    }

    /// The account to use: the configured one if it can open sessions, else the
    /// first switcher account that can, else the Keychain login (`None`).
    pub fn resolve_cloud_account(&self, wanted: Option<&str>) -> Option<String> {
        let wanted = wanted.filter(|w| !w.is_empty())?;
        let dir = self.accounts_dir();
        let able = |name: &str| {
            let login = read_text(&dir.join(format!("{name}.json"))).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
            login.is_some_and(|l| can_open_sessions(scopes(&l)))
        };
        if able(wanted) {
            return Some(wanted.to_owned());
        }
        let mut others = json_names(&dir).unwrap_or_default();
        others.sort();
        let alt = others.into_iter().find(|a| a != wanted && able(a));
        let msg = format!(
            "[claude-cloud] account {wanted} senza scope {}: uso {}",
            SESSION_SCOPES.join("+"),
            alt.as_deref().unwrap_or("il login del Portachiavi")
        );
        // Credentials are read again on every call: say it once per change.
        if lock(&self.logged).insert(msg.clone()) {
            (self.deps.log)(&msg);
        }
        alt
    }

    async fn dir_keychain_blob(&self, dir: &str) -> Option<String> {
        if !self.deps.env.macos || self.deps.env.keychain_off() {
            return None;
        }
        let r = self.find_secret(&dir_keychain_service(dir)).await;
        if r.timed_out {
            (self.deps.log)("[claude-cloud] Keychain read skipped: no answer within 10 s");
        }
        (r.code == Some(0)).then_some(r.stdout)
    }

    /// The credentials the CLI keeps for a folder of its own: `.credentials.json`
    /// in it, else the folder's Keychain item (macOS writes only there).
    pub async fn read_dir_login(&self, dir: &str) -> Option<DirLogin> {
        let text = match read_text(&Path::new(dir).join(".credentials.json")) {
            Ok(text) => text,
            Err(_) => self.dir_keychain_blob(dir).await?,
        };
        DirLogin::parse(dir, &text)
    }

    /// The first folder whose login can open sessions, with no renewal.
    pub async fn pick_dir_login(&self, dirs: &[String]) -> Option<DirLogin> {
        for dir in dirs {
            if let Some(login) = self.read_dir_login(dir).await.filter(DirLogin::can_open_sessions) {
                return Some(login);
            }
        }
        None
    }

    /// Reads a folder's login, asking the official CLI to renew it first when its
    /// end is past or near: Topics never renews a token itself.
    pub async fn renewed_dir_login(&self, dir: &str) -> Option<DirLogin> {
        let now = (self.deps.now)();
        let login = self.read_dir_login(dir).await?;
        if login.expires_at.is_none_or(|end| end - now as f64 > RENEW_MARGIN_MS as f64) {
            return Some(login);
        }
        // The CLI could not save the renewed pair in a locked Keychain either, and would open its dialog.
        if self.keychain_locked_out() {
            return Some(login).filter(|l| l.expires_at.is_some_and(|end| end > now as f64));
        }
        let mut renew = Command::new(&["claude", "auth", "status"], Duration::from_secs(30));
        renew.env.push(("CLAUDE_CONFIG_DIR".into(), dir.to_owned()));
        self.commands().run(renew).await;
        self.read_dir_login(dir).await
    }

    async fn dir_quota(&self, token: &str, dir: &str) -> Option<DirQuota> {
        let now = (self.deps.now)();
        if let Some((at, quota)) = lock(&self.usage).get(dir).copied() {
            if now - at < USAGE_TTL_MS {
                return quota;
            }
        }
        let quota = fetch_usage(self.deps.http.as_ref(), &self.deps.usage_url, token, &self.deps.log).await.map(|u| {
            let used = |w: Option<super::usage::UsageWindow>| w.map_or(0.0, |w| w.utilization);
            let wall = u.seven_day.filter(|w| w.utilization >= EXHAUSTED_AT);
            DirQuota {
                quota_left: (1.0 - used(u.five_hour).max(used(u.seven_day)) / 100.0).max(0.0),
                weekly_wall_until_ms: wall.map(|w| w.resets_at_ms.unwrap_or_else(|| (self.deps.now)().saturating_add(3_600_000))),
            }
        });
        lock(&self.usage).insert(dir.to_owned(), (now, quota));
        quota
    }

    /// Among all the folders: renews the near-expiry ones, drops those that
    /// cannot open sessions or sit at the weekly wall, takes the one with the most
    /// quota left (an unreadable quota ranks last).
    pub async fn choose_dir_login(&self, dirs: &[String]) -> Option<DirChoice> {
        let now = (self.deps.now)();
        let mut found = Vec::new();
        for dir in dirs {
            let Some(login) = self.renewed_dir_login(dir).await.filter(DirLogin::can_open_sessions) else { continue };
            let quota = self.dir_quota(&login.access_token, dir).await;
            if quota.and_then(|q| q.weekly_wall_until_ms).is_some_and(|wall| wall > now) {
                continue;
            }
            found.push(DirChoice { login, quota_left: quota.map(|q| q.quota_left) });
        }
        found.sort_by(|a, b| b.quota_left.unwrap_or(-1.0).total_cmp(&a.quota_left.unwrap_or(-1.0)));
        let best = found.into_iter().next();
        *lock(&self.last_quota_left) = best.as_ref().and_then(|b| b.quota_left);
        best
    }

    /// Quota left of the folder the last choice took; `None` until read.
    pub fn cloud_quota_left(&self) -> Option<f64> {
        *lock(&self.last_quota_left)
    }

    async fn org_for(&self, account: Option<&str>, token: &str) -> Result<String, String> {
        // The Keychain login is read fresh every call, and so is its org: cached,
        // a login switched to another account sent the new token with the old org.
        let Some(account) = account else {
            let me = parse_json(&read_file(&self.deps.env.home.join(".claude.json"))?)?;
            let account = me.get("oauthAccount").filter(|a| !a.is_null()).ok_or(".claude.json has no oauthAccount")?;
            return Ok(js::string(account.get("organizationUuid")));
        };
        if let Some(org) = lock(&self.orgs).get(account) {
            return Ok(org.clone());
        }
        // `~/.claude.json` only describes the logged-in account: the others' org comes from the profile.
        let request = HttpRequest {
            method: "GET",
            url: "https://api.anthropic.com/api/oauth/profile".into(),
            headers: vec![
                ("Authorization", format!("Bearer {token}")),
                ("anthropic-version", "2023-06-01".into()),
                ("anthropic-beta", "oauth-2025-04-20".into()),
            ],
            body: None,
            timeout: Duration::from_secs(20),
        };
        let res = self.deps.http.send(request).await?;
        if !res.ok() {
            return Err(format!("profilo {account}: {}", res.status));
        }
        let profile: Value = parse_json(&res.body)?;
        let organization = profile.get("organization").filter(|o| !o.is_null()).ok_or_else(|| format!("profilo {account}: no organization"))?;
        let org = js::string(organization.get("uuid"));
        lock(&self.orgs).insert(account.to_owned(), org.clone());
        Ok(org)
    }

    /// The credentials of the configured `account`, or of the one a session is pinned to.
    pub async fn credentials_for(&self, account: Option<&str>, pin: Option<&str>) -> Result<CloudCredentials, String> {
        // A fake API never sees the real token.
        if !self.deps.base.is_real() {
            return Ok(CloudCredentials { access_token: "e2e-fake".into(), org_uuid: "e2e-fake".into(), account_id: Some("e2e-fake".into()) });
        }
        let pin = pin.filter(|p| !p.is_empty());
        let dirs = self.deps.env.cloud_config_dirs();
        if !dirs.is_empty() {
            let login = match pin {
                // A session already launched stays with the folder that created it.
                Some(pin) => self
                    .renewed_dir_login(pin)
                    .await
                    .filter(|l| dirs.iter().any(|d| d == pin) && l.can_open_sessions())
                    .ok_or_else(|| format!("la cartella di login {pin} della sessione non è più leggibile"))?,
                None => {
                    self.choose_dir_login(&dirs)
                        .await
                        .ok_or("nessuna cartella di login dedicata può aprire sessioni cloud (senza scope, al muro settimanale o non rinnovabile)")?
                        .login
                }
            };
            let org_uuid = self.org_for(Some(&login.dir), &login.access_token).await?;
            return Ok(CloudCredentials { access_token: login.access_token, org_uuid, account_id: Some(login.dir) });
        }
        // An account named by the rotation, or the one a session was launched on.
        let chosen = match pin.filter(|p| *p != "keychain") {
            Some(pin) => Some(pin.to_owned()),
            None => self.resolve_cloud_account(account),
        };
        let access_token = match &chosen {
            Some(name) => self.account_token(name)?,
            None => self.keychain_token().await?,
        };
        let org_uuid = self.org_for(chosen.as_deref(), &access_token).await?;
        Ok(CloudCredentials { access_token, org_uuid, account_id: Some(chosen.unwrap_or_else(|| "keychain".into())) })
    }

    /// The two windows of one switcher account, read with its own token.
    /// `Ok(None)` = the endpoint does not read, `Err` = the login does not.
    pub async fn switcher_account_quota(&self, account: &str) -> Result<Option<AccountQuota>, String> {
        let token = self.account_token(account)?;
        let Some(u) = fetch_usage(self.deps.http.as_ref(), &self.deps.usage_url, &token, &self.deps.log).await else { return Ok(None) };
        let spent = [u.five_hour, u.seven_day].into_iter().flatten().filter(|w| w.utilization >= ACCOUNT_QUOTA_THRESHOLD);
        Ok(Some(AccountQuota {
            five_hour: u.five_hour.map(|w| w.utilization),
            seven_day: u.seven_day.map(|w| w.utilization),
            resets_at_ms: spent.map(|w| w.resets_at_ms.unwrap_or(0)).max(),
            week_resets_at_ms: u.seven_day.and_then(|w| w.resets_at_ms),
        }))
    }
}

/// The logins as the API client asks for them, with the configured account
/// (absent = the one logged into Claude Code).
pub struct AccountCredentials {
    pub logins: Arc<Logins>,
    pub account: Option<String>,
}

#[async_trait]
impl Credentials for AccountCredentials {
    async fn credentials(&self, pin: Option<&str>) -> Result<CloudCredentials, String> {
        self.logins.credentials_for(self.account.as_deref(), pin).await
    }
    fn forget(&self) {
        self.logins.forget_secrets();
    }
}
