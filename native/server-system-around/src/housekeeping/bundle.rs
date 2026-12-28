//! `lib/client-bundle.ts`, `lib/bundle-probe.ts`, `lib/dev-bundle-reload.ts`:
//! is the served folder a whole client bundle, and did it change.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use notify::{RecursiveMode, Watcher};
use regex::Regex;
use serde::Serialize;
use topics_server_core::js::{iso_time, now_ms};

fn regex(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}

/// What keeps `dir` from being servable; empty when nothing does.
pub fn missing_bundle_assets(dir: &Path) -> Vec<String> {
    static CLOSED: OnceLock<Regex> = OnceLock::new();
    static REF: OnceLock<Regex> = OnceLock::new();
    static ENTRY: OnceLock<Regex> = OnceLock::new();
    let only = |what: &str| vec![what.to_owned()];
    let entry = dir.join("index.html");
    if !entry.exists() {
        return only("index.html");
    }
    let Ok(raw) = std::fs::read(entry) else { return only("index.html (unreadable)") };
    let html = String::from_utf8_lossy(&raw);
    if html.trim().is_empty() {
        return only("index.html (empty)");
    }
    if !regex(&CLOSED, r"</html>[\s\u{feff}]*$").is_match(&html) {
        return only("index.html (truncated)");
    }
    let mut seen = HashSet::new();
    let refs: Vec<String> = regex(&REF, r#"(?:src|href)="(/[^"]+)""#).captures_iter(&html).map(|c| c[1].to_owned()).filter(|r| seen.insert(r.clone())).collect();
    if !refs.iter().any(|r| regex(&ENTRY, r"^/assets/.*\.js$").is_match(r)) {
        return only("index.html (no /assets/*.js entry)");
    }
    refs.into_iter().filter(|r| !dir.join(r.trim_start_matches('/')).exists()).collect()
}

/// One line, or `None` when the bundle is whole.
pub fn bundle_breakage_reason(dir: &Path) -> Option<String> {
    let missing = missing_bundle_assets(dir);
    if missing.is_empty() {
        return None;
    }
    let head = missing.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
    let rest = if missing.len() > 5 { format!(" (+{})", missing.len() - 5) } else { String::new() };
    Some(format!("{}: {head}{rest}", dir.display()))
}

/// `index-abc.js` for `index-abc.js.br`.
pub fn precompressed_origin(name: &str) -> Option<&str> {
    name.strip_suffix(".br").or_else(|| name.strip_suffix(".gz"))
}

/// Every file under `dir`, slash-separated and relative. A missing folder is empty.
fn files_under(dir: &Path, prefix: &str, out: &mut Vec<String>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
        if entry.file_type()?.is_dir() {
            files_under(&entry.path(), &format!("{name}/"), out)?;
        } else {
            out.push(name);
        }
    }
    Ok(())
}

fn decode(path: &Path, brotli: bool) -> std::io::Result<Vec<u8>> {
    let encoded = std::fs::read(path)?;
    let mut out = Vec::new();
    if brotli {
        brotli::Decompressor::new(encoded.as_slice(), 4096).read_to_end(&mut out)?;
    } else {
        flate2::read::MultiGzDecoder::new(encoded.as_slice()).read_to_end(&mut out)?;
    }
    Ok(out)
}

/// Precompressed siblings that do not decode back to the file beside them.
pub fn mismatched_precompressed_siblings(dir: &Path) -> std::io::Result<Vec<String>> {
    let mut all = Vec::new();
    if !dir.exists() {
        return Ok(all);
    }
    files_under(dir, "", &mut all)?;
    let mut bad: Vec<String> = all
        .iter()
        .filter_map(|rel| {
            let origin = dir.join(precompressed_origin(rel)?);
            if !origin.exists() {
                return Some(format!("{rel} (nothing to encode)"));
            }
            match decode(&dir.join(rel), rel.ends_with(".br")).and_then(|d| Ok((d, std::fs::read(origin)?))) {
                Ok((decoded, original)) => (decoded != original).then(|| rel.clone()),
                Err(_) => Some(format!("{rel} (unreadable)")),
            }
        })
        .collect();
    bad.sort();
    Ok(bad)
}

