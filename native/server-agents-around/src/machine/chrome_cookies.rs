//! `server/integrations/chrome-cookies.ts`: the "v10" cookie scheme of
//! Chromium browsers on macOS. Reads only the cookie store, never saved
//! passwords; the Keychain consent prompt is the authorization.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes::cipher::{block_padding::NoPadding, BlockDecryptMut, KeyIvInit};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::{node_join, run_with_timeout};

/// `(id, label, profile root under home, Keychain service)`. Closed on purpose:
/// the id ends up in a path and in a `security` argument.
const COOKIE_BROWSERS: [(&str, &str, &str, &str); 9] = [
    ("chrome", "Google Chrome", "Library/Application Support/Google/Chrome", "Chrome Safe Storage"),
    ("dia", "Dia", "Library/Application Support/Dia/User Data", "Dia Safe Storage"),
    ("arc", "Arc", "Library/Application Support/Arc/User Data", "Arc Safe Storage"),
    ("chromium", "Chromium", "Library/Application Support/Chromium", "Chromium Safe Storage"),
    ("helium", "Helium", "Library/Application Support/net.imput.helium", "Helium Storage Key"),
    ("brave", "Brave", "Library/Application Support/BraveSoftware/Brave-Browser", "Brave Safe Storage"),
    ("edge", "Microsoft Edge", "Library/Application Support/Microsoft Edge", "Microsoft Edge Safe Storage"),
    ("vivaldi", "Vivaldi", "Library/Application Support/Vivaldi", "Vivaldi Safe Storage"),
    ("opera", "Opera", "Library/Application Support/com.operasoftware.Opera", "Opera Safe Storage"),
];

/// The `browser: "all"` selector.
pub const ALL_BROWSERS: &str = "all";

type Browser = (&'static str, &'static str, &'static str, &'static str);

fn browser_of(id: &str) -> Option<Browser> {
    COOKIE_BROWSERS.iter().copied().find(|b| b.0 == id)
}

pub fn is_cookie_browser(id: &str) -> bool {
    browser_of(id).is_some()
}

/// Reads the Keychain password of a service.
pub trait Keychain {
    fn password(&self, service: &str) -> Result<String, String>;
}

pub struct SecurityKeychain;

impl Keychain for SecurityKeychain {
    fn password(&self, service: &str) -> Result<String, String> {
        // Two minutes to answer the consent dialog.
        let mut command = Command::new("security");
        command.args(["find-generic-password", "-ws", service]);
        let (status, out) = run_with_timeout(&mut command, Duration::from_secs(120), true).map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!("Command failed: security find-generic-password -ws {service}"));
        }
        let text = String::from_utf8_lossy(&out).into_owned();
        Ok(text.strip_suffix('\n').unwrap_or(&text).to_owned())
    }
}

struct Sanitized {
    domains: Vec<String>,
    profile: String,
    browser: Browser,
}

fn sanitize(domains: &[String], profile: &str, browser: Option<&str>) -> Sanitized {
    let keep = |s: &str, extra: &str| s.chars().filter(|c| c.is_ascii_alphanumeric() || extra.contains(*c)).collect::<String>();
    let clean_profile = keep(profile, " _-");
    Sanitized {
        domains: domains.iter().map(|d| keep(d, ".-")).filter(|d| !d.is_empty()).collect(),
        profile: if clean_profile.is_empty() { "Default".into() } else { clean_profile },
        // Unknown ids fall back to chrome: not a way to probe the filesystem.
        browser: browser.and_then(browser_of).unwrap_or(COOKIE_BROWSERS[0]),
    }
}

struct Row {
    host_key: String,
    name: String,
    path: String,
    enc: Vec<u8>,
    expires_utc: i64,
    is_secure: i64,
    is_httponly: i64,
    samesite: i64,
}

fn cookies_db_path(profile: &str, browser: Browser, home: &str) -> String {
    let dir = node_join(&[home, browser.2, profile]);
    // Newer Chromium builds keep the store under Network/.
    let network = node_join(&[&dir, "Network", "Cookies"]);
    if Path::new(&network).exists() { network } else { node_join(&[&dir, "Cookies"]) }
}

