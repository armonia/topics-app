//! What a cloud card may take from the owner's machine, without ever exposing
//! it (`server/services/mac-bridge.ts`). Off unless `TOPICS_MAC_BRIDGE=1`; no
//! listener, read only, one closed action.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use base64::Engine;
use hmac::{Hmac, Mac};
use regex::Regex;
use sha2::Sha256;
use url::Url;

use topics_server_shared::services::visual_proof_ask::{asks_visual_proof, card_words, one_shot_covers};

use super::js;

#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub enabled: bool,
    pub home: String,
    /// Absolute roots a read may land in, after symlinks are resolved.
    pub allow_roots: Vec<String>,
    /// HMAC key of the card tokens: random per process.
    pub secret: Vec<u8>,
    pub max_file_bytes: u64,
    pub max_pack_bytes: u64,
    pub max_requests_per_card: u32,
    pub token_ttl_ms: f64,
}

/// Folders of a card's repo the bridge may read.
pub const REPO_READ_DIRS: [&str; 8] = ["server", "client", "shared", "docs", "tests", "scripts", "deploy", "openspec"];
/// Default allowlist under the home folder.
pub const DEFAULT_ALLOW: [&str; 2] = ["bin", ".claude/setup"];

/// Matched against the ASCII-lowercased path: the volume is case-insensitive.
const DENY: [&str; 30] = [
    r"(^|/)\.ssh(/|$)",
    r"(^|/)\.gnupg(/|$)",
    r"(^|/)library/keychains(/|$)",
    r"\.keychain(-db)?$",
    r"(^|/)\.env(\.[^/]*)?$",
    r"\.env$",
    r"credential",
    r"(^|/)\.netrc$",
    r"(^|/)\.aws(/|$)",
    r"(^|/)\.topics/daemon-state\.json$",
    r"(^|/)\.topics-server-env$",
    r"cookies",
    r"(^|/)library/mail(/|$)",
    r"(^|/)library/messages(/|$)",
    r"(^|/)pictures/photos library",
    r"(^|/)library/application support/(google/chrome|firefox|bravesoftware|arc|microsoft edge)(/|$)",
    r"\.(pem|key|p12|pfx)$",
    r"id_(rsa|ed25519|ecdsa|dsa)",
    r"(^|/)\.(npmrc|pypirc|pgpass|git-credentials)$",
    r"(^|/)\.(kube|docker|gcloud|azure)(/|$)",
    r"(^|/)\.config/(gh|op|gcloud)(/|$)",
    r"(^|/)\.git/config$",
    r"secret",
    r"\.(tar|tgz|taz|gz|bz2|xz|zst|zip|7z|rar|dmg)$",
    r"\.tar\.[a-z0-9]+$",
    r"(^|/)data(/|$)",
    r"\.db(-wal|-shm|-journal)?$",
    r"\.sqlite3?(-wal|-shm)?$",
    r"\.token$",
    r"(^|/)\.claude/settings[^/]*$",
];

pub fn is_denied(path: &str) -> bool {
    static DENIED: OnceLock<regex::RegexSet> = OnceLock::new();
    DENIED.get_or_init(|| regex::RegexSet::new(DENY).expect("fixed patterns")).is_match(&path.to_ascii_lowercase())
}

// ── posix paths, as node:path ───────────────────────────────────────────────

/// `resolve` of an absolute path: no `.`, `..`, doubled or trailing slash.
fn resolve_abs(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    format!("/{}", parts.join("/"))
}

fn resolve(path: &str) -> String {
    if path.starts_with('/') {
        return resolve_abs(path);
    }
    let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
    resolve_abs(&format!("{cwd}/{path}"))
}

fn join(a: &str, b: &str) -> String {
    let joined = format!("{a}/{b}");
    if joined.starts_with('/') { resolve_abs(&joined) } else { resolve(&joined) }
}

fn within(root: &str, p: &str) -> bool {
    let (root, p) = (resolve(root), resolve(p));
    if root == p {
        return true;
    }
    let prefix = if root == "/" { root } else { format!("{root}/") };
    // A name that merely starts with ".." reads as leaving the root, as in the TypeScript.
    p.strip_prefix(&prefix).is_some_and(|rest| !rest.starts_with(".."))
}

