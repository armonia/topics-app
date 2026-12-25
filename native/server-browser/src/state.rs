//! What a pane keeps on disk: Playwright-shaped storage state, the last URL,
//! the legacy cookie file, per-site sessions shared across panes, and the site
//! inventory behind "forget this site". Same files and formats as Bun.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{json, Map, Value};

fn now_millis() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/// `new Date().toISOString()`.
pub fn iso_now() -> String {
    iso_from_millis(now_millis() as u64)
}

pub fn iso_from_millis(ms: u64) -> String {
    let (secs, milli) = (ms / 1000, ms % 1000);
    let (days, rest) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{milli:03}Z", rest / 3600, rest / 60 % 60, rest % 60)
}

/// Milliseconds of an ISO timestamp as written by [`iso_now`].
fn parse_iso(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || !s.is_ascii() {
        return None;
    }
    let n = |a: usize, z: usize| s[a..z].parse::<i64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    let y2 = y - i64::from(m <= 2);
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some((days * 86_400 + n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?) * 1000)
}

pub fn write_atomic(path: &Path, data: &[u8], private: bool) -> std::io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp.{}.{}.{}", std::process::id(), now_millis(), SEQ.fetch_add(1, Ordering::SeqCst)));
    let tmp = PathBuf::from(tmp);
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        if private {
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        }
        #[cfg(not(unix))]
        let _ = private;
        opts.open(&tmp)?.write_all(data)?;
        std::fs::rename(&tmp, path)
    };
    let done = write();
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

fn pretty(v: &Value) -> Vec<u8> {
    serde_json::to_vec_pretty(v).unwrap_or_default()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// `[^a-zA-Z0-9_-]` to `_`, one per UTF-16 unit as the JS regex does.
pub fn sanitize(id: &str) -> String {
    id.chars()
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric() || c == '_' || c == '-';
            std::iter::repeat_n(if keep { c } else { '_' }, if keep { 1 } else { c.len_utf16() })
        })
        .collect()
}

/// `<data dir>/browser-state` and `connections.json` beside it.
#[derive(Debug, Clone)]
pub struct StateStore {
    data_dir: PathBuf,
}

