//! The OAuth credentials the engine talks to Anthropic with (`auth.ts`).
//!
//! The login belongs to the official CLI: this reads its Keychain item and
//! files, renews the pair when it is spent and writes it back where it was read
//! (the refresh token rotates). Bun and Rust may share the same files, so the
//! lock protocol is the TypeScript one, byte for byte. No token is ever logged.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::future::{BoxFuture, FutureExt, Shared};
use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_core::secret_cache::{file_stamp, keychain_stamp, keychain_unlocked, SecretCache, Stamp};

use super::cli_user_agent::CliUserAgent;
use super::env::{js_number, number_value, pretty, slice_utf16, truthy, Env};
use crate::ports::{AtomicFiles, SecurityCli, SecurityOutput};

/// Claude Code's public client id (PKCE: it identifies, it does not authenticate).
const CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
pub const OAUTH_TOKEN_URL_DEFAULT: &str = "https://platform.claude.com/v1/oauth/token";
const SCOPES: &str = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const REFRESH_MARGIN_MS: f64 = 5.0 * 60.0 * 1000.0;
const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
/// The pseudo-path that marks a Keychain-sourced credential for lock and write.
pub const KEYCHAIN_SOURCE: &str = "keychain:Claude Code-credentials";
pub const EXHAUSTED_FALLBACK_MS: i64 = 30 * 60_000;
const KEYCHAIN_PRESENCE_TTL: Duration = Duration::from_secs(30);
/// A renewal rotates the refresh token, and a locked Keychain cannot take the
/// new pair back. `~/.jcode/auth.json` mirrors the same pair, so nothing is
/// renewed from the files either until it is unlocked.
const LOCKED_RENEWAL: &str = "OAUTH_KEYCHAIN_LOCKED: the Keychain is locked, so the Claude credentials cannot be renewed. Unlock it and retry.";
/// One line of `security -i` is cut at a fixed buffer (4096 bytes): stay under.
const SECURITY_MAX_LINE: usize = 3500;

/// A double-quoted word of `security -i`'s own tokenizer.
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The lock and renewal deadlines; only tests change them.
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub lock_stale_ms: i64,
    pub lock_timeout: Duration,
    pub lock_retry: Duration,
    /// Short enough to save the rotated pair before the lock looks abandoned.
    pub refresh_timeout: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            lock_stale_ms: 30_000,
            lock_timeout: Duration::from_millis(20_000),
            lock_retry: Duration::from_millis(50),
            refresh_timeout: Duration::from_millis(10_000),
        }
    }
}

/// `Debug` is deliberately absent: a credential must not reach a log by accident.
#[derive(Clone, Default, PartialEq)]
pub struct Credentials {
    pub access_token: String,
    pub refresh_token: String,
    /// Epoch milliseconds.
    pub expires_at: f64,
    pub scopes: Option<Value>,
    pub subscription_type: Option<Value>,
    /// Which Max a `max` subscription is; read for the user menu.
    pub rate_limit_tier: Option<Value>,
}

impl Credentials {
    /// The object `readCredentials` returns. It carries the tokens.
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("accessToken".into(), Value::from(self.access_token.as_str()));
        map.insert("refreshToken".into(), Value::from(self.refresh_token.as_str()));
        map.insert("expiresAt".into(), number_value(self.expires_at));
        for (key, value) in [
            ("scopes", &self.scopes),
            ("subscriptionType", &self.subscription_type),
            ("rateLimitTier", &self.rate_limit_tier),
        ] {
            if let Some(value) = value {
                map.insert(key.into(), value.clone());
            }
        }
        Value::Object(map)
    }
}

/// A credential and the source it was read from.
#[derive(Clone)]
pub struct Sourced {
    pub creds: Credentials,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AuthError {
    /// Every account is spent (`AllAccountsExhaustedError`).
    #[error("{message}")]
    AllAccountsExhausted { message: String, until_ms: i64 },
    #[error("{0}")]
    Failed(String),
}

/// `tokenUrlFromEnv`: an override is honoured only on the loopback, because the
/// address receives a credential.
pub fn token_url_from_env(raw: Option<&str>, name: &str, secret: &str) -> Option<String> {
    let raw = raw.filter(|r| !r.is_empty())?;
    let url = reqwest::Url::parse(raw).ok()?;
    if !is_loopback(url.host_str().unwrap_or("")) {
        eprintln!("[auth] {name} ignorata: \"{raw}\" non punta al loopback. Quell'indirizzo riceverebbe {secret}."); // allow-italian: same log line as auth.ts
        return None;
    }
    Some(raw.to_string())
}

pub(crate) fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "::1" | "[::1]" | "localhost")
}

