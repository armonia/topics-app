//! Which Claude models the installed CLI accepts (`providers/claude-models.ts`):
//! the ids are string literals inside the binary, so the binary is scanned.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use regex::Regex;
use serde::Serialize;

use super::js::trim;

/// Used when the scan cannot run or finds nothing. Newest known first.
pub const FALLBACK_MODELS: [&str; 7] = [
    "claude-opus-5",
    "claude-opus-5[1m]",
    "claude-sonnet-5",
    "claude-sonnet-5[1m]",
    "claude-haiku-5-5",
    "claude-haiku-4-5",
    "claude-fable-5",
];

fn fallback() -> Vec<String> {
    FALLBACK_MODELS.map(str::to_owned).into()
}

/// Strongest first, the CLI's own order.
const FAMILY_ORDER: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];
const GENERATIONS_PER_FAMILY: usize = 2;

struct Parsed<'a> {
    id: &'a str,
    family: &'a str,
    major: u32,
    minor: u32,
    /// The 1M-context variant.
    long: bool,
    /// A bare-major alias, with no minor.
    bare: bool,
}

static MODEL_ID: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^claude-(opus|sonnet|haiku|fable)-([0-9]{1,2})(?:-([0-9]{1,2}))?(\[1m\])?$").ok());

fn parse_model_id(id: &str) -> Option<Parsed<'_>> {
    let found = MODEL_ID.as_ref()?.captures(trim(id))?;
    let minor = found.get(3);
    Some(Parsed {
        id,
        family: found.get(1)?.as_str(),
        major: found.get(2)?.as_str().parse().ok()?,
        minor: minor.map_or(Some(0), |m| m.as_str().parse().ok())?,
        long: found.get(4).is_some(),
        bare: minor.is_none(),
    })
}

/// The newest model of a family among `available`; with `prefer_long`, its 1M
/// variant when the host can serve it.
pub fn newest_of_family<S: AsRef<str>>(family: &str, available: &[S], prefer_long: bool) -> Option<String> {
    let mut best: Option<Parsed> = None;
    for p in available.iter().filter_map(|id| parse_model_id(id.as_ref())).filter(|p| p.family == family) {
        let better = best.as_ref().is_none_or(|b| {
            (p.major, p.minor) > (b.major, b.minor) || ((p.major, p.minor) == (b.major, b.minor) && b.long && !p.long)
        });
        if better {
            best = Some(p);
        }
    }
    let best = best?;
    Some(if prefer_long { long_variant_of(best.id, available) } else { best.id.to_owned() })
}

/// The 1M id of `id` if the CLI announces any `[1m]` id of its family.
pub fn long_variant_of<S: AsRef<str>>(id: &str, available: &[S]) -> String {
    let Some(p) = parse_model_id(id) else { return id.to_owned() };
    if p.long {
        return id.to_owned();
    }
    let long = available.iter().filter_map(|o| parse_model_id(o.as_ref())).any(|q| q.family == p.family && q.long);
    if long {
        format!("{}[1m]", p.id)
    } else {
        p.id.to_owned()
    }
}

pub fn family_of(id: &str) -> Option<String> {
    parse_model_id(id).map(|p| p.family.to_owned())
}

/// Raw ids into the shortlist a person should see.
fn select_current_models<'a>(ids: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut seen = HashSet::new();
    let parsed: Vec<Parsed> = ids.into_iter().filter(|id| seen.insert(*id)).filter_map(parse_model_id).collect();
    let has_minor: HashSet<(&str, u32)> = parsed.iter().filter(|p| !p.bare).map(|p| (p.family, p.major)).collect();
    let mut out = Vec::new();
    for family in FAMILY_ORDER {
        let mut versions: BTreeMap<(u32, u32), Vec<&Parsed>> = BTreeMap::new();
        for p in parsed.iter().filter(|p| p.family == family && !(p.bare && has_minor.contains(&(p.family, p.major)))) {
            versions.entry((p.major, p.minor)).or_default().push(p);
        }
        for (_, mut bucket) in versions.into_iter().rev().take(GENERATIONS_PER_FAMILY) {
            bucket.sort_by_key(|p| p.long);
            out.extend(bucket.iter().map(|p| p.id.to_owned()));
        }
    }
    out
}

/// Longer than any model id, so a hit is never cut.
const WINDOW: usize = 48;
const NEEDLE: &[u8] = b"claude-";
const CHUNK: usize = 8 * 1024 * 1024;