impl StateStore {
    pub fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }

    fn base(&self) -> PathBuf {
        self.data_dir.join("browser-state")
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.base().join(sanitize(id))
    }

    pub fn load_storage_state(&self, id: &str) -> Option<Value> {
        read_json(&self.dir(id).join("storage.json"))
    }

    pub fn save_storage_state(&self, id: &str, state: &Value) -> std::io::Result<()> {
        let dir = self.dir(id);
        std::fs::create_dir_all(&dir)?;
        write_atomic(&dir.join("storage.json"), &pretty(state), true)
    }

    pub fn save_last_url(&self, id: &str, url: &str) {
        if !is_web_url(url) {
            return;
        }
        let dir = self.dir(id);
        let body = pretty(&json!({ "url": url, "updatedAt": iso_now() }));
        if let Err(e) = std::fs::create_dir_all(&dir).and_then(|()| write_atomic(&dir.join("last-url.json"), &body, true)) {
            eprintln!("[browser-state-store] saveLastUrl({id}) failed: {e}");
        }
    }

    pub fn load_last_url(&self, id: &str) -> Option<String> {
        let v = read_json(&self.dir(id).join("last-url.json"))?;
        v.get("url")?.as_str().filter(|u| is_web_url(u)).map(str::to_owned)
    }

    /// `(url, updated at in ms, 0 when unknown)`.
    pub fn last_url_entry(&self, id: &str) -> Option<(String, i64)> {
        let v = read_json(&self.dir(id).join("last-url.json"))?;
        let url = v.get("url")?.as_str().filter(|u| is_web_url(u))?.to_owned();
        let at = v.get("updatedAt").and_then(Value::as_str).and_then(parse_iso).unwrap_or(0);
        Some((url, at))
    }

    pub fn clear_last_url(&self, id: &str) {
        let _ = std::fs::remove_file(self.dir(id).join("last-url.json"));
    }

    // ── Per-site sessions shared across panes ──

    fn shared_dir(&self) -> PathBuf {
        self.base().join("_shared")
    }

    /// Sites with a `browser-session` connection still valid or expiring.
    fn allowed_shared_sites(&self) -> BTreeSet<String> {
        let rows = read_json(&self.data_dir.join("connections.json"));
        rows.as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|r| r.get("kind").and_then(Value::as_str) == Some("browser-session"))
            .filter(|r| matches!(r.get("status").and_then(Value::as_str), Some("valid" | "expiring")))
            .filter_map(|r| site_of(r.get("site")?.as_str()?))
            .collect()
    }

    /// The pane's own state with the shared sessions laid over it.
    pub fn with_shared_sessions(&self, state: Option<Value>) -> Option<Value> {
        let allowed = self.allowed_shared_sites();
        let mut names: Vec<PathBuf> = std::fs::read_dir(self.shared_dir()).into_iter().flatten().flatten().map(|e| e.path()).collect();
        names.sort();
        let shared: Vec<Value> = names
            .iter()
            .filter(|p| p.extension().is_some_and(|e| e == "json"))
            .filter_map(|p| read_site_file(p))
            .filter(|s| s.get("site").and_then(Value::as_str).is_some_and(|x| allowed.contains(x)))
            .collect();
        if shared.is_empty() {
            return state;
        }
        Some(merge_shared(state.as_ref(), &shared))
    }

    pub fn publish_shared_sessions(&self, state: &Value) {
        for site in self.allowed_shared_sites() {
            let cookies: Vec<Value> = array(state, "cookies").iter().filter(|c| site_of(str_of(c, "domain")).as_deref() == Some(&site)).cloned().collect();
            let origins: Vec<Value> = array(state, "origins").iter().filter(|o| origin_site(str_of(o, "origin")).as_deref() == Some(&site)).cloned().collect();
            if cookies.is_empty() && origins.is_empty() {
                continue;
            }
            let dir = self.shared_dir();
            let file = dir.join(format!("{}.json", site.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-' { c } else { '_' }).collect::<String>()));
            let slice = json!({ "cookies": cookies, "origins": origins });
            let merged = match read_site_file(&file) {
                Some(prev) => merge_shared(Some(&slice), &[prev]),
                None => slice,
            };
            let out = json!({ "site": site, "updatedAt": iso_now(), "cookies": merged["cookies"], "origins": merged["origins"] });
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            if let Err(e) = builder.create(&dir).and_then(|()| write_atomic(&file, &pretty(&out), true)) {
                eprintln!("[browser-shared-sessions] publish failed: {e}");
            }
        }
    }
}

fn read_site_file(file: &Path) -> Option<Value> {
    let v = read_json(file)?;
    (v.get("site")?.is_string() && v.get("cookies")?.is_array()).then_some(v)
}

pub fn is_web_url(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

/// A dead loopback or private address is forgotten instead of retried forever.
pub fn should_forget_last_url(url: &str, error: &str) -> bool {
    if !is_private_host_url(url) {
        return false;
    }
    let e = error.to_ascii_uppercase();
    ["ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_ADDRESS_UNREACHABLE", "ERR_NAME_NOT_RESOLVED", "ECONNREFUSED", "EHOSTUNREACH", "ENOTFOUND"]
        .iter()
        .any(|m| e.contains(m))
}

fn is_private_host_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else { return false };
    let Some(host) = parsed.host_str() else { return false };
    let lower = host.to_ascii_lowercase();
    let octets: Vec<u32> = host.split('.').filter_map(|p| p.parse().ok()).collect();
    ["localhost", "0.0.0.0", "::1"].contains(&lower.as_str())
        || lower.ends_with(".local")
        || lower.ends_with(".localhost")
        || (!host.contains(':') && !host.contains('.'))
        || host.starts_with("127.")
        || host.starts_with("10.")
        || host.starts_with("192.168.")
        || host.starts_with("169.254.")
        || (host.starts_with("172.") && octets.get(1).is_some_and(|b| (16..=31).contains(b)))
}

/// The registrable site: the last two labels. None for addresses and local names.
pub fn site_of(host: &str) -> Option<String> {
    let mut h = host.trim().to_lowercase();
    if h.is_empty() {
        return None;
    }
    if h.contains("://") {
        h = url::Url::parse(&h).ok()?.host_str()?.to_owned();
    }
    let h = h.trim_start_matches('.').trim_end_matches('.');
    if h.is_empty() || h.contains(':') || h.starts_with('[') || h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return None;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    let labels: Vec<&str> = parts.into_iter().filter(|p| !p.is_empty()).collect();
    if labels.len() < 2 || !labels.iter().all(|l| l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')) {
        return None;
    }
    Some(labels[labels.len() - 2..].join("."))
}

fn origin_site(origin: &str) -> Option<String> {
    site_of(url::Url::parse(origin).ok()?.host_str()?)
}

/// Drops the IndexedDB records a restore cannot replay: one such record fails
/// the whole context, so the pane opens with no page and no session.
///
/// Unpatched Playwright 1.60 saved falsy keys and values with neither the field
/// nor its encoded form (see `patches/`), and those files are still on disk. The
/// lost key cannot be guessed, so the record goes and the rest of the site stays.
pub fn restorable_state(mut state: Option<Value>) -> Option<Value> {
    let mut dropped = 0;
    let stores = state
        .as_mut()
        .and_then(|s| s.get_mut("origins"))
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter_map(|o| o.get_mut("indexedDB").and_then(Value::as_array_mut))
        .flatten()
        .filter_map(|db| db.get_mut("stores").and_then(Value::as_array_mut))
        .flatten();
    for store in stores {
        let needs_key = store.get("keyPath").is_none() && store.get("keyPathArray").is_none() && store["autoIncrement"] != true;
        let Some(records) = store.get_mut("records").and_then(Value::as_array_mut) else { continue };
        let before = records.len();
        records.retain(|r| {
            let has = |a: &str, b: &str| r.get(a).is_some() || r.get(b).is_some();
            has("value", "valueEncoded") && (!needs_key || has("key", "keyEncoded"))
        });
        dropped += before - records.len();
    }
    if dropped > 0 {
        eprintln!("[browser-state-store] dropped {dropped} unrestorable IndexedDB record(s)");
    }
    state
}

fn array<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn cookie_key(c: &Value) -> String {
    let domain = str_of(c, "domain");
    format!("{}\0{}\0{}", str_of(c, "name"), domain.strip_prefix('.').unwrap_or(domain).to_lowercase(), str_of(c, "path"))
}

fn expiry(c: &Value) -> f64 {
    c.get("expires").and_then(Value::as_f64).filter(|e| *e > 0.0).unwrap_or(0.0)
}

/// Later expiry wins for a cookie; an existing localStorage entry is kept.
pub fn merge_shared(state: Option<&Value>, shared: &[Value]) -> Value {
    let mut out: Map<String, Value> = state.and_then(Value::as_object).cloned().unwrap_or_default();
    let mut cookies: Vec<Value> = state.map(|s| array(s, "cookies").to_vec()).unwrap_or_default();
    let mut origins: Vec<Value> = state.map(|s| array(s, "origins").to_vec()).unwrap_or_default();
    for o in &mut origins {
        if o.get("localStorage").is_none_or(Value::is_null) {
            o["localStorage"] = json!([]);
        }
    }
    let mut by_key: HashMap<String, usize> = cookies.iter().enumerate().map(|(i, c)| (cookie_key(c), i)).collect();
    let mut by_origin: HashMap<String, usize> = origins.iter().enumerate().map(|(i, o)| (str_of(o, "origin").to_owned(), i)).collect();
    for s in shared {
        for c in array(s, "cookies") {
            match by_key.get(&cookie_key(c)) {
                None => {
                    by_key.insert(cookie_key(c), cookies.len());
                    cookies.push(c.clone());
                }
                Some(&i) if expiry(c) > expiry(&cookies[i]) => cookies[i] = c.clone(),
                Some(_) => {}
            }
        }
        for o in array(s, "origins") {
            let Some(&i) = by_origin.get(str_of(o, "origin")) else {
                by_origin.insert(str_of(o, "origin").to_owned(), origins.len());
                let mut copy = o.clone();
                if copy.get("localStorage").is_none_or(Value::is_null) {
                    copy["localStorage"] = json!([]);
                }
                origins.push(copy);
                continue;
            };
            let have: BTreeSet<String> = array(&origins[i], "localStorage").iter().map(|e| str_of(e, "name").to_owned()).collect();
            let extra: Vec<Value> = array(o, "localStorage").iter().filter(|e| !have.contains(str_of(e, "name"))).cloned().collect();
            if let Some(list) = origins[i].get_mut("localStorage").and_then(Value::as_array_mut) {
                list.extend(extra);
            }
        }
    }
    out.insert("cookies".into(), Value::Array(cookies));
    out.insert("origins".into(), Value::Array(origins));
    Value::Object(out)
}

// ── "Forget this site" ──

pub fn cookie_silo(domain: &str) -> String {
    let d = domain.trim().to_lowercase();
    d.strip_prefix('.').map(str::to_owned).unwrap_or(d)
}

pub fn origin_silo(origin: &str) -> String {
    url::Url::parse(origin).ok().and_then(|u| u.host_str().map(str::to_lowercase)).unwrap_or_default()
}

/// `{displayName, types}` per silo, by name.
pub fn site_data_records(state: Option<&Value>) -> Vec<Value> {
    let mut by_name: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    let Some(state) = state else { return Vec::new() };
    let mut add = |name: String, t: usize| {
        if !name.is_empty() {
            by_name.entry(name).or_default().insert(t);
        }
    };
    for c in array(state, "cookies") {
        add(cookie_silo(str_of(c, "domain")), 0);
    }
    for o in array(state, "origins") {
        let name = origin_silo(str_of(o, "origin"));
        if !array(o, "localStorage").is_empty() {
            add(name.clone(), 1);
        }
        if !array(o, "indexedDB").is_empty() {
            add(name, 2);
        }
    }
    const TYPES: [&str; 3] = ["cookies", "localStorage", "indexedDB"];
    // `localeCompare` on host names: punctuation before digits before letters.
    let mut names: Vec<_> = by_name.into_iter().collect();
    names.sort_by_key(|a| collate(&a.0));
    names.into_iter().map(|(n, t)| json!({ "displayName": n, "types": t.iter().map(|&i| TYPES[i]).collect::<Vec<_>>() })).collect()
}

fn collate(s: &str) -> Vec<(u8, char)> {
    s.chars().map(|c| (if c.is_alphabetic() { 2 } else if c.is_ascii_digit() { 1 } else { 0 }, c)).collect()
}

fn targets(names: &[String]) -> BTreeSet<String> {
    names.iter().map(|n| n.trim().to_lowercase()).filter(|n| !n.is_empty()).collect()
}

pub fn origins_of_silos(state: Option<&Value>, names: &[String]) -> Vec<String> {
    let t = targets(names);
    let mut seen = BTreeSet::new();
    state
        .map(|s| array(s, "origins"))
        .unwrap_or(&[])
        .iter()
        .map(|o| str_of(o, "origin"))
        .filter(|raw| !raw.is_empty() && t.contains(&origin_silo(raw)) && seen.insert(raw.to_string()))
        .map(str::to_owned)
        .collect()
}

/// The state without the named silos, and how many of them held something.
pub fn forget_silos(state: &Value, names: &[String]) -> (Value, usize) {
    let t = targets(names);
    if t.is_empty() {
        return (state.clone(), 0);
    }
    let before: BTreeSet<String> = site_data_records(Some(state)).iter().map(|r| str_of(r, "displayName").to_owned()).collect();
    let mut next = state.clone();
    let cookies: Vec<Value> = array(state, "cookies").iter().filter(|c| !t.contains(&cookie_silo(str_of(c, "domain")))).cloned().collect();
    let origins: Vec<Value> = array(state, "origins").iter().filter(|o| !t.contains(&origin_silo(str_of(o, "origin")))).cloned().collect();
    next["cookies"] = Value::Array(cookies);
    next["origins"] = Value::Array(origins);
    (next, t.iter().filter(|n| before.contains(*n)).count())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_round_trip() {
        assert_eq!(iso_from_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_millis(1_798_073_165_007), "2026-12-24T00:46:05.007Z");
        assert_eq!(parse_iso("2026-12-24T00:46:05.007Z"), Some(1_798_073_165_000));
    }

    #[test]
    fn sites_and_silos() {
        assert_eq!(site_of("https://www.GitHub.com/x"), Some("github.com".into()));
        assert_eq!(site_of("127.0.0.1"), None);
        assert_eq!(sanitize("a/b:é"), "a_b__");
        let state = json!({"cookies":[{"domain":".a.com"}],"origins":[{"origin":"https://b.com","localStorage":[{"name":"k","value":"v"}]}]});
        assert_eq!(site_data_records(Some(&state)).len(), 2);
        let (next, removed) = forget_silos(&state, &["A.com".into()]);
        assert_eq!((next["cookies"].as_array().map(Vec::len), removed), (Some(0), 1));
    }

    #[test]
    fn shared_cookie_with_later_expiry_wins() {
        let mine = json!({"cookies":[{"name":"s","domain":"a.com","path":"/","expires":10,"value":"old"}],"origins":[]});
        let theirs = json!({"cookies":[{"name":"s","domain":".a.com","path":"/","expires":20,"value":"new"}]});
        assert_eq!(merge_shared(Some(&mine), &[theirs])["cookies"][0]["value"], "new");
    }

    #[test]
    fn only_private_dead_hosts_are_forgotten() {
        assert!(should_forget_last_url("http://127.0.0.1:9/", "net::ERR_CONNECTION_REFUSED"));
        assert!(!should_forget_last_url("https://example.com/", "net::ERR_CONNECTION_REFUSED"));
    }
}

#[cfg(test)]
mod restorable_tests {
    use serde_json::json;

    use super::restorable_state;

    #[test]
    fn a_record_without_its_value_or_key_goes_and_the_rest_stays() {
        let state = json!({ "cookies": [1], "origins": [{ "origin": "o", "indexedDB": [{ "name": "d", "stores": [
            { "name": "inline", "keyPath": "id", "autoIncrement": false, "records": [{ "value": 0 }, { "key": 1 }] },
            { "name": "out", "autoIncrement": false, "records": [{ "value": 1 }, { "keyEncoded": 0, "valueEncoded": 0 }] },
        ] }] }] });
        let got = restorable_state(Some(state)).unwrap_or_default();
        let stores = &got["origins"][0]["indexedDB"][0]["stores"];
        assert_eq!(stores[0]["records"], json!([{ "value": 0 }]));
        assert_eq!(stores[1]["records"], json!([{ "keyEncoded": 0, "valueEncoded": 0 }]));
        assert_eq!(restorable_state(Some(json!({ "cookies": [] }))), Some(json!({ "cookies": [] })));
        assert_eq!(restorable_state(None), None);
    }
}