/// A client that never routes a loopback address through a proxy: the token
/// would leave with it.
pub(crate) fn http_client(url: &str) -> reqwest::Client {
    let loopback = reqwest::Url::parse(url).is_ok_and(|u| is_loopback(u.host_str().unwrap_or("")));
    let mut builder = crate::outbound_client::client_builder();
    if loopback {
        builder = builder.no_proxy();
    }
    builder.build().unwrap_or_default()
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `parseAnyFormat`: the CLI's file or jcode's.
pub fn parse_any_format(raw: &Value) -> Option<Credentials> {
    let text = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
    if let Some(cc) = raw.get("claudeAiOauth") {
        let access = text(cc.get("accessToken"));
        // `claude setup-token` has no refresh token (`null`) and is still valid.
        let renewable = truthy(cc.get("refreshToken")) || cc.get("refreshToken") == Some(&Value::Null);
        if !access.is_empty() && renewable {
            let expires = js_number(cc.get("expiresAt"));
            return Some(Credentials {
                access_token: access,
                refresh_token: text(cc.get("refreshToken")),
                expires_at: if expires.is_nan() { 0.0 } else { expires },
                scopes: cc.get("scopes").cloned(),
                subscription_type: cc.get("subscriptionType").cloned(),
                rate_limit_tier: cc.get("rateLimitTier").cloned(),
            });
        }
    }
    let account = raw.get("anthropic_accounts").and_then(Value::as_array)?.first()?;
    let (access, refresh) = (text(account.get("access")), text(account.get("refresh")));
    if access.is_empty() || refresh.is_empty() {
        return None;
    }
    let expires = js_number(account.get("expires"));
    Some(Credentials {
        access_token: access,
        refresh_token: refresh,
        expires_at: if expires.is_nan() { 0.0 } else { expires },
        ..Credentials::default()
    })
}

fn read_json(path: &str) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()
}

/// `pickCredentials`: a live access token wins; else the least expired.
fn pick(mut candidates: Vec<Sourced>) -> Option<Sourced> {
    let now = js::now_ms() as f64;
    if let Some(i) = candidates.iter().position(|c| c.creds.expires_at - now > REFRESH_MARGIN_MS) {
        return Some(candidates.swap_remove(i));
    }
    candidates.sort_by(|a, b| b.creds.expires_at.partial_cmp(&a.creds.expires_at).unwrap_or(std::cmp::Ordering::Equal));
    candidates.into_iter().next()
}

/// The chain a credential belongs to: the refresh token survives renewals.
fn account_key(c: &Credentials) -> &str {
    if c.refresh_token.is_empty() {
        &c.access_token
    } else {
        &c.refresh_token
    }
}

fn login_user(env: &Env) -> String {
    if let Some(user) = env.truthy("USER").or_else(|| env.truthy("LOGNAME")) {
        return user;
    }
    match os_user_name() {
        Some(name) if name != "unknown" => name,
        _ => String::new(),
    }
}

#[cfg(unix)]
fn os_user_name() -> Option<String> {
    let mut passwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer refers to a live local of the declared size.
    let code = unsafe { libc::getpwuid_r(libc::geteuid(), &mut passwd, buffer.as_mut_ptr(), buffer.len(), &mut found) };
    if code != 0 || found.is_null() || passwd.pw_name.is_null() {
        return None;
    }
    // SAFETY: `pw_name` is a C string inside `buffer`, filled by the call above.
    let name = unsafe { std::ffi::CStr::from_ptr(passwd.pw_name) };
    name.to_str().ok().map(str::to_string)
}

#[cfg(not(unix))]
fn os_user_name() -> Option<String> {
    None
}

/// A renewed pair the disk refused: the one on disk is already dead, so this is
/// preferred and re-saved on every read.
struct Unsaved {
    id: u64,
    creds: Credentials,
    source: String,
    /// What the source held when the write failed: anything else there means
    /// somebody wrote after us.
    replaced_refresh: String,
    error: String,
}

#[derive(Default)]
struct State {
    exhausted: HashMap<String, i64>,
    source_path: Option<String>,
    unsaved: Option<Unsaved>,
    keychain_present: Option<bool>,
    keychain_present_at: Option<Instant>,
}

type Renewal = Shared<BoxFuture<'static, Result<Credentials, AuthError>>>;

enum Stale {
    /// Past its expiry margin.
    Margin,
    /// Still the very token the API refused.
    Token(String),
}

impl Stale {
    fn holds(&self, c: &Credentials) -> bool {
        match self {
            Stale::Margin => c.expires_at - js::now_ms() as f64 <= REFRESH_MARGIN_MS,
            Stale::Token(token) => c.access_token == *token,
        }
    }
}

struct Inner {
    env: Env,
    timing: Timing,
    token_url: String,
    user_agent: Arc<CliUserAgent>,
    files: Arc<dyn AtomicFiles>,
    security: Arc<dyn SecurityCli>,
    state: Mutex<State>,
    in_flight: Mutex<Option<Renewal>>,
    /// Held while the Keychain is asked whether it has a login.
    asking: tokio::sync::Mutex<()>,
    next_id: AtomicU64,
    /// One `security` per lookup and per change of the Keychain, one read per change of a file.
    lookups: SecretCache<SecurityOutput>,
    documents: SecretCache<Value>,
    /// Asked before `security`, which on a locked Keychain opens the password dialog.
    unlocked: Mutex<fn() -> Option<bool>>,
}