/// A copy of the store in a folder only the owner can read.
struct Snapshot {
    dir: PathBuf,
}

impl Snapshot {
    fn of(src: &str) -> std::io::Result<Snapshot> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("topics-chrome-{}-{nanos}-{n}", std::process::id()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        let snapshot = Snapshot { dir };
        std::fs::copy(src, snapshot.db())?;
        for ext in ["-wal", "-shm"] {
            let side = format!("{src}{ext}");
            if Path::new(&side).exists() {
                let _ = std::fs::copy(side, snapshot.dir.join(format!("Cookies{ext}")));
            }
        }
        Ok(snapshot)
    }

    fn db(&self) -> PathBuf {
        self.dir.join("Cookies")
    }
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn query_rows(db: &Path, domains: &[String]) -> rusqlite::Result<Vec<Row>> {
    // Read-write on the private copy, so a write-ahead log can be replayed.
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let mut clauses = Vec::new();
    let mut params = Vec::new();
    for domain in domains {
        clauses.push("host_key = ? OR host_key LIKE ?");
        params.push(domain.clone());
        params.push(format!("%.{domain}"));
    }
    let filter = if clauses.is_empty() { String::new() } else { format!("WHERE {}", clauses.join(" OR ")) };
    let sql = format!("SELECT host_key, name, path, encrypted_value, expires_utc, is_secure, is_httponly, samesite FROM cookies {filter};");
    let mut statement = conn.prepare(&sql)?;
    let text = |row: &rusqlite::Row, i: usize| -> rusqlite::Result<String> {
        Ok(row.get_ref(i)?.as_bytes_or_null()?.map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default())
    };
    let number = |row: &rusqlite::Row, i: usize| row.get::<_, Option<i64>>(i).map(|n| n.unwrap_or(0));
    let rows = statement.query_map(rusqlite::params_from_iter(params), |row| {
        Ok(Row {
            host_key: text(row, 0)?,
            name: text(row, 1)?,
            path: text(row, 2)?,
            enc: row.get_ref(3)?.as_bytes_or_null()?.map(<[u8]>::to_vec).unwrap_or_default(),
            expires_utc: number(row, 4)?,
            is_secure: number(row, 5)?,
            is_httponly: number(row, 6)?,
            samesite: number(row, 7)?,
        })
    })?;
    rows.collect()
}

fn read_rows(domains: &[String], profile: &str, browser: Browser, home: &str) -> Result<Vec<Row>, String> {
    let src = cookies_db_path(profile, browser, home);
    if !Path::new(&src).exists() {
        return Err(format!("no {} Cookies DB for profile '{profile}' at {src}", browser.1));
    }
    let read = || -> Result<Vec<Row>, String> {
        let snapshot = Snapshot::of(&src).map_err(|e| e.to_string())?;
        query_rows(&snapshot.db(), domains).map_err(|e| e.to_string())
    };
    read().or_else(|error| {
        let lower = error.to_lowercase();
        if ["malformed", "locked", "disk image"].iter().any(|k| lower.contains(k)) { read() } else { Err(error) }
    })
}

/// PBKDF2-HMAC-SHA1 of the Keychain password, as Chromium derives it.
fn derive_key(password: &str) -> [u8; 16] {
    let mut key = [0u8; 16];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(password.as_bytes(), b"saltysalt", 1003, &mut key);
    key
}

/// `None` is a value that is not "v10"; an error is a value that cannot be decrypted.
fn decrypt_value(enc: &[u8], key: &[u8; 16], host_key: &str) -> Result<Option<String>, ()> {
    let Some(body) = enc.strip_prefix(b"v10") else { return Ok(None) };
    let cipher = cbc::Decryptor::<aes::Aes128>::new(key.into(), &[0x20u8; 16].into());
    let mut out = body.to_vec();
    let len = cipher.decrypt_padded_mut::<NoPadding>(&mut out).map_err(|_| ())?.len();
    out.truncate(len);
    if let Some(&pad) = out.last() {
        if pad > 0 && pad <= 16 {
            out.truncate(out.len().saturating_sub(usize::from(pad)));
        }
    }
    let host_hash = Sha256::digest(host_key.as_bytes());
    let plain = out.strip_prefix(host_hash.as_slice()).unwrap_or(&out);
    Ok(Some(String::from_utf8_lossy(plain).into_owned()))
}

fn to_unix_seconds(us: i64) -> f64 {
    if us == 0 { -1.0 } else { (us as f64 / 1e6 - 11_644_473_600.0).floor() }
}

/// The `Network.setCookies` parameter of one row.
fn cdp_cookie(row: &Row, value: String) -> Value {
    let secure = row.is_secure != 0;
    let same_site = match row.samesite {
        0 if secure => Some("None"),
        1 => Some("Lax"),
        2 => Some("Strict"),
        _ => None,
    };
    let path = if row.path.is_empty() { "/" } else { &row.path };
    let expires = to_unix_seconds(row.expires_utc);
    let mut out = Map::new();
    out.insert("name".into(), row.name.clone().into());
    out.insert("value".into(), value.into());
    out.insert("secure".into(), secure.into());
    out.insert("httpOnly".into(), (row.is_httponly != 0).into());
    if let Some(same_site) = same_site {
        out.insert("sameSite".into(), same_site.into());
    }
    if expires > 0.0 {
        out.insert("expires".into(), (expires as i64).into());
    }
    // A leading dot is a domain cookie; otherwise host-only, injected through a url.
    if row.host_key.starts_with('.') {
        out.insert("domain".into(), row.host_key.clone().into());
        out.insert("path".into(), path.into());
    } else {
        let scheme = if secure { "https" } else { "http" };
        let slash = if path.starts_with('/') { "" } else { "/" };
        out.insert("url".into(), format!("{scheme}://{}{slash}{path}", row.host_key).into());
    }
    Value::Object(out)
}

/// Which hosts and counts would be imported: no Keychain prompt, no values.
pub fn list_chrome_cookie_hosts(domains: &[String], profile: &str, browser: Option<&str>, home: &str) -> Result<Value, String> {
    let clean = sanitize(domains, profile, browser);
    let rows = read_rows(&clean.domains, &clean.profile, clean.browser, home)?;
    let mut hosts: Vec<(&str, usize)> = Vec::new();
    for row in &rows {
        match hosts.iter_mut().find(|(h, _)| *h == row.host_key) {
            Some(entry) => entry.1 += 1,
            None => hosts.push((&row.host_key, 1)),
        }
    }
    hosts.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    let list: Vec<Value> = hosts.iter().map(|(domain, cookies)| json!({ "domain": domain, "cookies": cookies })).collect();
    Ok(json!({ "dryRun": true, "browser": clean.browser.0, "profile": clean.profile, "totalCookies": rows.len(), "hostCount": list.len(), "hosts": list }))
}

/// Decrypts the cookies of the named domains. Triggers the Keychain prompt.
pub fn decrypt_chrome_cookies(domains: &[String], profile: &str, browser: Option<&str>, home: &str, keychain: &dyn Keychain) -> Result<Value, String> {
    let clean = sanitize(domains, profile, browser);
    // An empty filter would decrypt the whole jar: refuse instead of widening.
    if clean.domains.is_empty() {
        let got = domains.iter().map(|d| Value::from(d.as_str()).to_string()).collect::<Vec<_>>().join(", ");
        return Err(format!(
            "decryptChromeCookies: no usable domain after sanitization (got: {}). Pass ASCII hostnames (punycode for IDN, e.g. xn--mnchen-3ya.de).",
            if got.is_empty() { "none" } else { &got }
        ));
    }
    let rows = read_rows(&clean.domains, &clean.profile, clean.browser, home)?;
    let mut cookies = Vec::new();
    let (mut failed, mut empty, mut app_bound) = (0, 0, 0);
    if !rows.is_empty() {
        let key = derive_key(&keychain.password(clean.browser.3)?);
        for row in &rows {
            let prefix = &row.enc[..row.enc.len().min(3)];
            if !prefix.is_empty() && prefix != b"v10" {
                app_bound += 1; // v20 = App-Bound Encryption
                continue;
            }
            match decrypt_value(&row.enc, &key, &row.host_key) {
                Ok(Some(value)) if value.is_empty() => empty += 1,
                Ok(Some(value)) => cookies.push(cdp_cookie(row, value)),
                _ => failed += 1,
            }
        }
    }
    let decrypted = cookies.len();
    Ok(json!({
        "browser": clean.browser.0, "profile": clean.profile, "domains": clean.domains, "cookies": cookies,
        "decrypted": decrypted, "decryptFailed": failed, "skippedEmpty": empty, "appBoundEncrypted": app_bound,
    }))
}

fn list_profiles(browser: Browser, home: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(node_join(&[home, browser.2])) else { return Vec::new() };
    let numbered = |n: &str| n.strip_prefix("Profile ").is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()));
    let mut names: Vec<String> = entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| n == "Default" || numbered(n)).collect();
    names.sort();
    names
}

