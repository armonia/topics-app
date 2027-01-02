//! What the host reads from the machine: the credential and the API address.
//! Port of the file paths of `auth.ts` and `base-url.ts`, renewal included: a
//! token past its five-minute margin, or refused with a 401, is renewed with
//! the refresh token against the OAuth endpoint, under the same `<file>.lock`
//! (O_EXCL, stale after 30 s, 20 s wait) and with the same double-check after
//! taking it, then written back atomically (temp beside the file, 0600,
//! rename) in the format it was read from.
//!
//! On a Mac the CLI keeps the live pair in the Keychain (`keychain.rs`): it is
//! the first candidate, and a renewal is written back where the pair was read,
//! so the CLI is never logged out by a stale file copy.
//!
//! Each source is an account. One the API refused for want of quota or credit
//! is marked spent until its reset and skipped (`switch_account`); with every
//! one spent the error names them all. The mark lives in the process: a new
//! host asks the API again.

use crate::keychain;
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
/// The floor of `cli-user-agent.ts`.
const CLI_VERSION_FLOOR: &str = "2.1.280";
/// Claude Code's public OAuth client id (PKCE: it names the app, it is not a secret).
const CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const TOKEN_URL_DEFAULT: &str = "https://platform.claude.com/v1/oauth/token";
const SCOPES: &str = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const REFRESH_MARGIN_MS: u64 = 5 * 60 * 1000;
const LOCK_STALE_MS: u64 = 30_000;
const LOCK_TIMEOUT_MS: u64 = 20_000;
const LOCK_RETRY_MS: u64 = 50;
const REFRESH_TIMEOUT: Duration = Duration::from_secs(10);
/// A renewal rotates the refresh token, and a locked Keychain cannot take the
/// new pair back. `~/.jcode/auth.json` mirrors the same pair, so nothing is
/// renewed from the files either until it is unlocked.
const LOCKED_RENEWAL: &str = "OAUTH_KEYCHAIN_LOCKED: the Keychain is locked, so the Claude credentials cannot be renewed. Unlock it and retry.";

fn locked_out() -> bool {
    keychain::enabled() && keychain::closed()
}