fn real(path: &str) -> Option<String> {
    fs::canonicalize(path).ok()?.to_str().map(str::to_owned)
}

pub struct BridgeOptions<'a> {
    pub env: &'a HashMap<String, String>,
    pub home: &'a str,
    pub extra_roots: &'a [String],
    pub secret: Option<Vec<u8>>,
}

pub fn bridge_config(opts: BridgeOptions<'_>) -> Result<BridgeConfig, String> {
    let secret = match opts.secret {
        Some(secret) => secret,
        None => {
            let mut bytes = vec![0u8; 32];
            getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
            bytes
        }
    };
    let allow_roots = DEFAULT_ALLOW
        .iter()
        .map(|p| join(opts.home, p))
        .chain(opts.extra_roots.iter().map(|p| normalize(p)))
        .collect();
    Ok(BridgeConfig {
        enabled: opts.env.get("TOPICS_MAC_BRIDGE").is_some_and(|v| v == "1"),
        home: opts.home.to_owned(),
        allow_roots,
        secret,
        max_file_bytes: 256 * 1024,
        max_pack_bytes: 1024 * 1024,
        max_requests_per_card: 20,
        token_ttl_ms: 12.0 * 3_600_000.0,
    })
}

fn normalize(p: &str) -> String {
    if p.starts_with('/') { resolve_abs(p) } else { p.to_owned() }
}

/// Whether `asked` may be read for a card: the real path, or why not.
pub fn check_bridge_path(cfg: &BridgeConfig, asked: &str, extra_roots: &[String]) -> Result<String, &'static str> {
    if asked.is_empty() || asked.contains('\0') {
        return Err("empty path");
    }
    if asked.split(['\\', '/']).any(|p| p == "..") {
        return Err("'..' is not allowed");
    }
    let expanded = match asked.strip_prefix("~/") {
        Some(rest) => join(&cfg.home, rest),
        None => asked.to_owned(),
    };
    if !expanded.starts_with('/') {
        return Err("relative path");
    }
    let abs = resolve_abs(&expanded);
    if is_denied(&abs) {
        return Err("denied");
    }
    let roots: Vec<String> = cfg.allow_roots.iter().chain(extra_roots).map(|r| normalize(r)).collect();
    if !roots.iter().any(|r| within(r, &abs)) {
        return Err("outside the allowlist");
    }
    let found = real(&abs).ok_or("not found")?;
    if is_denied(&found) {
        return Err("denied");
    }
    let stays = roots.iter().any(|r| within(&real(r).unwrap_or_else(|| r.clone()), &found) || within(r, &found));
    if !stays {
        return Err("symlink leaves the allowlist");
    }
    Ok(found)
}

// ── tokens ──────────────────────────────────────────────────────────────────