/// One process's view of the credentials. Cheap to clone; clones share state.
#[derive(Clone)]
pub struct Auth {
    inner: Arc<Inner>,
}

impl Auth {
    pub fn new(env: Env, user_agent: Arc<CliUserAgent>, files: Arc<dyn AtomicFiles>, security: Arc<dyn SecurityCli>) -> Self {
        Self::with_timing(env, user_agent, files, security, Timing::default())
    }

    pub fn with_timing(
        env: Env,
        user_agent: Arc<CliUserAgent>,
        files: Arc<dyn AtomicFiles>,
        security: Arc<dyn SecurityCli>,
        timing: Timing,
    ) -> Self {
        let token_url = token_url_from_env(env.var("OAUTH_TOKEN_URL_OVERRIDE").as_deref(), "OAUTH_TOKEN_URL_OVERRIDE", "il refresh token") // allow-italian: part of the log line
            .unwrap_or_else(|| OAUTH_TOKEN_URL_DEFAULT.to_string());
        Self {
            inner: Arc::new(Inner {
                env,
                timing,
                token_url,
                user_agent,
                files,
                security,
                state: Mutex::default(),
                in_flight: Mutex::new(None),
                asking: tokio::sync::Mutex::new(()),
                next_id: AtomicU64::new(1),
                lookups: SecretCache::default(),
                documents: SecretCache::default(),
                unlocked: Mutex::new(keychain_unlocked),
            }),
        }
    }