#[cfg(test)]
thread_local! {
    /// A test's home, seen by its own thread only: `HOME` belongs to the whole process.
    static TEST_HOME: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

pub fn home() -> PathBuf {
    #[cfg(test)]
    if let Some(home) = TEST_HOME.with_borrow(Clone::clone) {
        return home;
    }
    crate::platform::home_var().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// A new file only its owner can read: mode 0600 on Unix. Windows has no mode
/// bits; a file under the user's profile is already private to that user.
fn private_new_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn now_ms() -> u64 {
    crate::turn::now_ms()
}

/// One credential and the file it came from (`OAuthCredentials` + `sourcePath`).
#[derive(Clone, Debug)]
pub struct Creds {
    pub access: String,
    pub refresh: String,
    pub expires_at: u64,
    pub path: PathBuf,
}

/// `parseAnyFormat`: Claude Code's file or jcode's.
fn parse_any_format(doc: &Value, path: &Path) -> Option<Creds> {
    let cc = &doc["claudeAiOauth"];
    if let Some(access) = cc["accessToken"].as_str().filter(|s| !s.is_empty()) {
        // A `claude setup-token` token has a null refresh token and is still valid.
        let refresh = match &cc["refreshToken"] {
            Value::String(s) if !s.is_empty() => s.clone(),
            Value::Null if cc.get("refreshToken").is_some() => String::new(),
            _ => return None,
        };
        return Some(Creds { access: access.into(), refresh, expires_at: number(&cc["expiresAt"]), path: path.into() });
    }
    let acct = &doc["anthropic_accounts"][0];
    match (acct["access"].as_str().filter(|s| !s.is_empty()), acct["refresh"].as_str().filter(|s| !s.is_empty())) {
        (Some(a), Some(r)) => Some(Creds { access: a.into(), refresh: r.into(), expires_at: number(&acct["expires"]), path: path.into() }),
        _ => None,
    }
}

/// `Number(x) || 0` for an epoch in ms.
fn number(v: &Value) -> u64 {
    v.as_u64().or_else(|| v.as_f64().map(|f| f.max(0.0) as u64)).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).unwrap_or(0)
}

fn credential_paths(home: &Path) -> [PathBuf; 2] {
    [home.join(".claude").join(".credentials.json"), home.join(".jcode").join("auth.json")]
}

fn read_source(path: &Path) -> Option<Creds> {
    if keychain::is_source(path) {
        return keychain::read_documents().iter().find_map(|d| parse_any_format(d, path));
    }
    parse_any_format(&read_json(path)?, path)
}

/// `allCandidatesAsync`: every credential found, the Keychain items first, one per chain.
fn all_sources(home: &Path) -> Vec<Creds> {
    let mut all: Vec<Creds> = Vec::new();
    if keychain::enabled() {
        let source = keychain::source_path();
        all.extend(keychain::read_documents().iter().filter_map(|d| parse_any_format(d, &source)));
    }
    all.extend(credential_paths(home).iter().filter_map(|p| read_source(p)));
    let mut seen = std::collections::HashSet::new();
    all.retain(|c| seen.insert(account_key(c).to_string()));
    all
}

/// When a 400 gives no end (a spent credit publishes none), the account is tried again after this.
const EXHAUSTED_FALLBACK_MS: u64 = 30 * 60_000;

/// Spent accounts and when each frees up (`_exhausted` in `auth.ts`).
static EXHAUSTED: std::sync::Mutex<std::collections::BTreeMap<String, u64>> = std::sync::Mutex::new(std::collections::BTreeMap::new());

/// The chain a credential belongs to: the refresh token survives access-token renewals.
fn account_key(c: &Creds) -> &str {
    if c.refresh.is_empty() { &c.access } else { &c.refresh }
}

fn exhausted_until(c: &Creds) -> Option<u64> {
    let mut marks = crate::lock(&EXHAUSTED);
    let until = *marks.get(account_key(c))?;
    if until > now_ms() {
        return Some(until);
    }
    marks.remove(account_key(c));
    None
}

/// `~/...` for a file under the home, as `accountLabel` writes it.
fn account_label(c: &Creds, home: &Path) -> String {
    match c.path.strip_prefix(home) {
        Ok(rest) => format!("~/{}", rest.to_string_lossy().replace('\\', "/")),
        Err(_) => c.path.to_string_lossy().into_owned(),
    }
}

/// `readCredentialsAsync`: the pick among the accounts that are not spent. `Err` = all of them are.
fn usable_credentials(home: &Path) -> Result<Option<Creds>, String> {
    let (mut usable, mut marks) = (Vec::new(), Vec::new());
    for c in all_sources(home) {
        match exhausted_until(&c) {
            Some(until) => marks.push((account_label(&c, home), until)),
            None => usable.push(c),
        }
    }
    if let (true, Some(first)) = (usable.is_empty(), marks.iter().map(|m| m.1).min()) {
        let iso = crate::compaction::iso_now;
        let names: Vec<String> = marks.iter().map(|(label, until)| format!("{label} (until {})", iso(*until))).collect();
        return Err(format!("API 429: usage window exhausted, resets at {}: every account is spent: {}", iso(first), names.join(", ")));
    }
    Ok(pick(usable, now_ms()))
}

/// Did the source disappear? A file that is gone, or a Keychain item the CLI removed.
fn source_gone(path: &Path) -> bool {
    if keychain::is_source(path) { keychain::item_missing() } else { !path.exists() }
}

/// `pickCredentials`: a live token first, else the least stale one.
fn pick(mut candidates: Vec<Creds>, now: u64) -> Option<Creds> {
    if let Some(i) = candidates.iter().position(|c| c.expires_at.saturating_sub(now) > REFRESH_MARGIN_MS) {
        return Some(candidates.swap_remove(i));
    }
    candidates.into_iter().max_by_key(|c| c.expires_at)
}

/// A renewed pair the disk refused (`_unsaved` in `auth.ts`): the refresh token
/// rotated, so this is the only live one; kept and written again on every read.
struct Unsaved {
    creds: Creds,
    replaced_refresh: String,
}

static UNSAVED: std::sync::Mutex<Option<Unsaved>> = std::sync::Mutex::new(None);

/// `currentCredentials`: the unsaved pair if there is one, else the pick among the accounts.
fn current_credentials(home: &Path) -> Result<Option<Creds>, String> {
    {
        let mut unsaved = crate::lock(&UNSAVED);
        if let Some(p) = unsaved.as_ref() {
            let on_source = read_source(&p.creds.path);
            let changed_elsewhere = match &on_source {
                Some(s) => s.refresh != p.replaced_refresh && s.refresh != p.creds.refresh,
                None => source_gone(&p.creds.path),
            };
            if changed_elsewhere || on_source.as_ref().is_some_and(|s| s.refresh == p.creds.refresh) {
                *unsaved = None;
            } else {
                let creds = p.creds.clone();
                if write_credentials(&creds.path, &creds).is_ok() {
                    *unsaved = None;
                    log(&format!("renewed credentials saved in {} on a later attempt", creds.path.display()));
                }
                return Ok(Some(creds));
            }
        }
    }
    usable_credentials(home)
}

/// Runs what reads or writes the credential stores away from the one thread every
/// turn streams on: `security` can take seconds to answer.
async fn off_loop<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    // A test's fakes live on its own thread.
    if cfg!(test) {
        return work();
    }
    match tokio::task::spawn_blocking(work).await {
        Ok(out) => out,
        Err(e) => std::panic::resume_unwind(e.into_panic()),
    }
}