/// What one pass over the binary found: the ids parsed, and the raw bytes after
/// every `claude-`, both in the order found.
#[derive(Debug, Default, Clone, Serialize)]
pub struct CliScan {
    pub ids: Vec<String>,
    pub hits: Vec<String>,
    #[serde(skip)]
    seen: HashSet<(bool, String)>,
}

impl CliScan {
    fn add(&mut self, is_id: bool, value: String) {
        if self.seen.insert((is_id, value.clone())) {
            if is_id { &mut self.ids } else { &mut self.hits }.push(value);
        }
    }
}

/// A digit, `.`, `-` or `[` continues an id; a letter is the next string of the
/// binary's table glued on.
fn continues_id(next: Option<&u8>) -> bool {
    next.is_some_and(|c| c.is_ascii_digit() || matches!(c, b'.' | b'-' | b'['))
}

/// The id at the start of `text`: the pattern with its backtracking, then the
/// lookahead the `regex` crate does not have.
fn model_id_at_start(text: &[u8]) -> Option<&[u8]> {
    let family = [&b"claude-opus-"[..], b"claude-sonnet-", b"claude-haiku-", b"claude-fable-"].into_iter().find(|f| text.starts_with(f))?;
    let digits = |from: usize| text.get(from..).map_or(0, |t| t.iter().take(2).take_while(|c| c.is_ascii_digit()).count());
    let start = family.len();
    for major in (1..=digits(start)).rev() {
        let after = start + major;
        let minors = if text.get(after) == Some(&b'-') { digits(after + 1) } else { 0 };
        for end in (1..=minors).rev().map(|m| after + 1 + m).chain([after]) {
            let long = text.get(end..).is_some_and(|t| t.starts_with(b"[1m]"));
            for end in long.then_some(end + 4).into_iter().chain([end]) {
                if !continues_id(text.get(end)) {
                    return text.get(..end);
                }
            }
        }
    }
    None
}

fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|b| char::from(*b)).collect()
}

/// Ids of one buffer. Before the last buffer, a hit too near the end is left to
/// the next one, which sees its trailing bytes.
fn collect_from(buf: &[u8], last: bool, into: &mut CliScan) {
    let mut from = 0;
    while let Some(found) = buf.get(from..).and_then(|b| find(b, NEEDLE)) {
        let at = from + found;
        from = at + 1;
        if !last && at + WINDOW > buf.len() {
            break;
        }
        let text = &buf[at..buf.len().min(at + WINDOW)];
        into.add(false, latin1(text));
        // The byte before decides whether this is the tail of a longer token.
        if at > 0 && matches!(buf[at - 1], b'.' | b'-' | b'[') {
            continue;
        }
        if let Some(id) = model_id_at_start(text) {
            into.add(true, latin1(id));
        }
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    let first = *needle.first()?;
    let mut from = 0;
    while let Some(i) = haystack.get(from..)?.iter().position(|b| *b == first) {
        if haystack[from + i..].starts_with(needle) {
            return Some(from + i);
        }
        from += i + 1;
    }
    None
}

/// Whether the binary names `id` as a whole id.
fn cli_has_model(hits: &[String], id: &str) -> bool {
    hits.iter().filter_map(|h| h.strip_prefix(id)).any(|rest| !continues_id(rest.as_bytes().first()))
}

/// The scanned ids plus every live id the bytes contain, through the same cut.
pub fn cli_catalog<S: AsRef<str>>(scan: &CliScan, live: &[S]) -> Vec<String> {
    let live = live.iter().map(AsRef::as_ref).filter(|id| cli_has_model(&scan.hits, id));
    select_current_models(scan.ids.iter().map(String::as_str).chain(live))
}

/// Never fails: an unreadable file is an empty scan. Blocking.
pub fn scan_cli(path: &Path) -> CliScan {
    let mut found = CliScan::default();
    let Ok(mut file) = std::fs::File::open(path) else { return found };
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0; CHUNK];
    loop {
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return found,
        }
        collect_from(&buf, false, &mut found);
        buf.drain(..buf.len().saturating_sub(WINDOW));
    }
    collect_from(&buf, true, &mut found);
    found
}

