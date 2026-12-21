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
//! so the CLI is never logged out by a stale file copy. The account switch on
//! a spent plan is not ported (`retry.rs`).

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

pub fn home() -> PathBuf {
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

/// Every credential found, the Keychain's first (`readCredentials`).
fn all_sources(home: &Path) -> Vec<Creds> {
    let keychain = keychain::enabled().then(|| read_source(&keychain::source_path())).flatten();
    keychain.into_iter().chain(credential_paths(home).iter().filter_map(|p| read_source(p))).collect()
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

/// `currentCredentials`: the unsaved pair if there is one, else the files' pick.
fn current_credentials(home: &Path) -> Option<Creds> {
    {
        let mut unsaved = UNSAVED.lock().unwrap();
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
                return Some(creds);
            }
        }
    }
    pick(all_sources(home), now_ms())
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

/// `tokenUrlFromEnv`: the override is honoured only on the loopback, since it receives the refresh token.
fn token_url() -> String {
    let Ok(raw) = std::env::var("OAUTH_TOKEN_URL_OVERRIDE") else { return TOKEN_URL_DEFAULT.into() };
    if raw.is_empty() {
        return TOKEN_URL_DEFAULT.into();
    }
    let loopback = reqwest::Url::parse(&raw)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .is_some_and(|h| matches!(h.as_str(), "127.0.0.1" | "::1" | "[::1]" | "localhost"));
    if !loopback {
        log(&format!("OAUTH_TOKEN_URL_OVERRIDE ignored: \"{raw}\" is not on the loopback, and that address would receive the refresh token"));
        return TOKEN_URL_DEFAULT.into();
    }
    raw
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

/// `renewSerialized`: lock, re-read (another process may have renewed), renew, save where it was read.
async fn renew_serialized(client: &reqwest::Client, creds: &Creds, still_stale: impl Fn(&Creds) -> bool) -> Result<Creds, String> {
    let _one = RENEWING.lock().await;
    let source = creds.path.clone();
    let acquired = acquire_lock(&source).await.map_err(|e| format!("OAUTH_REFRESH_LOCK: {e}"))?;
    let outcome = async {
        let reread = current_credentials(&home());
        if let Some(r) = reread.as_ref().filter(|r| !still_stale(r)) {
            return Ok(r.clone());
        }
        // A timeout is not ownership: never rotate the same refresh token as the holder.
        if !acquired {
            return Err("OAUTH_REFRESH_LOCK_TIMEOUT: rinnovo delle credenziali già in corso; riprova tra poco.".to_string());
        }
        let spent = reread.unwrap_or_else(|| creds.clone());
        let mut next = refresh(client, &spent).await?;
        next.path = source.clone();
        match write_credentials(&source, &next) {
            Ok(()) => *UNSAVED.lock().unwrap() = None,
            Err(e) => {
                log(&format!("OAUTH_CREDENTIALS_NOT_SAVED in {}: {e}; kept in memory, retried on every read", source.display()));
                let mut unsaved = UNSAVED.lock().unwrap();
                let replaced_refresh = match unsaved.as_ref() {
                    Some(p) if p.creds.path == source => p.replaced_refresh.clone(),
                    _ => spent.refresh.clone(),
                };
                *unsaved = Some(Unsaved { creds: next.clone(), replaced_refresh });
            }
        }
        Ok(next)
    }
    .await;
    if acquired {
        let _ = std::fs::remove_file(lock_path(&source));
    }
    outcome
}

/// `getAccessToken`: a usable token, renewed when past its margin. `Ok(None)` = no credential at all.
pub async fn access_token(client: &reqwest::Client) -> Result<Option<String>, String> {
    let Some(creds) = current_credentials(&home()) else { return Ok(None) };
    if creds.expires_at.saturating_sub(now_ms()) > REFRESH_MARGIN_MS || creds.refresh.is_empty() {
        return Ok(Some(creds.access));
    }
    let next = renew_serialized(client, &creds, |c| c.expires_at.saturating_sub(now_ms()) <= REFRESH_MARGIN_MS).await?;
    Ok(Some(next.access))
}

/// `recoverAfter401`: a different token on disk is the renewal; else renew this one. `None` = only /login helps.
pub async fn recover_after_401(client: &reqwest::Client, stale: &str) -> Option<String> {
    let on_disk = current_credentials(&home())?;
    if on_disk.access != stale {
        return Some(on_disk.access);
    }
    match renew_serialized(client, &on_disk, |c| c.access == stale).await {
        Ok(next) => Some(next.access),
        Err(e) => {
            log(&format!("renewal after a 401 failed: {e}"));
            None
        }
    }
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