/// `current_credentials` for the turn's path.
async fn credentials_now() -> Result<Option<Creds>, String> {
    off_loop(|| current_credentials(&home())).await
}

/// Saves a renewed pair where it was read; one the store refuses is kept in memory (`Unsaved`). `spent`: the refresh token the renewal used.
fn save_renewed(next: &Creds, spent: String) {
    let Err(e) = write_credentials(&next.path, next) else {
        *crate::lock(&UNSAVED) = None;
        return;
    };
    log(&format!("OAUTH_CREDENTIALS_NOT_SAVED in {}: {e}; kept in memory, retried on every read", next.path.display()));
    let mut unsaved = crate::lock(&UNSAVED);
    let replaced_refresh = match unsaved.as_ref() {
        Some(p) if p.creds.path == next.path => p.replaced_refresh.clone(),
        _ => spent,
    };
    *unsaved = Some(Unsaved { creds: next.clone(), replaced_refresh });
}

fn log(msg: &str) {
    eprintln!("[turn-host {}] [auth] {msg}", std::process::id());
}

/// `writeCredentials`: only the renewed fields change, the rest of the file stays.
fn write_credentials(path: &Path, next: &Creds) -> std::io::Result<()> {
    if keychain::is_source(path) {
        let usable = |d: &Value| parse_any_format(d, path).is_some();
        return keychain::write(&next.access, &next.refresh, next.expires_at, &usable).map_err(std::io::Error::other);
    }
    let mut doc = read_json(path).filter(Value::is_object).unwrap_or_else(|| json!({}));
    if doc["claudeAiOauth"].is_object() {
        let o = &mut doc["claudeAiOauth"];
        o["accessToken"] = json!(next.access);
        o["refreshToken"] = json!(next.refresh);
        o["expiresAt"] = json!(next.expires_at);
    } else if doc["anthropic_accounts"][0].is_object() {
        let a = &mut doc["anthropic_accounts"][0];
        a["access"] = json!(next.access);
        a["refresh"] = json!(next.refresh);
        a["expires"] = json!(next.expires_at);
    } else {
        doc["claudeAiOauth"] = json!({"accessToken":next.access,"refreshToken":next.refresh,"expiresAt":next.expires_at});
    }
    let text = serde_json::to_string_pretty(&doc).map_err(std::io::Error::other)?;
    write_atomic(path, text.as_bytes())
}