/// `Bun.which`: the first executable file of that name on `path_env`.
fn which(name: &str, path_env: &str) -> Option<PathBuf> {
    std::env::split_paths(path_env).filter(|d| !d.as_os_str().is_empty()).map(|d| d.join(name)).find(|p| {
        let Ok(meta) = p.metadata() else { return false };
        #[cfg(unix)]
        let runs = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o111 != 0;
        #[cfg(not(unix))]
        let runs = true;
        meta.is_file() && runs
    })
}

/// Identity of the scanned file: a CLI upgrade changes it.
fn cache_key(path: &Path) -> String {
    let shown = path.display();
    match std::fs::metadata(path) {
        Ok(meta) => {
            let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
            format!("{shown}:{}:{modified}", meta.len())
        }
        Err(_) => format!("{shown}:missing"),
    }
}

struct Cached {
    key: String,
    scan: Arc<CliScan>,
    models: Vec<String>,
}

type Flight = Arc<tokio::sync::OnceCell<Arc<CliScan>>>;

/// The cache Bun keeps at module level; the server holds one.
#[derive(Default)]
pub struct ModelCatalog {
    cache: Mutex<Option<Cached>>,
    inflight: Mutex<Option<Flight>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ModelCatalog {
    /// The models the CLI accepts, newest first, scanned again only when the
    /// binary changes. `cli_path` may be a bare command: `path_env` resolves it.
    pub async fn discover(&self, cli_path: &str, path_env: &str, live: &[String]) -> Vec<String> {
        let file = if cli_path.contains(['/', '\\']) {
            PathBuf::from(cli_path)
        } else {
            which(cli_path, path_env).unwrap_or_else(|| PathBuf::from(cli_path))
        };
        let key = cache_key(&file);
        let cached = lock(&self.cache).as_ref().filter(|c| c.key == key).map(|c| c.scan.clone());
        let scan = match cached {
            Some(scan) => scan,
            None => {
                // One scan at a time. As in Bun, a caller with another path
                // gets the scan already running.
                let flight = lock(&self.inflight).get_or_insert_default().clone();
                let scan = flight
                    .get_or_init(|| async { Arc::new(tokio::task::spawn_blocking(move || scan_cli(&file)).await.unwrap_or_default()) })
                    .await
                    .clone();
                let mut running = lock(&self.inflight);
                if running.as_ref().is_some_and(|r| Arc::ptr_eq(r, &flight)) {
                    *running = None;
                }
                scan
            }
        };
        let mut models = cli_catalog(&scan, live);
        if models.is_empty() {
            models = fallback();
        }
        *lock(&self.cache) = Some(Cached { key, scan, models: models.clone() });
        models
    }

    /// The list already discovered, without waiting or scanning.
    pub fn cached(&self) -> Option<Vec<String>> {
        lock(&self.cache).as_ref().map(|c| c.models.clone())
    }

    /// The model of a chat nobody chose one for: the newest Opus, 1M window.
    pub fn default_chat_model(&self) -> String {
        let available = self.cached().unwrap_or_else(fallback);
        newest_of_family("opus", &available, true)
            .or_else(|| newest_of_family("opus", &FALLBACK_MODELS, true))
            .unwrap_or_else(|| "claude-opus-5[1m]".into())
    }
}

/// `id` without a `-YYYYMMDD` suffix.
fn undated(id: &str) -> &str {
    let at = id.len().checked_sub(9);
    match at.and_then(|at| id.get(at..).map(|tail| (at, tail.as_bytes()))) {
        Some((at, [b'-', date @ ..])) if date.iter().all(u8::is_ascii_digit) => &id[..at],
        _ => id,
    }
}

/// Which models are the current generation of their family. An id the parser
/// does not read is left out, so nothing folds on a guess.
pub fn claude_model_generations<S: AsRef<str>>(models: &[S]) -> serde_json::Map<String, serde_json::Value> {
    let plain: Vec<&str> = models.iter().map(|m| undated(m.as_ref())).collect();
    let mut out = serde_json::Map::new();
    for id in models.iter().map(AsRef::as_ref) {
        let Some(p) = parse_model_id(undated(id)) else { continue };
        let newest = newest_of_family(p.family, &plain, false);
        let current = newest.as_deref().and_then(parse_model_id).is_none_or(|n| (p.major, p.minor) == (n.major, n.minor));
        out.insert(id.to_owned(), serde_json::json!({ "generation": if current { "current" } else { "older" } }));
    }
    out
}