/// Every installed browser and profile with cookies for the domains, best first
/// (most live HttpOnly cookies). Stores that cannot be read are skipped.
pub fn scan_browsers_for_domains(domains: &[String], profile: Option<&str>, home: &str) -> Vec<Value> {
    let clean = sanitize(domains, "Default", None);
    if clean.domains.is_empty() {
        return Vec::new();
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let mut found: Vec<(usize, usize, Value)> = Vec::new();
    for browser in COOKIE_BROWSERS {
        let profiles = match profile.filter(|p| !p.is_empty()) {
            Some(p) => vec![sanitize(&[], p, None).profile],
            None => list_profiles(browser, home),
        };
        for p in profiles {
            let Ok(rows) = read_rows(&clean.domains, &p, browser, home) else { continue };
            if rows.is_empty() {
                continue;
            }
            let auth = rows.iter().filter(|r| r.is_httponly != 0 && (r.expires_utc == 0 || to_unix_seconds(r.expires_utc) > now)).count();
            let scan = json!({ "browser": browser.0, "label": browser.1, "profile": p, "authCookies": auth, "totalCookies": rows.len() });
            found.push((auth, rows.len(), scan));
        }
    }
    found.sort_by_key(|(auth, total, _)| std::cmp::Reverse((*auth, *total)));
    found.into_iter().map(|(_, _, v)| v).collect()
}

pub fn pick_best_browser(domains: &[String], profile: Option<&str>, home: &str) -> Option<Value> {
    scan_browsers_for_domains(domains, profile, home).into_iter().next()
}

pub fn scan_all_browsers_dry_run(domains: &[String], profile: Option<&str>, home: &str) -> Value {
    let scan = scan_browsers_for_domains(domains, profile, home);
    let best = scan.first().cloned().unwrap_or(Value::Null);
    json!({ "dryRun": true, "browser": ALL_BROWSERS, "candidates": scan, "best": best })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers CHROMECK-01
    #[test]
    fn the_registry_is_closed_and_every_entry_is_distinct() {
        assert!(is_cookie_browser("arc"));
        for id in ["", "constructor", "toString", "../chrome", "Chrome"] {
            assert!(!is_cookie_browser(id), "{id}");
        }
        for (i, a) in COOKIE_BROWSERS.iter().enumerate() {
            assert!(COOKIE_BROWSERS.iter().skip(i + 1).all(|b| a.2 != b.2 && a.3 != b.3), "{}", a.0);
        }
    }

    #[test]
    fn an_unknown_browser_degrades_to_chrome() {
        let error = list_chrome_cookie_hosts(&["a.com".into()], "Default", Some("/etc/passwd"), "/nowhere").unwrap_err();
        assert!(error.starts_with("no Google Chrome Cookies DB") && !error.contains("passwd"), "{error}");
    }
}