/// `writeFileAtomic` with mode 0600: a temp beside the target, then a rename.
fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("credentials");
    let tmp = path.with_file_name(format!(".{name}.{}.{}.tmp", std::process::id(), now_ms()));
    let result = (|| {
        let mut f = private_new_file(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn lock_path(cred: &Path) -> PathBuf {
    if keychain::is_source(cred) {
        return home().join(".claude").join(".credentials.keychain.lock");
    }
    let mut s = cred.as_os_str().to_owned();
    s.push(".lock");
    PathBuf::from(s)
}

/// `acquireLock`: true when taken, false when the wait ran out.
async fn acquire_lock(cred: &Path) -> std::io::Result<bool> {
    let lp = lock_path(cred);
    let deadline = now_ms() + LOCK_TIMEOUT_MS;
    while now_ms() < deadline {
        match private_new_file(&lp) {
            Ok(mut f) => {
                f.write_all(json!({"pid":std::process::id(),"at":now_ms()}).to_string().as_bytes())?;
                return Ok(true);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Some(meta) = read_json(&lp) {
                    if now_ms().saturating_sub(number(&meta["at"])) > LOCK_STALE_MS {
                        // Abandoned by a dead process: the loser of a double unlink just loops.
                        let _ = std::fs::remove_file(&lp);
                        continue;
                    }
                }
                tokio::time::sleep(Duration::from_millis(LOCK_RETRY_MS)).await;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(false)
}

/// A test's address for a request that carries a credential, honoured on the loopback only: anywhere else it would hand `secret` over.
pub fn loopback_override(name: &str, secret: &str) -> Option<String> {
    let raw = std::env::var(name).ok().filter(|v| !v.is_empty())?;
    let url = reqwest::Url::parse(&raw).ok();
    if url.as_ref().and_then(|u| u.host_str()).is_some_and(|h| matches!(h, "127.0.0.1" | "::1" | "[::1]" | "localhost")) {
        return Some(raw);
    }
    log(&format!("{name} ignored: \"{raw}\" is not on the loopback, and that address would receive {secret}"));
    None
}

fn token_url() -> String {
    loopback_override("OAUTH_TOKEN_URL_OVERRIDE", "the refresh token").unwrap_or_else(|| TOKEN_URL_DEFAULT.into())
}

/// `refreshCredentials`: the headers are what gets past Cloudflare, found by trial.
async fn refresh(client: &reqwest::Client, current: &Creds) -> Result<Creds, String> {
    let body = json!({"grant_type":"refresh_token","refresh_token":current.refresh,"client_id":CLIENT_ID,"scope":SCOPES});
    let res = client
        .post(token_url())
        .timeout(REFRESH_TIMEOUT)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .header("user-agent", user_agent(&home()))
        .header("anthropic-beta", "oauth-2025-04-20,claude-code-20250219")
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("OAUTH_REFRESH_FAILED: {e}"))?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if !status.is_success() {
        let detail: String = text.chars().take(200).collect();
        return Err(format!("OAUTH_REFRESH_FAILED {}: {detail}", status.as_u16()));
    }
    let out: Value = serde_json::from_str(&text).map_err(|e| format!("OAUTH_REFRESH_FAILED: unreadable answer: {e}"))?;
    let access = out["access_token"].as_str().filter(|s| !s.is_empty()).ok_or("OAUTH_REFRESH_FAILED: no access_token in the answer")?;
    let expires_in = out["expires_in"].as_f64().unwrap_or(28_800.0);
    Ok(Creds {
        access: access.into(),
        // The refresh token ROTATES: keeping the old one loses the next renewal.
        refresh: out["refresh_token"].as_str().map(str::to_string).unwrap_or_else(|| current.refresh.clone()),
        expires_at: now_ms() + (expires_in * 1000.0) as u64,
        path: current.path.clone(),
    })
}

/// One renewal at a time inside the process; the file lock covers the others.
static RENEWING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Why there is no token to use.
pub enum NoToken {
    /// Every account is spent: the message names them and the first reset.
    Spent(String),
    /// The renewal failed.
    Renewal(String),
}

impl NoToken {
    pub fn message(self) -> String {
        match self {
            NoToken::Spent(m) | NoToken::Renewal(m) => m,
        }
    }
}

/// `renewSerialized`: lock, re-read (another process may have renewed), renew, save where it was read.
async fn renew_serialized(client: &reqwest::Client, creds: &Creds, still_stale: impl Fn(&Creds) -> bool) -> Result<Creds, NoToken> {
    let _one = RENEWING.lock().await;
    let source = creds.path.clone();
    if locked_out() {
        return Err(NoToken::Renewal(LOCKED_RENEWAL.into()));
    }
    let acquired = acquire_lock(&source).await.map_err(|e| NoToken::Renewal(format!("OAUTH_REFRESH_LOCK: {e}")))?;
    let outcome = async {
        let reread = credentials_now().await.map_err(NoToken::Spent)?;
        if let Some(r) = reread.as_ref().filter(|r| !still_stale(r)) {
            return Ok(r.clone());
        }
        // A timeout is not ownership: never rotate the same refresh token as the holder.
        if !acquired {
            return Err(NoToken::Renewal("OAUTH_REFRESH_LOCK_TIMEOUT: rinnovo delle credenziali già in corso; riprova tra poco.".into()));
        }
        let spent = reread.unwrap_or_else(|| creds.clone());
        // Asked again here: it may have locked while we waited for the file lock.
        if locked_out() {
            return Err(NoToken::Renewal(LOCKED_RENEWAL.into()));
        }
        let mut next = refresh(client, &spent).await.map_err(NoToken::Renewal)?;
        next.path = source.clone();
        let (saved, spent) = (next.clone(), spent.refresh);
        off_loop(move || save_renewed(&saved, spent)).await;
        Ok(next)
    }
    .await;
    if acquired {
        let _ = std::fs::remove_file(lock_path(&source));
    }
    outcome
}

/// `getAccessToken`: a usable token, renewed when past its margin. `Ok(None)` = no credential at all.
pub async fn access_token(client: &reqwest::Client) -> Result<Option<String>, NoToken> {
    let Some(creds) = credentials_now().await.map_err(NoToken::Spent)? else { return Ok(None) };
    if creds.expires_at.saturating_sub(now_ms()) > REFRESH_MARGIN_MS || creds.refresh.is_empty() {
        return Ok(Some(creds.access));
    }
    if creds.expires_at > now_ms() && locked_out() {
        return Ok(Some(creds.access));
    }
    let next = renew_serialized(client, &creds, |c| c.expires_at.saturating_sub(now_ms()) <= REFRESH_MARGIN_MS).await?;
    Ok(Some(next.access))
}

/// `recoverAfter401`: a different token on disk is the renewal; else renew this one. `None` = only /login helps, `Err` = every account is spent.
pub async fn recover_after_401(client: &reqwest::Client, stale: &str) -> Result<Option<String>, String> {
    keychain::forget();
    let Some(on_disk) = credentials_now().await? else { return Ok(None) };
    if on_disk.access != stale {
        return Ok(Some(on_disk.access));
    }
    match renew_serialized(client, &on_disk, |c| c.access == stale).await {
        Ok(next) => Ok(Some(next.access)),
        Err(e) => {
            log(&format!("renewal after a 401 failed: {}", e.message()));
            Ok(None)
        }
    }
}

/// `switchAccountAfterExhaustion`: marks the account behind `stale` spent until
/// `until_ms` (a cooldown when unknown) and answers the next one's token. `None`
/// = the token is no known account's; `Err` = no account is left.
pub async fn switch_account(client: &reqwest::Client, stale: &str, until_ms: Option<u64>) -> Result<Option<String>, String> {
    let Some(spent) = off_loop(|| all_sources(&home())).await.into_iter().find(|c| c.access == stale) else { return Ok(None) };
    let until = until_ms.unwrap_or_else(|| now_ms() + EXHAUSTED_FALLBACK_MS);
    crate::lock(&EXHAUSTED).insert(account_key(&spent).to_string(), until);
    access_token(client).await.map_err(NoToken::message)
}

/// `ANTHROPIC_BASE_URL`, else `env.ANTHROPIC_BASE_URL` of `settings.json`, else the API.
pub fn base_url(home: &Path) -> String {
    let from_env = std::env::var("ANTHROPIC_BASE_URL").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let from_settings = || {
        let doc = read_json(&home.join(".claude").join("settings.json"))?;
        let v = doc.get("env")?.get("ANTHROPIC_BASE_URL")?.as_str()?.trim().to_string();
        (!v.is_empty()).then_some(v)
    };
    from_env.or_else(from_settings).unwrap_or_else(|| DEFAULT_BASE_URL.to_string()).trim_end_matches('/').to_string()
}

/// `encodeURIComponent`.
fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The account switcher's folder header; never sent to the real API.
pub fn cwd_header(workspace: &str, base_url: &str) -> Option<String> {
    (!workspace.is_empty() && base_url != DEFAULT_BASE_URL).then(|| percent_encode(workspace))
}

fn version_key(v: &str) -> Option<[u32; 3]> {
    let mut it = v.split('.').map(|p| p.parse::<u32>());
    let key = [it.next()?.ok()?, it.next()?.ok()?, it.next()?.ok()?];
    it.next().is_none().then_some(key)
}

pub fn user_agent(home: &Path) -> String {
    let dir = home.join(".local").join("share").join("claude").join("versions");
    let mut best = CLI_VERSION_FLOOR.to_string();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for name in entries.flatten().filter_map(|e| e.file_name().into_string().ok()) {
            if let (Some(k), Some(b)) = (version_key(&name), version_key(&best)) {
                if k > b {
                    best = name;
                }
            }
        }
    }
    format!("claude-cli/{best} (external, cli)")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_locked_keychain_is_not_renewed_from() {
        keychain::TEST_KEYCHAIN.set(Some((true, true)));
        let creds = Creds { access: "held".into(), refresh: "r0".into(), expires_at: 0, path: keychain::source_path() };
        // Refused before the lock file, the stores and the token endpoint are touched.
        let outcome = renew_serialized(&reqwest::Client::new(), &creds, |_| true).await;
        assert!(outcome.err().unwrap().message().starts_with("OAUTH_KEYCHAIN_LOCKED"));
        keychain::TEST_KEYCHAIN.set(None);
    }

    /// MP-AUTH-02: a host just started holds no copy of the locked Keychain and
    /// finds the same pair mirrored in `~/.jcode/auth.json`.
    #[tokio::test]
    async fn a_fresh_host_never_renews_the_mirrored_pair_while_the_keychain_is_locked() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        std::env::set_var("OAUTH_TOKEN_URL_OVERRIDE", format!("http://{}", listener.local_addr().unwrap()));
        let renewals = std::sync::Arc::new(AtomicUsize::new(0));
        let asked = renewals.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                asked.fetch_add(1, Ordering::SeqCst);
                let _ = socket.read(&mut [0u8; 4096]).await;
                let body = json!({"access_token":"new","refresh_token":"r1","expires_in":28800}).to_string();
                let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            }
        });
        let home = std::env::temp_dir().join(format!("turn-host-locked-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".jcode")).unwrap();
        let mirror = home.join(".jcode").join("auth.json");
        let mirrored = |left_ms: i64| {
            let expires = now_ms() as i64 + left_ms;
            std::fs::write(&mirror, json!({"anthropic_accounts":[{"access":"held","refresh":"r0","expires":expires}]}).to_string()).unwrap();
        };
        TEST_HOME.set(Some(home.clone()));
        let client = reqwest::Client::new();

        keychain::TEST_KEYCHAIN.set(Some((true, true)));
        mirrored(60_000);
        assert_eq!(access_token(&client).await.ok().flatten().as_deref(), Some("held"));
        mirrored(-60_000);
        let refused = access_token(&client).await.err().map(NoToken::message);
        assert!(refused.is_some_and(|m| m.starts_with("OAUTH_KEYCHAIN_LOCKED")));
        assert_eq!(recover_after_401(&client, "held").await.unwrap(), None);
        assert_eq!(renewals.load(Ordering::SeqCst), 0);
        assert!(std::fs::read_to_string(&mirror).unwrap().contains("\"r0\""));

        // Where the Keychain is off (Linux, cloud, a node) the file is renewed as before.
        keychain::TEST_KEYCHAIN.set(Some((false, true)));
        assert_eq!(access_token(&client).await.ok().flatten().as_deref(), Some("new"));
        assert_eq!(renewals.load(Ordering::SeqCst), 1);
        assert!(std::fs::read_to_string(&mirror).unwrap().contains("\"r1\""));

        keychain::TEST_KEYCHAIN.set(None);
        TEST_HOME.set(None);
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn folder_header_is_encoded_and_skipped_for_the_real_api() {
        assert_eq!(cwd_header("/a b/è", "http://127.0.0.1:1").unwrap(), "%2Fa%20b%2F%C3%A8");
        assert!(cwd_header("/a", DEFAULT_BASE_URL).is_none());
        assert!(cwd_header("", "http://x").is_none());
    }

    #[test]
    fn versions_compare_numerically() {
        assert!(version_key("2.1.300") > version_key("2.1.280"));
        assert!(version_key("2.1.x").is_none());
    }

    #[test]
    fn both_file_formats_parse_and_a_setup_token_keeps_its_null_refresh() {
        let p = Path::new("/x");
        let cc = parse_any_format(&json!({"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":5}}), p).unwrap();
        assert_eq!((cc.access.as_str(), cc.refresh.as_str(), cc.expires_at), ("a", "r", 5));
        let setup = parse_any_format(&json!({"claudeAiOauth":{"accessToken":"a","refreshToken":null}}), p).unwrap();
        assert_eq!(setup.refresh, "");
        assert!(parse_any_format(&json!({"claudeAiOauth":{"accessToken":"a"}}), p).is_none());
        let jc = parse_any_format(&json!({"anthropic_accounts":[{"access":"a","refresh":"r","expires":"7"}]}), p).unwrap();
        assert_eq!(jc.expires_at, 7);
    }

    #[test]
    fn a_live_token_wins_over_a_fresher_expiry_order() {
        let c = |a: &str, e: u64| Creds { access: a.into(), refresh: "r".into(), expires_at: e, path: "/x".into() };
        let now = 1_000_000_000;
        assert_eq!(pick(vec![c("old", now - 1), c("live", now + REFRESH_MARGIN_MS + 1)], now).unwrap().access, "live");
        assert_eq!(pick(vec![c("a", now - 10), c("b", now - 1)], now).unwrap().access, "b");
    }

    #[test]
    fn a_spent_account_is_named_under_the_home_and_known_by_its_refresh_token() {
        let c = |refresh: &str, path: &str| Creds { access: "a".into(), refresh: refresh.into(), expires_at: 0, path: path.into() };
        assert_eq!(account_label(&c("r", "/h/.claude/x.json"), Path::new("/h")), "~/.claude/x.json");
        assert_eq!(account_label(&c("r", "keychain:Claude"), Path::new("/h")), "keychain:Claude");
        assert_eq!((account_key(&c("r", "/x")), account_key(&c("", "/x"))), ("r", "a"));
    }

    #[test]
    fn the_rest_of_the_file_survives_a_write() {
        let dir = std::env::temp_dir().join(format!("turn-host-auth-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("c.json");
        std::fs::write(&path, r#"{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":1,"subscriptionType":"max"},"other":1}"#).unwrap();
        write_credentials(&path, &Creds { access: "a2".into(), refresh: "r2".into(), expires_at: 9, path: path.clone() }).unwrap();
        let doc = read_json(&path).unwrap();
        assert_eq!(doc["claudeAiOauth"]["accessToken"], "a2");
        assert_eq!(doc["claudeAiOauth"]["subscriptionType"], "max");
        assert_eq!(doc["other"], 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