/// The assets nothing reaches from `roots`.
pub fn unreachable_assets(assets: &Path, roots: &[String]) -> std::io::Result<Vec<String>> {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    static TEXT: OnceLock<Regex> = OnceLock::new();
    let mut all = Vec::new();
    if !assets.exists() {
        return Ok(all);
    }
    files_under(assets, "", &mut all)?;
    let mut by_base: HashMap<&str, Vec<&str>> = HashMap::new();
    for rel in &all {
        by_base.entry(rel.rsplit('/').next().unwrap_or(rel)).or_default().push(rel);
    }
    let known: HashSet<&str> = all.iter().map(String::as_str).collect();
    let mut reachable: HashSet<&str> = HashSet::new();
    let mut queue: Vec<&str> = Vec::new();
    let reach = |name: &str, queue: &mut Vec<_>, reachable: &mut HashSet<_>| {
        let hits: Vec<&str> = match known.get(name) {
            Some(rel) => vec![*rel],
            None => by_base.get(name).cloned().unwrap_or_default(),
        };
        for rel in hits {
            if reachable.insert(rel) {
                queue.push(rel);
            }
        }
    };
    for root in roots {
        let root = root.strip_prefix('/').unwrap_or(root);
        reach(root.strip_prefix("assets/").unwrap_or(root), &mut queue, &mut reachable);
    }
    let token = regex(&TOKEN, r"[0-9A-Za-z_.@-]+\.(?:js|mjs|css|woff2?|ttf|otf|eot|png|svg|jpe?g|gif|webp|avif|json|wasm|map)");
    while let Some(file) = queue.pop() {
        if !regex(&TEXT, r"\.(?:js|mjs|css|json|map|svg)$").is_match(file) {
            continue;
        }
        let Ok(raw) = std::fs::read(assets.join(file)) else { continue };
        let text = String::from_utf8_lossy(&raw);
        for m in token.find_iter(&text) {
            reach(m.as_str(), &mut queue, &mut reachable);
        }
    }
    let mut leftovers: Vec<String> = all
        .iter()
        .filter(|f| !reachable.contains(f.as_str()) && !precompressed_origin(f).is_some_and(|o| reachable.contains(o)))
        .cloned()
        .collect();
    leftovers.sort();
    Ok(leftovers)
}

pub const PROBE_EVERY_MS: i64 = 60_000;
pub const PROBE_REPEAT_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProbeState {
    pub ok: bool,
    pub reason: Option<String>,
    pub since: i64,
    pub checked_at: i64,
}

/// The owner calls [`BundleProbe::check`] at boot and every [`PROBE_EVERY_MS`].
pub struct BundleProbe {
    public_dir: PathBuf,
    repeat_ms: i64,
    state: ProbeState,
    last_alarm: i64,
}

impl BundleProbe {
    pub fn new(public_dir: PathBuf, repeat_ms: i64, now: i64) -> Self {
        Self { public_dir, repeat_ms, state: ProbeState { ok: true, reason: None, since: now, checked_at: 0 }, last_alarm: 0 }
    }

    pub fn state(&self) -> &ProbeState {
        &self.state
    }

    /// `reason` is [`bundle_breakage_reason`] of the folder; returns the line to log.
    pub fn check(&mut self, reason: Option<String>, at: i64) -> Option<String> {
        let ok = reason.is_none();
        let dir = self.public_dir.display();
        if ok != self.state.ok {
            let line = match &reason {
                None => {
                    self.last_alarm = 0;
                    format!("[bundle] public/ is servable again ({dir})")
                }
                Some(missing) => {
                    self.last_alarm = at;
                    format!("[bundle] ALARM: the app is served from {dir} and it is not servable - missing {missing}. Run `bun run build:client`.")
                }
            };
            self.state = ProbeState { ok, reason, since: at, checked_at: at };
            return Some(line);
        }
        self.state.reason = reason;
        self.state.checked_at = at;
        if !ok && at - self.last_alarm >= self.repeat_ms {
            self.last_alarm = at;
            let missing = self.state.reason.as_deref().unwrap_or_default();
            return Some(format!("[bundle] STILL broken since {} - missing {missing}.", iso_time(self.state.since)));
        }
        None
    }
}

pub const BUNDLE_REV_META: &str = "topics-bundle-rev";
pub const RELOAD_DEBOUNCE_MS: u64 = 1200;
/// The flag file in the state folder that switches hot delivery on.
pub const DEV_FLAG_FILE: &str = "topics-dev.json";