/// Constant-time comparison of two secrets of any length.
pub(crate) fn same_secret(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn sign(cfg: &BridgeConfig, payload: &str) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&cfg.secret).expect("HMAC takes any key length");
    mac.update(payload.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

/// `Buffer.from(text, "base64url").toString()`: both alphabets, junk skipped, stops at `=`.
fn lenient_base64(text: &str) -> String {
    let mut out = Vec::new();
    let (mut bits, mut have) = (0u32, 0);
    for c in text.bytes() {
        let six = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(six);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A token bound to one card, expiring at `min(now + ttl, run_ends_at)`.
pub fn issue_card_token(cfg: &BridgeConfig, card_id: &str, now: f64, run_ends_at: Option<f64>) -> String {
    let expires = (now + cfg.token_ttl_ms).min(run_ends_at.unwrap_or(f64::INFINITY));
    let payload = format!("{card_id}.{}", js::number_text(expires));
    format!("{}.{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&payload), sign(cfg, &payload))
}

/// The card a token claims to be for, unverified.
pub fn card_of_token(token: Option<&str>) -> Option<String> {
    let b64 = token.unwrap_or_default().split('.').next().filter(|s| !s.is_empty())?;
    let payload = lenient_base64(b64);
    let dot = payload.rfind('.')?;
    (dot > 0).then(|| payload[..dot].to_owned())
}

/// `Err` is the reason of the 401.
pub fn verify_card_token(
    cfg: &BridgeConfig,
    token: Option<&str>,
    card_id: &str,
    now: f64,
    is_live: &dyn Fn(&str) -> bool,
) -> Result<(), &'static str> {
    let mut parts = token.unwrap_or_default().split('.');
    let (b64, mac) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
    if b64.is_empty() || mac.is_empty() {
        return Err("malformed token");
    }
    let payload = lenient_base64(b64);
    if !same_secret(sign(cfg, &payload).as_bytes(), mac.as_bytes()) {
        return Err("bad signature");
    }
    let (token_card, expires) = match payload.rfind('.') {
        Some(dot) => (&payload[..dot], js::number(&payload[dot + 1..])),
        None => (payload.as_str(), None),
    };
    if token_card != card_id {
        return Err("token of another card");
    }
    if !expires.is_some_and(|e| e.is_finite() && now < e) {
        return Err("token expired");
    }
    if !is_live(card_id) {
        return Err("card run is over");
    }
    Ok(())
}

// ── what a card needs from this machine ─────────────────────────────────────

fn cited_path() -> &'static Regex {
    static CITED: OnceLock<Regex> = OnceLock::new();
    CITED.get_or_init(|| {
        let ws = js::WS;
        Regex::new(&format!(r#"(?:^|[{ws}`'"(])((?:~/|/Users/)[^{ws}`'")]+)"#)).expect("a fixed pattern")
    })
}

/// The text that cites another card's attachments, or `None`.
pub fn cited_card_attachments(text: &str) -> Option<String> {
    static CITED: OnceLock<fancy_regex::Regex> = OnceLock::new();
    let re = CITED.get_or_init(|| {
        // ASCII word boundaries, as `\b` in the TypeScript.
        let (b, e) = (r"(?<![A-Za-z0-9_])", r"(?![A-Za-z0-9_])");
        let id = format!(r"(?=[a-f]*[0-9])[0-9a-f]{{8}}{e}");
        let pattern = format!(
            r"(?i){b}(?:attachments?|attached|allegat[oiae]|allegati){e}[^\n]{{0,80}}?{b}{id}|{b}{id}[^\n]{{0,40}}?{b}(?:attachments?|allegat[oiae]){e}"
        ); // allow-italian: the words a card is written with
        fancy_regex::Regex::new(&pattern).expect("a fixed pattern")
    });
    re.find(text).ok().flatten().map(|m| js::trim(m.as_str()).to_owned())
}

/// The paths a card's text names, trailing punctuation trimmed.
pub fn cited_mac_paths(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in cited_path().captures_iter(text) {
        let path = c[1].trim_end_matches(['.', ',', ':', ';']).to_owned();
        if !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

/// Work only this machine can do, whatever the bridge carries.
fn mac_only_work(text: &str) -> bool {
    static WORK: OnceLock<Regex> = OnceLock::new();
    let re = WORK.get_or_init(|| {
        let b = r"(?-u:\b)";
        let words = ["xcode", "swiftui", "appkit", "keychain", "launchctl", "launchd", "cliclick", "osascript"];
        let bounded: Vec<String> = words.iter().map(|w| format!("{b}{w}{b}")).collect();
        let pattern = format!("{}|portachiavi|launchagents|schermo vero|real screen", bounded.join("|")); // allow-italian: words a card is written with
        Regex::new(&pattern).expect("a fixed pattern")
    });
    re.is_match(&text.to_ascii_lowercase())
}

/// Does the bridge cover everything that keeps this card on this machine? A visual
/// proof it asks for must be one the screenshot action can give; the bar counts for that.
pub fn bridge_covers(cfg: &BridgeConfig, text: Option<&str>, description: Option<&str>, bar: Option<&str>, extra_roots: &[String]) -> bool {
    if !cfg.enabled {
        return false;
    }
    let all = format!("{}\n{}", text.unwrap_or_default(), description.unwrap_or_default());
    if mac_only_work(&all) || cited_card_attachments(&all).is_some() {
        return false;
    }
    let words = card_words(text, description, bar);
    if asks_visual_proof(&words) && !one_shot_covers(&words, &is_private_host) {
        return false;
    }
    cited_mac_paths(&all).iter().all(|p| check_bridge_path(cfg, p, extra_roots).is_ok())
}

// ── the pack: files that travel with the launch ─────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub struct AuditLine {
    pub card_id: String,
    /// `read`, `screenshot` or `refused`.
    pub action: &'static str,
    pub target: String,
    pub bytes: u64,
    pub reason: Option<String>,
}

/// The one line a person reads in the card's thread.
pub fn audit_note(a: &AuditLine) -> String {
    if a.action == "refused" {
        return format!("Ponte Mac: rifiutato {} ({}).", a.target, a.reason.as_deref().unwrap_or("no")); // allow-italian: text a person reads
    }
    format!("Ponte Mac: {} {} ({} byte).", a.action, a.target, a.bytes) // allow-italian: text a person reads
}

/// The files a card names, read for the launch message.
pub fn build_pack(
    cfg: &BridgeConfig,
    card_id: &str,
    text: Option<&str>,
    description: Option<&str>,
    audit: &mut dyn FnMut(AuditLine),
    extra_roots: &[String],
) -> std::io::Result<String> {
    if !cfg.enabled {
        return Ok(String::new());
    }
    let paths = cited_mac_paths(&format!("{}\n{}", text.unwrap_or_default(), description.unwrap_or_default()));
    let mut used = 0u64;
    let mut parts = Vec::new();
    for p in paths {
        let line = |action, bytes, reason: Option<&str>| AuditLine {
            card_id: card_id.to_owned(),
            action,
            target: p.clone(),
            bytes,
            reason: reason.map(str::to_owned),
        };
        let found = match check_bridge_path(cfg, &p, extra_roots) {
            Ok(found) => found,
            Err(reason) => {
                audit(line("refused", 0, Some(reason)));
                continue;
            }
        };
        let Ok(stat) = fs::metadata(&found) else { continue };
        if !stat.is_file() {
            audit(line("refused", 0, Some("not a file")));
            continue;
        }
        let room = cfg.max_file_bytes.min(cfg.max_pack_bytes.saturating_sub(used));
        if room == 0 {
            audit(line("refused", 0, Some("pack size limit")));
            break;
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(fs::File::open(&found)?, room), &mut bytes)?;
        let taken = bytes.len() as u64;
        used += taken;
        audit(line("read", taken, None));
        let cut = if taken < stat.len() { format!(" (first {taken} of {} bytes)", stat.len()) } else { String::new() };
        parts.push(format!("### {p}{cut}\n```\n{}\n```", String::from_utf8_lossy(&bytes)));
    }
    if parts.is_empty() {
        return Ok(String::new());
    }
    Ok(format!("## Files from the Mac (read only, copied at launch)\n\n{}", parts.join("\n\n")))
}

pub fn bridge_instructions(token: &str) -> String {
    [
        "## Mac bridge",
        "This Mac is not reachable from here. To get a screenshot or video of a page taken on the Mac, write this line alone in your reply, then wait for the answer message:",
        &format!("[[mac-bridge screenshot token={token} url=<https URL>]]"),
        "The file lands in the card's thread. Nothing else can be asked: no other files, no commands.",
    ]
    .join("\n")
}

// ── closed actions asked during the run ─────────────────────────────────────

/// A `screenshot` request, the only action there is.
#[derive(Debug, Clone, PartialEq)]
pub struct BridgeRequest {
    pub token: String,
    pub url: String,
}

pub fn parse_bridge_requests(text: &str) -> Vec<BridgeRequest> {
    static REQUEST: OnceLock<Regex> = OnceLock::new();
    let re = REQUEST.get_or_init(|| {
        let ws = js::WS;
        Regex::new(&format!(r"\[\[mac-bridge screenshot token=([A-Za-z0-9_\-.]+) url=([^{ws}]+?)\]\]")).expect("a fixed pattern")
    });
    re.captures_iter(text).map(|c| BridgeRequest { token: c[1].to_owned(), url: c[2].to_owned() }).collect()
}

/// Hosts a shot may never load: this machine's loopback and the LAN.
pub fn is_private_host(host: &str) -> bool {
    let h = host.strip_prefix('[').unwrap_or(host);
    let h = h.strip_suffix(']').unwrap_or(h).to_lowercase();
    // `localhost.` is `localhost`: the root dot names the same host.
    let h = h.strip_suffix('.').unwrap_or(&h);
    // An IPv6 that carries an IPv4 (mapped, compatible, NAT64) is judged as that IPv4.
    if let Ok(v6) = h.parse::<std::net::Ipv6Addr>() {
        let s = v6.segments();
        let carries_v4 = matches!(s[..6], [0, 0, 0, 0, 0, 0 | 0xffff] | [0x64, 0xff9b, 0, 0, 0, 0]);
        if carries_v4 && !v6.is_unspecified() && !v6.is_loopback() {
            let [.., a, b, c, d] = v6.octets();
            return is_private_host(&std::net::Ipv4Addr::new(a, b, c, d).to_string());
        }
        // 6to4 carries its IPv4 right after the prefix.
        if s[0] == 0x2002 {
            let [_, _, a, b, c, d, ..] = v6.octets();
            return is_private_host(&std::net::Ipv4Addr::new(a, b, c, d).to_string());
        }
        // Teredo and the local NAT64 prefix (64:ff9b:1::/48) are refused whole.
        let tunnels = matches!(s[..3], [0x2001, 0, _] | [0x64, 0xff9b, 1]);
        // fc00::/7 unique-local, fe80::/10 link-local, fec0::/10 site-local (the two are
        // fe80::/9) and ff00::/8 multicast, judged on the value.
        return tunnels || v6.is_unspecified() || v6.is_loopback() || s[0] & 0xfe00 == 0xfc00 || s[0] & 0xff80 == 0xfe80 || v6.is_multicast();
    }
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") {
        return true;
    }
    // An IPv6 nobody can read is unsafe. Only a literal is judged by range: a
    // name that starts with "fd" or "fc" is not a unique-local address.
    if h.contains(':') {
        return true;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() != 4 || !parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    let a: f64 = parts[0].parse().unwrap_or(f64::NAN);
    let b: f64 = parts[1].parse().unwrap_or(f64::NAN);
    a == 0.0
        || a == 10.0
        || a == 127.0
        || (a == 169.0 && b == 254.0)
        || (a == 172.0 && (16.0..=31.0).contains(&b))
        || (a == 192.0 && b == 168.0)
        || (a == 100.0 && (64.0..=127.0).contains(&b))
        // Protocol assignments, benchmarking, multicast and reserved.
        || (a == 192.0 && b == 0.0 && parts[2].parse() == Ok(0.0_f64))
        || (a == 198.0 && (18.0..=19.0).contains(&b))
        || a >= 224.0
}

#[derive(Debug, Clone, PartialEq)]
pub enum ActionResult {
    Shot { media: String, note: String },
    /// Status 401, 400, 429 or 500.
    Refused { status: u16, note: String },
}

fn refused(status: u16, note: impl Into<String>) -> ActionResult {
    ActionResult::Refused { status, note: note.into() }
}

/// The executor of the closed actions.
pub struct BridgeActions {
    cfg: BridgeConfig,
    out_dir: String,
    counts: HashMap<String, u32>,
}

impl BridgeActions {
    pub fn new(cfg: BridgeConfig, out_dir: &str) -> Self {
        Self { cfg, out_dir: out_dir.to_owned(), counts: HashMap::new() }
    }

    /// `shooter` takes the headless shot; `is_live` says whether the card still runs.
    pub fn handle(
        &mut self,
        card_id: &str,
        request: &BridgeRequest,
        now: f64,
        is_live: &dyn Fn(&str) -> bool,
        shooter: &dyn crate::ports::Shooter,
        audit: &mut dyn FnMut(AuditLine),
    ) -> ActionResult {
        if !self.cfg.enabled {
            return refused(401, "bridge off");
        }
        let mut line = |action, target: String, bytes, reason: Option<&str>| {
            audit(AuditLine { card_id: card_id.to_owned(), action, target, bytes, reason: reason.map(str::to_owned) });
        };
        if let Err(reason) = verify_card_token(&self.cfg, Some(&request.token), card_id, now, is_live) {
            line("refused", "screenshot".into(), 0, Some(reason));
            return refused(401, reason);
        }
        let n = self.counts.entry(card_id.to_owned()).or_insert(0);
        *n = n.saturating_add(1);
        let n = *n;
        if n > self.cfg.max_requests_per_card {
            return refused(429, "request limit reached");
        }
        let Ok(url) = Url::parse(&request.url) else { return refused(400, "bad url") };
        if url.scheme() != "https" {
            return refused(400, "only https urls");
        }
        if is_private_host(url.host_str().unwrap_or_default()) {
            return refused(400, "private or local host");
        }
        let name = format!("{}-{}-{n}.png", js::head_units(card_id, 8), js::number_text(now));
        let out = join(&self.out_dir, &name);
        if !within(&self.out_dir, &out) || out.contains("../") {
            return refused(400, "bad output path");
        }
        if let Err(error) = shooter.shoot(url.as_str(), Path::new(&out)) {
            return refused(500, format!("screenshot failed: {error}"));
        }
        let bytes = fs::metadata(&out).map_or(0, |m| m.len());
        line("screenshot", url.to_string(), bytes, None);
        ActionResult::Shot { media: out, note: format!("Screenshot di {url} fatta dal Mac.") } // allow-italian: text a person reads
    }

    /// Only files this executor wrote may be fetched back as media.
    pub fn owns_media(&self, path: &str) -> bool {
        fs::symlink_metadata(PathBuf::from(path))
            .is_ok_and(|m| within(&self.out_dir, &resolve(path)) && !m.file_type().is_symlink())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A temporary folder removed when the test ends.
    pub struct Scratch(pub PathBuf);
    impl Scratch {
        pub fn new(name: &str) -> Self {
            let mut unique = [0u8; 8];
            getrandom::fill(&mut unique).expect("random");
            let unique: String = unique.iter().map(|b| format!("{b:02x}")).collect();
            let dir = std::env::temp_dir().join(format!("agents-around-{name}-{unique}"));
            fs::create_dir_all(&dir).expect("scratch");
            Self(fs::canonicalize(&dir).expect("scratch"))
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn config(home: &str, on: bool) -> BridgeConfig {
        let env = HashMap::from([("TOPICS_MAC_BRIDGE".to_owned(), if on { "1" } else { "0" }.to_owned())]);
        bridge_config(BridgeOptions { env: &env, home, extra_roots: &[], secret: Some(vec![7; 32]) }).expect("config")
    }

    #[cfg(unix)]
    #[test]
    fn the_allowlist_holds_and_the_denylist_wins() {
        let dir = Scratch::new("bridge");
        let home = dir.0.to_string_lossy().into_owned();
        let cfg = config(&home, true);
        fs::create_dir_all(dir.0.join("bin")).expect("bin");
        fs::write(dir.0.join("bin/tool"), "hello").expect("file");
        fs::write(dir.0.join("outside"), "x").expect("file");
        fs::write(dir.0.join("bin/.ENV"), "x").expect("file");
        std::os::unix::fs::symlink(dir.0.join("outside"), dir.0.join("bin/out")).expect("link");
        let check = |p: &str| check_bridge_path(&cfg, p, &[]);
        assert_eq!(check("~/bin/tool"), Ok(format!("{home}/bin/tool")));
        assert_eq!(check("~/bin/../outside"), Err("'..' is not allowed"));
        assert_eq!(check("bin/tool"), Err("relative path"));
        assert_eq!(check("~/bin/.ENV"), Err("denied"));
        assert_eq!(check("~/outside"), Err("outside the allowlist"));
        assert_eq!(check("~/bin/nope"), Err("not found"));
        assert_eq!(check("~/bin/out"), Err("symlink leaves the allowlist"));
        let mut notes = Vec::new();
        let pack = build_pack(&cfg, "c", Some("read ~/bin/tool, and ~/outside."), None, &mut |a| notes.push(a), &[]).expect("pack");
        assert!(pack.ends_with("### ~/bin/tool\n```\nhello\n```"));
        assert_eq!(notes.iter().map(|a| a.action).collect::<Vec<_>>(), ["read", "refused"]);
    }

    #[test]
    fn a_token_is_of_one_card_and_expires() {
        let cfg = config("/h", true);
        let token = issue_card_token(&cfg, "card", 1000.0, Some(2000.0));
        let verify = |t: &str, card: &str, now, live: bool| verify_card_token(&cfg, Some(t), card, now, &|_| live);
        assert_eq!(verify(&token, "card", 1999.0, true), Ok(()));
        assert_eq!(verify(&token, "other", 1999.0, true), Err("token of another card"));
        assert_eq!(verify(&token, "card", 2000.0, true), Err("token expired"));
        assert_eq!(verify(&token, "card", 1999.0, false), Err("card run is over"));
        assert_eq!(verify("a.b", "card", 0.0, true), Err("bad signature"));
        assert_eq!(verify("a", "card", 0.0, true), Err("malformed token"));
        assert_eq!(card_of_token(Some(&token)).as_deref(), Some("card"));
    }

    #[test]
    fn what_a_card_says() {
        assert_eq!(cited_card_attachments("see the attachments of 1a2b3c4d").as_deref(), Some("attachments of 1a2b3c4d"));
        assert_eq!(cited_card_attachments("the defaced attachments"), None);
        let cfg = config("/h", true);
        assert!(bridge_covers(&cfg, Some("fix the css"), None, None, &[]));
        assert!(!bridge_covers(&cfg, Some("open XCode"), None, None, &[]));
        assert!(!bridge_covers(&config("/h", false), Some("x"), None, None, &[]));
    }

    #[test]
    fn a_picture_the_one_shot_cannot_give_stays_here() {
        let cfg = config("/h", true);
        let covers = |description: &str| bridge_covers(&cfg, None, Some(description), None, &[]);
        for description in [
            "Allega le immagini di confronto della pagina sul ramo.", // allow-italian: card words
            "Foto di confronto di un ramo.",                          // allow-italian: card words
            "Screenshot prima e dopo di https://example.com/page",    // allow-italian: card words
            "Screenshot di https://example.com/page a 375 e a 1440",  // allow-italian: card words
            "Screenshot della pagina nuova",                          // allow-italian: card words
        ] {
            assert!(!covers(description), "{description}");
        }
        assert!(covers("Screenshot di https://example.com/page")); // allow-italian: card words
        assert!(!covers("Screenshot di https://localhost:3000/")); // allow-italian: card words
        let bar = Some("immagini di confronto"); // allow-italian: card words
        assert!(!bridge_covers(&cfg, Some("Header"), None, bar, &[]));
    }

    struct Shot;
    impl crate::ports::Shooter for Shot {
        fn shoot(&self, url: &str, out: &Path) -> Result<(), String> {
            if url.contains("broken") {
                return Err("no page".into());
            }
            fs::write(out, "png").map_err(|e| e.to_string())
        }
    }

    #[cfg(unix)]
    #[test]
    fn one_closed_action_with_its_limits() {
        let dir = Scratch::new("shots");
        let cfg = config("/h", true);
        let token = issue_card_token(&cfg, "card", 0.0, None);
        let mut actions = BridgeActions::new(cfg, &dir.0.to_string_lossy());
        let mut ask = |url: &str, t: &str| {
            let request = BridgeRequest { token: t.to_owned(), url: url.to_owned() };
            actions.handle("card", &request, 5.0, &|_| true, &Shot, &mut |_| {})
        };
        assert_eq!(ask("https://a.it/", "x.y"), refused(401, "bad signature"));
        assert_eq!(ask("http://a.it/", &token), refused(400, "only https urls"));
        assert_eq!(ask("https://127.1/", &token), refused(400, "private or local host"));
        assert_eq!(ask("nope", &token), refused(400, "bad url"));
        assert_eq!(ask("https://broken.it/", &token), refused(500, "screenshot failed: no page"));
        let ActionResult::Shot { media, .. } = ask("https://a.it/", &token) else { panic!("a shot") };
        for _ in 0..30 {
            ask("https://a.it/", &token);
        }
        assert_eq!(ask("https://a.it/", &token), refused(429, "request limit reached"));
        assert!(actions.owns_media(&media) && !actions.owns_media("/etc/hosts"));
        let parsed = parse_bridge_requests(&format!("x [[mac-bridge screenshot token={token} url=https://a.it/]] y"));
        assert_eq!(parsed, vec![BridgeRequest { token, url: "https://a.it/".into() }]);
    }
}