    pub fn env(&self) -> &Env {
        &self.inner.env
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.inner.state)
    }

    fn credential_paths(&self) -> [String; 2] {
        let home = self.inner.env.home();
        [home.join(".claude").join(".credentials.json"), home.join(".jcode").join("auth.json")]
            .map(|p| p.to_string_lossy().into_owned())
    }

    // ---- the Keychain ------------------------------------------------------

    pub fn keychain_enabled(&self) -> bool {
        if !self.inner.env.darwin {
            return false;
        }
        match self.inner.env.var("TOPICS_CREDENTIALS_KEYCHAIN").as_deref() {
            Some("1") => true,
            Some("0") => false,
            _ => self.inner.env.var("NODE_ENV").as_deref() != Some("test"),
        }
    }

    /// `-a` values to try, most specific first; `None` means "any account". One
    /// service can hold two items, and a blank one must not shadow the live one.
    pub fn keychain_accounts(&self) -> Vec<Option<String>> {
        let user = login_user(&self.inner.env);
        if user.is_empty() {
            vec![None]
        } else {
            vec![Some(user), None]
        }
    }

    fn lookup_args(account: Option<&str>, with_secret: bool) -> Vec<String> {
        let mut args = vec!["find-generic-password".to_string(), "-s".into(), KEYCHAIN_SERVICE.into()];
        if let Some(account) = account {
            args.extend(["-a".into(), account.into()]);
        }
        if with_secret {
            args.push("-w".into());
        }
        args
    }

    /// The kept answer, or the one a locked Keychain gets without any child.
    fn kept_lookup(&self, args: &[String], stamp: Option<&Stamp>) -> Option<SecurityOutput> {
        self.inner.lookups.get_or_held(&args.join("\0"), stamp, || self.keychain_closed()).or_else(|| {
            self.keychain_closed().then(|| SecurityOutput { status: None, stdout: String::new(), stderr: "keychain locked".into() })
        })
    }

    fn keep_lookup(&self, args: &[String], stamp: Option<Stamp>, r: SecurityOutput) -> SecurityOutput {
        // Found and "no such item" last; a refusal or a deadline is asked again.
        if matches!(r.status, Some(0 | 44)) {
            self.inner.lookups.set(&args.join("\0"), stamp, r.clone());
        }
        r
    }

    fn keychain_closed(&self) -> bool {
        (lock(&self.inner.unlocked))() == Some(false)
    }

    /// No renewal from any source: see `LOCKED_RENEWAL`.
    fn locked_out(&self) -> bool {
        self.keychain_enabled() && self.keychain_closed()
    }

    /// @internal Tests stand in for the Security framework.
    pub fn set_keychain_probe(&self, probe: fn() -> Option<bool>) {
        *lock(&self.inner.unlocked) = probe;
    }

    fn forget_secrets(&self) {
        self.inner.lookups.clear();
        self.inner.documents.clear();
    }

    pub fn find_keychain_item(&self, account: Option<&str>, with_secret: bool) -> SecurityOutput {
        let args = Self::lookup_args(account, with_secret);
        // The stamp is taken BEFORE the read: a change during it is seen by the next one.
        let stamp = keychain_stamp(&self.inner.env.home());
        match self.kept_lookup(&args, stamp.as_ref()) {
            Some(kept) => kept,
            None => self.keep_lookup(&args, stamp, self.inner.security.run_sync(&args)),
        }
    }

    async fn find_keychain_item_async(&self, account: Option<&str>, with_secret: bool) -> SecurityOutput {
        let args = Self::lookup_args(account, with_secret);
        let stamp = keychain_stamp(&self.inner.env.home());
        match self.kept_lookup(&args, stamp.as_ref()) {
            Some(kept) => kept,
            None => {
                let r = self.inner.security.run(&args).await;
                self.keep_lookup(&args, stamp, r)
            }
        }
    }

    /// `read_json` of a credential file, done again only when it changed.
    fn credential_document(&self, path: &str) -> Option<Value> {
        let stamp = file_stamp(std::path::Path::new(path));
        if let Some(kept) = self.inner.documents.get(path, stamp.as_ref()) {
            return Some(kept);
        }
        let doc = read_json(path)?;
        self.inner.documents.set(path, stamp, doc.clone());
        Some(doc)
    }

    fn item_credentials(r: &SecurityOutput) -> Option<Sourced> {
        if r.status != Some(0) {
            return None;
        }
        let doc: Value = serde_json::from_str(r.stdout.trim()).ok()?;
        Some(Sourced { creds: parse_any_format(&doc)?, source: KEYCHAIN_SOURCE.into() })
    }

    pub fn read_keychain(&self) -> Option<Sourced> {
        self.keychain_accounts()
            .iter()
            .find_map(|account| Self::item_credentials(&self.find_keychain_item(account.as_deref(), true)))
    }

    async fn read_keychain_async(&self) -> Option<Sourced> {
        for account in self.keychain_accounts() {
            let found = Self::item_credentials(&self.find_keychain_item_async(account.as_deref(), true).await);
            if found.is_some() {
                return found;
            }
        }
        None
    }

    /// The item a renewal must update.
    fn keychain_account(&self) -> String {
        let user = login_user(&self.inner.env);
        if !user.is_empty() && Self::item_credentials(&self.find_keychain_item(Some(&user), true)).is_some() {
            return user;
        }
        let r = self.find_keychain_item(None, false);
        if r.status == Some(0) {
            let found = r.stdout.split_once("\"acct\"<blob>=\"").and_then(|(_, rest)| rest.split_once('"'));
            if let Some((account, _)) = found.filter(|(a, _)| !a.is_empty()) {
                return account.to_string();
            }
        }
        if user.is_empty() {
            "claude".into()
        } else {
            user
        }
    }

    /// The CLI's sibling keys are preserved: only the rotating pair changes.
    pub fn write_keychain(&self, next: &Credentials) -> Result<(), String> {
        // Stopped before any `security`: on a locked Keychain it opens the password dialog.
        if self.keychain_closed() {
            return Err("keychain write failed: the keychain is locked".into());
        }
        // The item is rewritten whole: its sibling keys are read now, not from memory.
        self.forget_secrets();
        let account = self.keychain_account();
        let current = self.find_keychain_item(Some(&account), true);
        // Only "no such item" starts from nothing: an item that could not be read
        // is left alone, or every key of the CLI's we did not see would be lost.
        let mut doc = match current.status {
            Some(44) => json!({}),
            Some(0) => serde_json::from_str::<Value>(current.stdout.trim()).unwrap_or(Value::Null),
            status => return Err(format!("keychain write failed: the item could not be read (exit {status:?})")),
        };
        let Some(map) = doc.as_object_mut() else {
            return Err("keychain write failed: the item is not a JSON object".into());
        };
        let previous = map.get("claudeAiOauth").and_then(Value::as_object).cloned().unwrap_or_default();
        map.insert("claudeAiOauth".into(), Value::Object(with_pair(previous, next, ["accessToken", "refreshToken", "expiresAt"])));
        let r = self.add_keychain_item(&account, &js::stringify(&doc), &next.refresh_token);
        self.forget_secrets();
        if r.status == Some(0) {
            return Ok(());
        }
        let exit = r.status.map_or_else(|| "null".to_string(), |s| s.to_string());
        let why = match r.stderr.trim() {
            "" => format!("exit {exit}"),
            stderr => stderr.to_string(),
        };
        Err(format!("keychain write failed: {why}"))
    }

    /// The document goes to `security -i` on stdin, so `ps` never shows the
    /// tokens. That mode cuts a long line, and non-ASCII reads back as hex: such
    /// a document still travels in argv rather than be lost.
    fn add_keychain_item(&self, account: &str, doc: &str, refresh: &str) -> SecurityOutput {
        let line = format!("add-generic-password -U -s {} -a {} -w {}\n", quoted(KEYCHAIN_SERVICE), quoted(account), quoted(doc));
        if line.len() > SECURITY_MAX_LINE || !line.trim_end_matches('\n').bytes().all(|b| (0x20..0x7f).contains(&b)) {
            let args = ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", doc].map(String::from);
            return self.inner.security.run_sync(&args);
        }
        let r = self.inner.security.run_sync_with_input(&["-i".to_string()], &line);
        if r.status != Some(0) {
            return r;
        }
        // Read back: the pair is only safe once the item really holds it.
        self.forget_secrets();
        match Self::item_credentials(&self.find_keychain_item(Some(account), true)) {
            Some(back) if back.creds.refresh_token == refresh => r,
            _ => SecurityOutput { status: Some(1), stdout: String::new(), stderr: "the item did not read back as written".into() },
        }
    }

    // ---- reading -----------------------------------------------------------

    fn file_credentials(&self) -> Vec<Sourced> {
        self.credential_paths()
            .into_iter()
            .filter_map(|path| Some(Sourced { creds: parse_any_format(&self.credential_document(&path)?)?, source: path }))
            .collect()
    }

    /// `readCredentials`; `keychain: false` leaves the Keychain out.
    pub fn read_credentials(&self, keychain: bool) -> Option<Sourced> {
        let mut all: Vec<Sourced> = Vec::new();
        if keychain && self.keychain_enabled() {
            all.extend(self.read_keychain());
        }
        all.extend(self.file_credentials());
        pick(all)
    }

    /// `readCredentialsOffLoop`: the same answer without blocking.
    pub async fn read_credentials_off_loop(&self) -> Option<Sourced> {
        let mut all: Vec<Sourced> = Vec::new();
        if self.keychain_enabled() {
            all.extend(self.read_keychain_async().await);
        }
        all.extend(self.file_credentials());
        pick(all)
    }

    /// Every credential found, the Keychain items first, one per chain.
    async fn all_candidates(&self) -> Vec<Sourced> {
        let mut all = Vec::new();
        if self.keychain_enabled() {
            for account in self.keychain_accounts() {
                all.extend(Self::item_credentials(&self.find_keychain_item_async(account.as_deref(), true).await));
            }
        }
        all.extend(self.file_credentials());
        let mut seen = std::collections::HashSet::new();
        all.retain(|c| seen.insert(account_key(&c.creds).to_string()));
        all
    }

    async fn read_for_turn(&self) -> Result<Option<Sourced>, AuthError> {
        let candidates = self.all_candidates().await;
        let now = js::now_ms();
        let usable: Vec<Sourced> = {
            let mut state = self.state();
            candidates
                .iter()
                .filter(|c| match state.exhausted.get(account_key(&c.creds)) {
                    Some(until) if *until > now => false,
                    Some(_) => {
                        state.exhausted.remove(account_key(&c.creds));
                        true
                    }
                    None => true,
                })
                .cloned()
                .collect()
        };
        if !candidates.is_empty() && usable.is_empty() {
            return Err(self.all_exhausted(&candidates));
        }
        Ok(pick(usable))
    }

    fn all_exhausted(&self, candidates: &[Sourced]) -> AuthError {
        let home = self.inner.env.home().to_string_lossy().into_owned();
        let state = self.state();
        let marks: Vec<(String, i64)> = candidates
            .iter()
            .map(|c| {
                let label = match c.source.strip_prefix(&home) {
                    Some(rest) => format!("~{}", rest.replace('\\', "/")),
                    None => c.source.clone(),
                };
                (label, state.exhausted.get(account_key(&c.creds)).copied().unwrap_or(0))
            })
            .collect();
        let first = marks.iter().map(|m| m.1).min().unwrap_or(0);
        let names: Vec<String> = marks.iter().map(|(l, u)| format!("{l} (until {})", js::iso_time(*u))).collect();
        AuthError::AllAccountsExhausted {
            message: format!(
                "API 429: usage window exhausted, resets at {}: every account is spent: {}",
                js::iso_time(first),
                names.join(", ")
            ),
            until_ms: first,
        }
    }

    /// The API refused `stale` for want of quota or credit: its account is
    /// skipped until `until_ms` and the next one's token comes back.
    pub async fn switch_account_after_exhaustion(&self, stale: &str, until_ms: Option<i64>) -> Result<Option<String>, AuthError> {
        let Some(spent) = self.all_candidates().await.into_iter().find(|c| c.creds.access_token == stale) else {
            return Ok(None);
        };
        let until = until_ms.unwrap_or_else(|| js::now_ms() + EXHAUSTED_FALLBACK_MS);
        self.state().exhausted.insert(account_key(&spent.creds).to_string(), until);
        self.access_token().await
    }

    // ---- writing -----------------------------------------------------------

    /// `writeCredentials`: in the format of the file it came from, the rest of
    /// which is not ours.
    pub fn write_credentials(&self, path: &str, next: &Credentials) -> Result<(), String> {
        if path == KEYCHAIN_SOURCE {
            return self.write_keychain(next);
        }
        let mut doc = read_json(path).unwrap_or_else(|| json!({}));
        match &mut doc {
            Value::Object(map) => {
                if truthy(map.get("claudeAiOauth")) {
                    let previous = map.get("claudeAiOauth").and_then(Value::as_object).cloned().unwrap_or_default();
                    let pair = with_pair(previous, next, ["accessToken", "refreshToken", "expiresAt"]);
                    map.insert("claudeAiOauth".into(), Value::Object(pair));
                } else if let Some(first) = map
                    .get_mut("anthropic_accounts")
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.first_mut())
                    .filter(|a| truthy(Some(a)))
                {
                    let previous = first.as_object().cloned().unwrap_or_default();
                    *first = Value::Object(with_pair(previous, next, ["access", "refresh", "expires"]));
                } else {
                    let pair = with_pair(Map::new(), next, ["accessToken", "refreshToken", "expiresAt"]);
                    map.insert("claudeAiOauth".into(), Value::Object(pair));
                }
            }
            // A named property added to an array is dropped by `JSON.stringify`.
            Value::Array(_) => {}
            _ => return Err("the credentials file does not hold a JSON object".into()),
        }
        self.inner
            .files
            .write(&PathBuf::from(path), pretty(&doc).as_bytes(), 0o600)
            .map_err(|e| e.to_string())
    }

    // ---- the lock between processes ----------------------------------------

    fn lock_path(&self, source: &str) -> PathBuf {
        // The Keychain has no file: its lock sits where every process agrees.
        if source == KEYCHAIN_SOURCE {
            self.inner.env.home().join(".claude").join(".credentials.keychain.lock")
        } else {
            PathBuf::from(format!("{source}.lock"))
        }
    }

    /// `<cred>.lock` created with `O_EXCL`, holding `{"pid","at"}`; older than
    /// 30 s means its owner died.
    async fn acquire_lock(&self, source: &str) -> Result<bool, AuthError> {
        let path = self.lock_path(source);
        let started = Instant::now();
        while started.elapsed() < self.inner.timing.lock_timeout {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            match options.open(&path) {
                Ok(mut file) => {
                    let body = format!("{{\"pid\":{},\"at\":{}}}", std::process::id(), js::now_ms());
                    file.write_all(body.as_bytes()).map_err(|e| AuthError::Failed(e.to_string()))?;
                    return Ok(true);
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let meta = read_json(&path.to_string_lossy()).filter(|m| !m.is_null());
                    let age = meta.map(|m| js::now_ms() as f64 - js_number(m.get("at")));
                    if age.is_some_and(|age| age > self.inner.timing.lock_stale_ms as f64) {
                        let _ = std::fs::remove_file(&path);
                        // Yield: an unlink that keeps failing must not spin the runtime.
                        tokio::task::yield_now().await;
                        continue;
                    }
                    tokio::time::sleep(self.inner.timing.lock_retry).await;
                }
                Err(e) => return Err(AuthError::Failed(e.to_string())),
            }
        }
        Ok(false)
    }

    // ---- renewing ----------------------------------------------------------

    pub async fn refresh_credentials(&self, current: &Credentials) -> Result<Credentials, AuthError> {
        let failed = |e: reqwest::Error| AuthError::Failed(e.without_url().to_string());
        let body = json!({
            "grant_type": "refresh_token",
            "refresh_token": current.refresh_token,
            "client_id": CLIENT_ID,
            "scope": SCOPES,
        });
        // Without these headers Cloudflare answers 403 before Anthropic sees it.
        let res = http_client(&self.inner.token_url)
            .post(&self.inner.token_url)
            .timeout(self.inner.timing.refresh_timeout)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("user-agent", self.inner.user_agent.value())
            .header("anthropic-beta", "oauth-2025-04-20,claude-code-20250219")
            .body(js::stringify(&body))
            .send()
            .await
            .map_err(failed)?;
        let status = res.status();
        if !status.is_success() {
            let detail = res.text().await.unwrap_or_default();
            return Err(AuthError::Failed(format!("OAUTH_REFRESH_FAILED {}: {}", status.as_u16(), slice_utf16(&detail, 200))));
        }
        let out: Value = res.json().await.map_err(failed)?;
        let expires_in = out.get("expires_in").filter(|v| !v.is_null());
        Ok(Credentials {
            // A 200 without a token yields an empty one, as in `auth.ts`.
            access_token: out.get("access_token").and_then(Value::as_str).unwrap_or("").to_string(),
            // The refresh token rotates: the new one, whenever there is one.
            refresh_token: out.get("refresh_token").and_then(Value::as_str).unwrap_or(&current.refresh_token).to_string(),
            expires_at: js::now_ms() as f64 + expires_in.map_or(28800.0, |v| js_number(Some(v))) * 1000.0,
            scopes: match out.get("scope").and_then(Value::as_str) {
                Some(scope) => Some(json!(scope.split(' ').collect::<Vec<_>>())),
                None => current.scopes.clone(),
            },
            subscription_type: current.subscription_type.clone(),
            rate_limit_tier: current.rate_limit_tier.clone(),
        })
    }

    pub fn unsaved_credentials_error(&self) -> Option<String> {
        self.state().unsaved.as_ref().map(|u| u.error.clone())
    }

    fn not_saved(source: &str, why: &str) -> String {
        format!("OAUTH_CREDENTIALS_NOT_SAVED: rinnovo riuscito ma non salvato in {source}: {why}") // allow-italian: error shown to the user, as in auth.ts
    }

    fn remember_unsaved(&self, source: &str, next: &Credentials, why: &str, renewed_from: &str) {
        let error = Self::not_saved(source, why);
        {
            let mut state = self.state();
            let replaced = match &state.unsaved {
                Some(u) if u.source == source => u.replaced_refresh.clone(),
                _ => renewed_from.to_string(),
            };
            state.unsaved = Some(Unsaved {
                id: self.inner.next_id.fetch_add(1, Ordering::Relaxed),
                creds: next.clone(),
                source: source.to_string(),
                replaced_refresh: replaced,
                error: error.clone(),
            });
        }
        eprintln!("[auth] {error}. Tengo le credenziali in memoria e riprovo a ogni richiesta."); // allow-italian: same log line as auth.ts
    }

    async fn read_source(&self, source: &str) -> Option<Credentials> {
        if source == KEYCHAIN_SOURCE {
            return self.read_keychain_async().await.map(|s| s.creds);
        }
        parse_any_format(&self.credential_document(source)?)
    }

    /// Gone (a logout), rather than unreadable for now.
    async fn source_vanished(&self, source: &str) -> bool {
        if source == KEYCHAIN_SOURCE {
            return self.find_keychain_item_async(None, false).await.status == Some(44);
        }
        !std::path::Path::new(source).exists()
    }

    /// The unsaved pair (after one more try at saving it), else what the
    /// sources hold.
    async fn current_credentials(&self) -> Result<Option<Sourced>, AuthError> {
        for _ in 0..3 {
            let pending = self.state().unsaved.as_ref().map(|u| (u.id, u.source.clone()));
            let Some((id, source)) = pending else { break };
            let on_source = self.read_source(&source).await;
            let vanished = on_source.is_none() && self.source_vanished(&source).await;
            let (creds, replaced) = match &self.state().unsaved {
                // A renewal may have replaced or saved it while `security` ran.
                Some(u) if u.id == id => (u.creds.clone(), u.replaced_refresh.clone()),
                _ => continue,
            };
            let changed_elsewhere = match &on_source {
                Some(c) => c.refresh_token != replaced && c.refresh_token != creds.refresh_token,
                None => vanished,
            };
            let saved_elsewhere = on_source.as_ref().is_some_and(|c| c.refresh_token == creds.refresh_token);
            if changed_elsewhere || saved_elsewhere {
                self.state().unsaved = None;
                break;
            }
            match self.write_credentials(&source, &creds) {
                Ok(()) => {
                    self.state().unsaved = None;
                    eprintln!("[auth] credenziali rinnovate salvate in {source} al nuovo tentativo."); // allow-italian: same log line as auth.ts
                }
                Err(why) => {
                    if let Some(u) = self.state().unsaved.as_mut() {
                        u.error = Self::not_saved(&source, &why);
                    }
                }
            }
            return Ok(Some(Sourced { creds, source }));
        }
        self.read_for_turn().await
    }

    /// A valid access token, renewing it if needed. `Ok(None)` is "not connected".
    pub async fn access_token(&self) -> Result<Option<String>, AuthError> {
        let Some(found) = self.current_credentials().await? else { return Ok(None) };
        self.state().source_path = Some(found.source.clone());
        let c = &found.creds;
        // Without a refresh token there is nothing to renew: the API will say.
        let locked = self.locked_out();
        let left = c.expires_at - js::now_ms() as f64;
        let token = if left > REFRESH_MARGIN_MS || c.refresh_token.is_empty() || (locked && left > 0.0) {
            c.access_token.clone()
        } else if locked {
            return Err(AuthError::Failed(LOCKED_RENEWAL.into()));
        } else {
            self.renew_serialized(found.creds, Stale::Margin).await?.access_token
        };
        Ok(Some(token).filter(|t| !t.is_empty()))
    }

    /// One renewal per process (shared future) and per file (lock). It runs in
    /// its own task: a caller that is cancelled must not drop a rotated pair.
    fn renew_serialized(&self, creds: Credentials, stale: Stale) -> Renewal {
        let mut in_flight = lock(&self.inner.in_flight);
        if let Some(running) = in_flight.as_ref() {
            return running.clone();
        }
        let auth = self.clone();
        let task = tokio::spawn(async move {
            let result = auth.renew(creds, stale).await;
            *lock(&auth.inner.in_flight) = None;
            result
        });
        let renewal = async move {
            task.await.unwrap_or_else(|e| Err(AuthError::Failed(format!("renewal task failed: {e}"))))
        }
        .boxed()
        .shared();
        *in_flight = Some(renewal.clone());
        renewal
    }

    async fn renew(&self, creds: Credentials, stale: Stale) -> Result<Credentials, AuthError> {
        let source = self.state().source_path.clone();
        let Some(source) = source else {
            return Err(AuthError::Failed("OAUTH_REFRESH_SOURCE_MISSING: impossibile salvare le credenziali rinnovate.".into())); // allow-italian: error of auth.ts
        };
        let acquired = self.acquire_lock(&source).await?;
        let result = self.renew_locked(&source, creds, stale, acquired).await;
        if acquired {
            let _ = std::fs::remove_file(self.lock_path(&source));
        }
        result
    }

    async fn renew_locked(&self, source: &str, creds: Credentials, stale: Stale, acquired: bool) -> Result<Credentials, AuthError> {
        // Re-read after the lock: whoever held it may have renewed already.
        let reread = self.current_credentials().await?.map(|s| s.creds);
        if let Some(fresh) = reread.as_ref().filter(|c| !stale.holds(c)) {
            return Ok(fresh.clone());
        }
        // A timeout is not ownership: fail rather than rotate the same token twice.
        if !acquired {
            return Err(AuthError::Failed("OAUTH_REFRESH_LOCK_TIMEOUT: rinnovo delle credenziali già in corso; riprova tra poco.".into())); // allow-italian: error of auth.ts
        }
        let spent = reread.unwrap_or(creds);
        // Asked again here: it may have locked while we waited for the file lock.
        if self.locked_out() {
            return Err(AuthError::Failed(LOCKED_RENEWAL.into()));
        }
        let next = self.refresh_credentials(&spent).await?;
        match self.write_credentials(source, &next) {
            Ok(()) => self.state().unsaved = None,
            Err(why) => self.remember_unsaved(source, &next, &why, &spent.refresh_token),
        }
        Ok(next)
    }

    /// The API refused a token that looked fresh: re-read, and renew only if the
    /// sources still carry it. `Ok(None)` means a new `/login` is needed.
    pub async fn recover_after_401(&self, stale: &str) -> Result<Option<String>, AuthError> {
        // While locked nothing can be read again: the copy in memory is all there is.
        if !self.locked_out() {
            self.forget_secrets();
        }
        let Some(on_disk) = self.current_credentials().await? else { return Ok(None) };
        self.state().source_path = Some(on_disk.source.clone());
        if on_disk.creds.access_token != stale {
            return Ok(Some(on_disk.creds.access_token).filter(|t| !t.is_empty()));
        }
        match self.renew_serialized(on_disk.creds, Stale::Token(stale.to_string())).await {
            Ok(next) => Ok(Some(next.access_token).filter(|t| !t.is_empty())),
            Err(e) => {
                eprintln!("[auth] renewal after a 401 failed: {e}");
                Ok(None)
            }
        }
    }

    // ---- "is there a login?" -----------------------------------------------

    /// Synchronous by contract: files first, the Keychain from a memory that is
    /// refreshed in the background.
    pub fn has_credentials(&self) -> bool {
        if !self.file_credentials().is_empty() {
            return true;
        }
        if !self.keychain_enabled() {
            return false;
        }
        let (present, at) = {
            let state = self.state();
            (state.keychain_present, state.keychain_present_at)
        };
        if present.is_none() || at.is_none_or(|at| at.elapsed() > KEYCHAIN_PRESENCE_TTL) {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let auth = self.clone();
                runtime.spawn(async move { auth.refresh_keychain_presence().await });
            }
        }
        present.unwrap_or(false)
    }

    pub async fn refresh_keychain_presence(&self) -> bool {
        if !self.keychain_enabled() {
            return false;
        }
        let Ok(_asking) = self.inner.asking.try_lock() else {
            // One question at a time: take the answer of the one in flight.
            let _done = self.inner.asking.lock().await;
            return self.state().keychain_present.unwrap_or(false);
        };
        let present = self.read_keychain_async().await.is_some();
        let mut state = self.state();
        state.keychain_present = Some(present);
        state.keychain_present_at = Some(Instant::now());
        present
    }

    /// For boot only: asks the Keychain once and primes the memory.
    pub fn has_credentials_at_boot(&self) -> bool {
        if !self.file_credentials().is_empty() {
            return true;
        }
        if !self.keychain_enabled() {
            return false;
        }
        let present = self.read_keychain().is_some();
        let mut state = self.state();
        state.keychain_present = Some(present);
        state.keychain_present_at = Some(Instant::now());
        present
    }
}

/// `{ ...previous, access, refresh, expires }`; an absent access token is
/// dropped, as `JSON.stringify` drops `undefined`.
fn with_pair(mut doc: Map<String, Value>, next: &Credentials, keys: [&str; 3]) -> Map<String, Value> {
    if next.access_token.is_empty() {
        doc.shift_remove(keys[0]);
    } else {
        doc.insert(keys[0].into(), Value::from(next.access_token.as_str()));
    }
    doc.insert(keys[1].into(), Value::from(next.refresh_token.as_str()));
    doc.insert(keys[2].into(), number_value(next.expires_at));
    doc
}