/// The sorted entry asset names `index.html` references; empty when unreadable.
pub fn read_bundle_rev(public_dir: &Path) -> String {
    static NAMES: OnceLock<Regex> = OnceLock::new();
    let Ok(raw) = std::fs::read(public_dir.join("index.html")) else { return String::new() };
    let html = String::from_utf8_lossy(&raw);
    let mut names: Vec<&str> = regex(&NAMES, r"/assets/index-[A-Za-z0-9._-]+").find_iter(&html).map(|m| m.as_str()).collect();
    names.sort_unstable();
    names.dedup();
    names.join(",")
}

/// Stamps the served `index.html` with the rev it represents.
pub fn stamp_bundle_rev(html: &str, rev: &str) -> String {
    if rev.is_empty() {
        return html.to_owned();
    }
    let tag = format!("<meta name=\"{BUNDLE_REV_META}\" content=\"{rev}\">");
    if html.contains("<head>") {
        // `String.replace` expands `$` patterns in the replacement; a rev has none.
        html.replacen("<head>", &format!("<head>{tag}"), 1)
    } else {
        format!("{tag}{html}")
    }
}

/// Dev hot delivery (`startDevBundleReload`): says whether windows must reload
/// once the writes of a build have settled. [`watch_bundle`] runs it.
pub struct BundleReload {
    public_dir: PathBuf,
    rev: String,
}

impl BundleReload {
    /// `None` when the flag file or the folder is missing.
    pub fn start(public_dir: PathBuf, state_dir: &Path) -> Option<Self> {
        if !state_dir.join(DEV_FLAG_FILE).exists() || !public_dir.exists() {
            return None;
        }
        let rev = read_bundle_rev(&public_dir);
        Some(Self { public_dir, rev })
    }

    pub fn rev(&self) -> Option<&str> {
        Some(self.rev.as_str()).filter(|r| !r.is_empty())
    }

    /// The frame to broadcast when the rev really changed.
    pub fn settled(&mut self, now: i64) -> Option<serde_json::Value> {
        let next = read_bundle_rev(&self.public_dir);
        if next.is_empty() || next == self.rev {
            return None;
        }
        self.rev = next;
        Some(serde_json::json!({ "type": "ui:bundle-updated", "at": now, "rev": self.rev }))
    }
}

/// A watched bundle; dropping it stops the watch and any pending broadcast.
pub struct BundleWatch {
    state: Arc<Mutex<BundleReload>>,
    _watcher: notify::RecommendedWatcher,
}

impl BundleWatch {
    pub fn rev(&self) -> Option<String> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).rev().map(str::to_owned)
    }
}

/// Watches the public folder and broadcasts once per settled build. `None` when
/// off, or when the folder cannot be watched.
pub fn watch_bundle(public_dir: PathBuf, state_dir: &Path, debounce: Duration, broadcast: impl Fn(serde_json::Value) + Send + 'static) -> Option<BundleWatch> {
    let reload = BundleReload::start(public_dir.clone(), state_dir)?;
    let state = Arc::new(Mutex::new(reload));
    let (send, receive) = mpsc::channel::<()>();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.is_ok_and(|e| !e.kind.is_access()) {
            let _ = send.send(());
        }
    })
    .ok()?;
    watcher.watch(&public_dir, RecursiveMode::Recursive).ok()?;
    let shared = state.clone();
    std::thread::spawn(move || {
        while receive.recv().is_ok() {
            loop {
                match receive.recv_timeout(debounce) {
                    Ok(()) => {}
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
            let frame = shared.lock().unwrap_or_else(PoisonError::into_inner).settled(now_ms());
            if let Some(frame) = frame {
                broadcast(frame);
            }
        }
    });
    Some(BundleWatch { state, _watcher: watcher })
}

#[cfg(test)]
mod frame_tests {
    use super::*;

    #[test]
    fn a_new_build_is_announced_once_and_only_where_the_flag_is() {
        let dir = std::env::temp_dir().join(format!("topics-bundle-frame-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let build = |hash: &str| std::fs::write(dir.join("index.html"), format!("<script src=\"/assets/index-{hash}.js\">")).unwrap();
        build("a");
        assert!(BundleReload::start(dir.clone(), &dir).is_none(), "no flag file, no reload");
        std::fs::write(dir.join(DEV_FLAG_FILE), "").unwrap();
        let mut reload = BundleReload::start(dir.clone(), &dir).expect("on");
        assert_eq!(reload.settled(1), None);
        build("b");
        let frame = reload.settled(2).expect("a new rev");
        assert_eq!((frame["type"].as_str(), frame["rev"].as_str()), (Some("ui:bundle-updated"), Some("/assets/index-b.js")));
        assert_eq!(reload.settled(3), None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
